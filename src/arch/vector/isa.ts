/**
 * 向量实验专用 ISA：向量指令教学子集与汇编器（ / ）。
 *
 * 指令集（直线程序，无分支/跳转/标签——向量时序教学（启动、链接、体冲突）
 * 不依赖控制流；GPU/SIMT 与掩码等现代扩展不建模，见实验 assumptions）：
 * - 载入：LV Vd,(R|地址)[,步长]   —— 元素 k（0 基）地址 = 基址 + k×步长
 * - 存出：SV (R|地址),Va[,步长]
 * - 运算：ADDV / SUBV / MULV Vd,Va,Vb（逐元素 加/减/乘）
 *
 * 约定：
 * - 向量寄存器 V0..V7（每条 VLR 深度）；标量寄存器 R0..R7 不建模数值语义、恒为 0，
 *   仅作访存基址记号；基址也可写非负整数字面量（如 (16)）用于观察体偏移。
 * - 步长必须为非零整数且 |步长| ≤ 64；访存地址有效范围 0..1023（1024 字），
 *   地址越界在 initState（结合 VLR）校验并报行号，本文件只做语法校验。
 * - # 之后为注释；程序 ≤ 8 条；错误逐行结构化返回（行号 + 原因），不抛异常。
 */

export type VecOp = 'LV' | 'SV' | 'ADDV' | 'SUBV' | 'MULV'

/** 功能部件：访存读（LV）、访存写（SV）、加法（ADDV/SUBV）、乘法（MULV） */
export type VecUnit = 'load' | 'store' | 'add' | 'mul'

export const UNIT_OF_OP: Record<VecOp, VecUnit> = {
  LV: 'load',
  SV: 'store',
  ADDV: 'add',
  SUBV: 'add',
  MULV: 'mul',
}

/** 译码后的向量指令（纯数据，可序列化，直接进入引擎状态） */
export interface VInstr {
  /** 源码行号（1 基，报错用） */
  line: number
  /** 指令在程序中的序号（0 基，等于时空图行号） */
  index: number
  op: VecOp
  unit: VecUnit
  /** 目的向量寄存器（LV/ADDV/SUBV/MULV）；SV 为 null */
  dest: number | null
  /** 第一向量源（SV 为存数源；LV 无） */
  srcA: number | null
  /** 第二向量源（仅运算指令） */
  srcB: number | null
  /** 访存基址（LV/SV） */
  base: number
  /** 访存步长（LV/SV，非零） */
  stride: number
  /** 展示用原始文本 */
  text: string
}

export interface VAsmError {
  line: number
  message: string
}

export type VParseResult =
  | { ok: true; program: VInstr[] }
  | { ok: false; errors: VAsmError[] }

export const V_REGS = 8
export const S_REGS = 8
export const VLR_MAX = 64
export const MEM_WORDS = 1024
export const MAX_PROGRAM = 8
export const MAX_STRIDE = 64

/** 汇编帮助文本（供 UI 提示） */
export const ISA_HELP = [
  '载入：LV Vd,(R|地址)[,步长] — 元素 k 地址 = 基址 + k×步长',
  '存出：SV (R|地址),Va[,步长]',
  '运算：ADDV/SUBV/MULV Vd,Va,Vb（逐元素 加/减/乘）',
  '寄存器：向量 V0..V7；标量 R0..R7 恒 0（仅基址记号）',
  '约定：# 注释；≤8 条直线指令；步长 ≠ 0 且 |步长| ≤ 64；地址 0..1023',
  '初始：内存 mem[a]=a+1；向量寄存器全 0；VLR 由参数给定',
].join('\n')

const OP_SET: ReadonlySet<string> = new Set(['LV', 'SV', 'ADDV', 'SUBV', 'MULV'])

/** 解析向量寄存器记号 V0..V7；失败返回 null */
function parseVReg(token: string): number | null {
  const m = /^[Vv]([0-9])$/.exec(token)
  if (!m) return null
  const i = Number(m[1])
  return i < V_REGS ? i : null
}

/** 解析访存基址 (R0) 或 (16)；寄存器恒按 0 处理（不建模标量数值语义） */
function parseBase(token: string): { ok: true; v: number } | { ok: false; msg: string } {
  const m = /^\(\s*(.*?)\s*\)$/.exec(token)
  if (!m) return { ok: false, msg: `基址 "${token}" 应形如 (R0) 或 (16)` }
  const inner = m[1]
  const r = /^([Rr])([0-9])$/.exec(inner)
  if (r) {
    if (Number(r[2]) >= S_REGS) return { ok: false, msg: `标量寄存器 "${inner}" 不存在（应为 R0..R${S_REGS - 1}）` }
    return { ok: true, v: 0 }
  }
  if (/^\d+$/.test(inner)) return { ok: true, v: Number(inner) }
  return { ok: false, msg: `基址 "${inner}" 应为标量寄存器 R0..R${S_REGS - 1} 或非负整数字面量` }
}

