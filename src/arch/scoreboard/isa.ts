/**
 * 记分牌实验专用 ISA：MIPS 浮点教学子集与汇编器（）。
 *
 * 与 src/experiments/arch/tomasulo/isa.ts 的关系：本实验**不复用、不 import** Tomasulo 的
 * 任何模块——记分牌的指令模型在本目录内本地定义（结构相似、独立维护，避免跨实验耦合）：
 * - 记分牌把 mul 与 div 放在两个独立部件（乘法器/除法器），教学上要演示"除法器被长期
 *   占用使后续需用该部件的指令发射阻塞"，故按部件类划分子集：add.d/sub.d→加法器、
 *   mul.d→乘法器、div.d→除法器、l.d/s.d→访存部件。
 * - 不含整数运算指令：基址寄存器 R0..R9 恒为 0，有效地址 = 偏移量，可在解析期静态
 *   校验访存范围并报行号；保留 off(Rs) 语法以贴近浮点操作数（L.D F6,34(R2)）的书写形式。
 *
 * 指令集（直线程序，无分支/跳转/标签——记分牌核心机制不依赖控制流；分支推测属其他知识点）：
 * - 浮点：add.d / sub.d / mul.d / div.d Fd,Fs,Ft（F0..F11；指令大小写均可）
 * - 访存：l.d Fd,off(Rs) 载入；s.d Fs,off(Rd) 存出
 *
 * 约定：
 * - 初始值：F[i] = i+1（F0=1…F11=12）；R 全 0；数据内存按字寻址 64 字、mem[i] = i+1
 *   （非零初值避免经典例题出现 0/0 除零，并使语义交叉验证有意义）。
 * - 浮点值用 JS number（IEEE 754 双精度）建模；除法产生的小数原样保留。
 * - 标签/分支不支持：出现 "xx:" 记号报错；# 之后为注释。
 */

export type SOp = 'add.d' | 'sub.d' | 'mul.d' | 'div.d' | 'l.d' | 's.d'

/** 功能部件类：加法器（add.d/sub.d）、乘法器（mul.d）、除法器（div.d）、访存部件（l.d/s.d） */
export type UnitClass = 'add' | 'mul' | 'div' | 'mem'

export const CLASS_OF: Record<SOp, UnitClass> = {
  'add.d': 'add',
  'sub.d': 'add',
  'mul.d': 'mul',
  'div.d': 'div',
  'l.d': 'mem',
  's.d': 'mem',
}

/** 每类部件的名称前缀（经典记分牌命名：Add1/Mult1/Div1/Mem1…） */
export const CLASS_PREFIX: Record<UnitClass, string> = { add: 'Add', mul: 'Mult', div: 'Div', mem: 'Mem' }

/** 中文部件类名（视图/事件文案） */
export const CLASS_LABEL: Record<UnitClass, string> = {
  add: '加法器（add.d/sub.d）',
  mul: '乘法器（mul.d）',
  div: '除法器（div.d）',
  mem: '访存部件（l.d/s.d）',
}

export const FP_REGS = 12 // F0..F11
export const BASE_REGS = 10 // R0..R9 基址寄存器（恒 0，本子集无整数运算指令）
export const MEM_WORDS = 64
export const MAX_PROGRAM = 32

/** 浮点寄存器初始值：F[i] = i+1（教学约定，与交叉验证参考实现共用） */
export const INIT_F: readonly number[] = Array.from({ length: FP_REGS }, (_, i) => i + 1)
/** 基址寄存器初始值：全 0 且永不改变（无整数运算指令） */
export const INIT_R: readonly number[] = new Array(BASE_REGS).fill(0)
/** 数据内存初始值：mem[i] = i+1（非零初值，避免经典例题 0/0） */
export const INIT_MEM: readonly number[] = Array.from({ length: MEM_WORDS }, (_, i) => i + 1)

/** 译码后的指令（纯数据，可序列化，直接进入引擎状态） */
export interface SInstr {
  /** 指令在程序中的索引（0 基） */
  index: number
  op: SOp
  cls: UnitClass
  /** 目的浮点寄存器（s.d 为 null） */
  fi: number | null
  /** 第一源：浮点 Fs / s.d 的存数浮点寄存器；l.d 无数据源为 null */
  fj: number | null
  /** 第二源浮点 Ft（访存指令为 null） */
  fk: number | null
  /** 基址寄存器（l.d/s.d） */
  base: number | null
  /** 访存偏移（l.d/s.d；基址恒 0 ⇒ 有效地址 = imm） */
  imm: number | null
  /** 是否写寄存器结果状态（s.d 只读不写） */
  writesReg: boolean
  /** 展示用规范化文本 */
  text: string
}

export interface SAsmError {
  line: number
  message: string
}

export type SParseResult =
  | { ok: true; program: SInstr[] }
  | { ok: false; errors: SAsmError[] }

/** 汇编帮助文本（供 UI 提示） */
export const ISA_HELP = [
  '浮点：add.d/sub.d/mul.d/div.d Fd,Fs,Ft（F0..F11）',
  '访存：l.d Fd,off(Rs) 载入；s.d Fs,off(Rd) 存出',
  '部件：add/sub→加法器，mul→乘法器，div→除法器，l.d/s.d→访存部件',
  '基址寄存器 R0..R9 恒为 0（无整数运算），有效地址 = 偏移量（0..63）',
  '直线程序：无分支/标签；# 注释；≤32 条；大小写均可',
  '初始值：F[i]=i+1（F0=1…F11=12），mem[i]=i+1（0..63），R 全 0',
].join('\n')