/** 解析步长：非零整数，|步长| ≤ 64 */
function parseStride(token: string): { ok: true; v: number } | { ok: false; msg: string } {
  if (!/^-?\d+$/.test(token)) return { ok: false, msg: `步长 "${token}" 不是整数` }
  const v = Number(token)
  if (v === 0) return { ok: false, msg: '步长不能为 0（步长决定访存跨体模式）' }
  if (Math.abs(v) > MAX_STRIDE) return { ok: false, msg: `步长 ${v} 超出范围（±${MAX_STRIDE}）` }
  return { ok: true, v }
}

/**
 * 汇编器：逐行解析，结构化报错（行号 + 原因）。
 * 空程序返回 ok（program 为空数组），由参数校验层提示"程序为空"。
 */
export function parseVecProgram(text: string): VParseResult {
  const errors: VAsmError[] = []
  const program: VInstr[] = []
  const rawLines = text.replace(/\r/g, '').split('\n')

  rawLines.forEach((rawLine, idx) => {
    const line = idx + 1
    let s = rawLine
    const hash = s.indexOf('#')
    if (hash >= 0) s = s.slice(0, hash)
    s = s.trim()
    if (s.length === 0) return

    // 本子集无分支/标签：行首 "xx:" 记号明确报错
    if (/^[A-Za-z_][A-Za-z0-9_]*\s*:/.test(s)) {
      errors.push({ line, message: '本子集为直线程序，不支持标签与分支' })
      return
    }
    parseLine(s, line, program, errors)
  })

  if (program.length > MAX_PROGRAM) {
    errors.push({ line: 0, message: `程序共 ${program.length} 条指令，超过上限 ${MAX_PROGRAM} 条` })
  }

  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, program }
}

function parseLine(s: string, line: number, program: VInstr[], errors: VAsmError[]): void {
  const fail = (message: string): void => {
    errors.push({ line, message })
  }
  const sp = s.search(/\s/)
  const opStr = (sp < 0 ? s : s.slice(0, sp)).toUpperCase()
  const rest = sp < 0 ? '' : s.slice(sp + 1).trim()
  const tokens = rest.length === 0 ? [] : rest.split(',').map((t) => t.trim())

  // 含内部空格且不是合法基址 ⇒ 多半是缺逗号
  for (const t of tokens) {
    if (/\s/.test(t) && !/^\(\s*[^()]*\s*\)$/.test(t)) {
      fail(`操作数 "${t}" 中缺少逗号分隔（操作数应以逗号隔开）`)
      return
    }
  }

  if (!OP_SET.has(opStr)) {
    fail(`未知指令 "${opStr}"（支持：LV、SV、ADDV、SUBV、MULV）`)
    return
  }
  const op = opStr as VecOp

  if (op === 'LV' || op === 'SV') {
    if (tokens.length < 2 || tokens.length > 3) {
      fail(`${op} 需要 2~3 个操作数（${op === 'LV' ? 'Vd,(基址)[,步长]' : '(基址),Va[,步长]'}），实际 ${tokens.length} 个`)
      return
    }
    let stride = 1
    if (tokens.length === 3) {
      const st = parseStride(tokens[2])
      if (!st.ok) {
        fail(st.msg)
        return
      }
      stride = st.v
    }
    if (op === 'LV') {
      const d = parseVReg(tokens[0])
      if (d === null) {
        fail(`操作数 "${tokens[0]}" 不是向量寄存器（应为 V0..V${V_REGS - 1}）`)
        return
      }
      const b = parseBase(tokens[1])
      if (!b.ok) {
        fail(b.msg)
        return
      }
      program.push({ line, index: program.length, op, unit: UNIT_OF_OP[op], dest: d, srcA: null, srcB: null, base: b.v, stride, text: s })
    } else {
      const b = parseBase(tokens[0])
      if (!b.ok) {
        fail(b.msg)
        return
      }
      const a = parseVReg(tokens[1])
      if (a === null) {
        fail(`操作数 "${tokens[1]}" 不是向量寄存器（应为 V0..V${V_REGS - 1}）`)
        return
      }
      program.push({ line, index: program.length, op, unit: UNIT_OF_OP[op], dest: null, srcA: a, srcB: null, base: b.v, stride, text: s })
    }
    return
  }

  // ADDV / SUBV / MULV
  if (tokens.length !== 3) {
    fail(`${op} 需要 3 个操作数（Vd,Va,Vb），实际 ${tokens.length} 个`)
    return
  }
  const d = parseVReg(tokens[0])
  const a = parseVReg(tokens[1])
  const b = parseVReg(tokens[2])
  if (d === null) {
    fail(`操作数 "${tokens[0]}" 不是向量寄存器（应为 V0..V${V_REGS - 1}）`)
    return
  }
  if (a === null) {
    fail(`操作数 "${tokens[1]}" 不是向量寄存器（应为 V0..V${V_REGS - 1}）`)
    return
  }
  if (b === null) {
    fail(`操作数 "${tokens[2]}" 不是向量寄存器（应为 V0..V${V_REGS - 1}）`)
    return
  }
  program.push({ line, index: program.length, op, unit: UNIT_OF_OP[op], dest: d, srcA: a, srcB: b, base: 0, stride: 1, text: s })
}