const FP_OPS = ['add.d', 'sub.d', 'mul.d', 'div.d'] as const

/** 解析浮点寄存器记号 F0..F11；失败/越界返回 null（错误信息由调用方区分） */
function fpReg(token: string, line: number, errors: SAsmError[]): number | null {
  const m = /^[Ff](\d+)$/.exec(token)
  if (!m) {
    errors.push({ line, message: `操作数 "${token}" 不是浮点寄存器（应为 F0..F${FP_REGS - 1}）` })
    return null
  }
  const n = Number(m[1])
  if (!Number.isInteger(n) || n < 0 || n >= FP_REGS) {
    errors.push({ line, message: `浮点寄存器 "${token}" 超出范围（应为 F0..F${FP_REGS - 1}）` })
    return null
  }
  return n
}

/** 解析基址寄存器记号 R0..R9；失败返回 null */
function rReg(token: string, line: number, errors: SAsmError[]): number | null {
  const m = /^[Rr](\d+)$/.exec(token)
  if (!m) {
    errors.push({ line, message: `基址寄存器 "${token}" 非法（应为 R0..R${BASE_REGS - 1}，本子集不用 $ 记号）` })
    return null
  }
  const n = Number(m[1])
  if (!Number.isInteger(n) || n < 0 || n >= BASE_REGS) {
    errors.push({ line, message: `基址寄存器 "${token}" 超出范围（应为 R0..R${BASE_REGS - 1}）` })
    return null
  }
  return n
}

/** 解析访存操作数 off(Rs)；失败返回 null */
function parseMemOperand(token: string): { off: number; baseToken: string } | null {
  const m = /^(-?\d+)\s*\(\s*([^)\s]+)\s*\)$/.exec(token)
  if (!m) return null
  const off = Number(m[1])
  if (!Number.isInteger(off)) return null
  return { off, baseToken: m[2] }
}

/**
 * 汇编器：逐行解析，结构化报错（行号 + 原因）。
 * 空程序返回 ok（program 为空数组），由参数校验层决定是否提示"程序为空"。
 */
export function parseSProgram(text: string): SParseResult {
  const errors: SAsmError[] = []
  const program: SInstr[] = []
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
      errors.push({ line, message: '本子集为直线程序，不支持标签与分支（记分牌教学子集不含 beq/j）' })
      return
    }

    const spaceIdx = s.search(/\s/)
    const opStr = (spaceIdx < 0 ? s : s.slice(0, spaceIdx)).toLowerCase()
    const operandPart = spaceIdx < 0 ? '' : s.slice(spaceIdx + 1).trim()
    const tokens = operandPart.length === 0 ? [] : operandPart.split(',').map((t) => t.trim())

    // 含内部空格且不是合法访存操作数 ⇒ 多半是缺逗号
    for (const t of tokens) {
      if (/\s/.test(t) && !parseMemOperand(t)) {
        errors.push({ line, message: `操作数 "${t}" 中缺少逗号分隔（操作数应以逗号隔开）` })
        return
      }
    }

    const fail = (message: string): void => {
      errors.push({ line, message })
    }

    if ((FP_OPS as readonly string[]).includes(opStr)) {
      const op = opStr as (typeof FP_OPS)[number]
      if (tokens.length !== 3) {
        fail(`${op} 需要 3 个操作数（Fd,Fs,Ft），实际 ${tokens.length} 个`)
        return
      }
      const d = fpReg(tokens[0], line, errors)
      const s1 = fpReg(tokens[1], line, errors)
      const s2 = fpReg(tokens[2], line, errors)
      if (d === null || s1 === null || s2 === null) return
      program.push({ index: -1, op, cls: CLASS_OF[op], fi: d, fj: s1, fk: s2, base: null, imm: null, writesReg: true, text: s })
      return
    }

    if (opStr === 'l.d' || opStr === 's.d') {
      if (tokens.length !== 2) {
        fail(`${opStr} 需要 2 个操作数（F,off(Rs)），实际 ${tokens.length} 个`)
        return
      }
      const f = fpReg(tokens[0], line, errors)
      const m = parseMemOperand(tokens[1])
      if (f === null) return
      if (!m) {
        fail(`访存操作数 "${tokens[1]}" 应形如 off(Rs)，如 34(R2)`)
        return
      }
      const base = rReg(m.baseToken, line, errors)
      if (base === null) return
      // 基址寄存器恒为 0 ⇒ 有效地址 = 偏移量，可在解析期静态校验范围
      if (m.off < 0 || m.off >= MEM_WORDS) {
        fail(`访存地址 ${m.off} 越界（有效范围 0..${MEM_WORDS - 1}；基址寄存器恒为 0，有效地址即偏移量）`)
        return
      }
      program.push({
        index: -1, op: opStr, cls: 'mem',
        fi: opStr === 'l.d' ? f : null,
        fj: opStr === 's.d' ? f : null,
        fk: null, base, imm: m.off,
        writesReg: opStr === 'l.d', text: s,
      })
      return
    }

    fail(`未知指令 "${opStr}"（支持：add.d/sub.d/mul.d/div.d、l.d、s.d）`)
  })

  if (program.length > MAX_PROGRAM) {
    errors.push({ line: 0, message: `程序共 ${program.length} 条指令，超过上限 ${MAX_PROGRAM} 条` })
  }

  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, program: program.map((ins, i) => ({ ...ins, index: i })) }
}
