/**
 * 多发射实验专用教学 ISA（浮点风格 RISC 子集）与汇编器。
 *
 * 指令集（直线指令流，无分支/跳转——本实验只关注数据相关与结构相关）：
 * - 加法类（ALU 部件，延迟 latAdd）：ADD.D Fd,Fa,Fb / SUB.D Fd,Fa,Fb
 * - 乘法类（MUL 部件，MUL用latMul、DIV用latDiv）：MUL.D Fd,Fa,Fb / DIV.D Fd,Fa,Fb（除0报错）
 * - 访存（MEM 部件，延迟 latMem）：L.D Fd,off(Fa)（读内存，未写过的字初值1）/ S.D Fs,off(Fa)（捕获地址/存数后写内存）
 *
 * 约定：
 * - 寄存器 F0..F11，初值全 0，均为普通寄存器；读未写过的寄存器得 0 且视为就绪。
 * - 助记符大小写不敏感；# 之后为注释；每行一条指令；无标签（直线代码）。
 * - 访存偏移 off 范围 -32768..32767。
 */

export type OpName = 'add' | 'sub' | 'mul' | 'div' | 'ld' | 'sd'
/** 功能部件类：加法（ALU）/ 乘法（MUL）/ 访存（MEM） */
export type OpClass = 'alu' | 'mul' | 'mem'

/** 译码后的指令（纯数据，可序列化） */
export interface Instr {
  /** 指令在程序中的索引（0 基） */
  index: number
  /** 源行号（1 基，报错定位用） */
  line: number
  op: OpName
  cls: OpClass
  /** 目的寄存器；S.D 为 null */
  dest: number | null
  /** 第一源：ALU 的 Fa / L.D 与 S.D 的基址寄存器 */
  src1: number | null
  /** 第二源：ALU 的 Fb / S.D 的存数寄存器 */
  src2: number | null
  /** 访存偏移（仅 L.D/S.D） */
  imm: number | null
  /** 展示用原文（去注释、去首尾空白） */
  text: string
}

export interface AsmError {
  line: number
  message: string
  raw: string
}

export type ParseResult =
  | { ok: true; program: Instr[] }
  | { ok: false; errors: AsmError[] }

export const REG_COUNT = 12 // F0..F11
export const MAX_PROGRAM = 100
export const MIN_IMM = -32768
export const MAX_IMM = 32767

/** 汇编帮助文本（供 UI 提示） */
export const ISA_HELP = [
  '加法类：ADD.D/SUB.D Fd,Fa,Fb（ALU 部件）',
  '乘法类：MUL.D/DIV.D Fd,Fa,Fb（MUL 部件）',
  '访存：L.D Fd,off(Fa)；S.D Fs,off(Fa)（MEM 部件）',
  '寄存器 F0..F11（初值全 0）；# 注释；每行一条；无分支（直线指令流）',
].join('\n')

const OP_TABLE: Record<string, { op: OpName; cls: OpClass }> = {
  'add.d': { op: 'add', cls: 'alu' },
  'sub.d': { op: 'sub', cls: 'alu' },
  'mul.d': { op: 'mul', cls: 'mul' },
  'div.d': { op: 'div', cls: 'mul' },
  'l.d': { op: 'ld', cls: 'mem' },
  's.d': { op: 'sd', cls: 'mem' },
}

/** 解析寄存器 F0..F11；失败返回 null */
function parseReg(token: string): number | null {
  const m = /^F(\d+)$/i.exec(token)
  if (!m) return null
  const n = Number(m[1])
  return n >= 0 && n < REG_COUNT ? n : null
}

/** 解析访存操作数 off(Fa)，允许括号周围有空格；失败返回 null */
function parseMemOperand(token: string): { off: number; base: number } | null {
  const m = /^(-?\d+)\s*\(\s*(F\d+)\s*\)$/i.exec(token)
  if (!m) return null
  const off = Number(m[1])
  const base = parseReg(m[2])
  if (base === null || !Number.isInteger(off) || off < MIN_IMM || off > MAX_IMM) return null
  return { off, base }
}

/**
 * 汇编器：逐行解析，结构化报错（行号 + 原因 + 原文）。
 * 空程序返回 ok（program 为空数组），由参数校验层决定是否提示。
 */
export function parseProgram(text: string): ParseResult {
  const errors: AsmError[] = []
  const program: Instr[] = []
  const rawLines = text.replace(/\r/g, '').split('\n')

  rawLines.forEach((rawLine, idx) => {
    const line = idx + 1
    let s = rawLine
    const hash = s.indexOf('#')
    if (hash >= 0) s = s.slice(0, hash)
    s = s.trim()
    if (s.length === 0) return

    const fail = (message: string): void => {
      errors.push({ line, message, raw: rawLine })
    }

    const spaceIdx = s.search(/\s/)
    const opToken = spaceIdx < 0 ? s : s.slice(0, spaceIdx)
    const opStr = opToken.toLowerCase()
    const operandPart = spaceIdx < 0 ? '' : s.slice(spaceIdx + 1).trim()
    const tokens = operandPart.length === 0 ? [] : operandPart.split(',').map((t) => t.trim())

    // 含内部空格且不是合法访存操作数 ⇒ 多半是缺逗号
    for (const t of tokens) {
      if (/\s/.test(t) && !parseMemOperand(t)) {
        fail(`操作数 "${t}" 中缺少逗号分隔（操作数应以逗号隔开）`)
        return
      }
    }

    const ent = OP_TABLE[opStr]
    if (!ent) {
      fail(`未知指令 "${opToken}"（支持：ADD.D/SUB.D/MUL.D/DIV.D/L.D/S.D）`)
      return
    }

    if (ent.cls === 'mem') {
      const need = ent.op === 'ld' ? 'Fd,off(Fa)' : 'Fs,off(Fa)'
      if (tokens.length !== 2) {
        fail(`${opToken.toUpperCase()} 需要 2 个操作数（${need}），实际 ${tokens.length} 个`)
        return
      }
      const r1 = parseReg(tokens[0])
      if (r1 === null) {
        fail(`操作数 "${tokens[0]}" 不是寄存器（应为 F0..F${REG_COUNT - 1}）`)
        return
      }
      const m = parseMemOperand(tokens[1])
      if (!m) {
        fail(`访存操作数 "${tokens[1]}" 应形如 off(Fa)，如 8(F0)`)
        return
      }
      if (ent.op === 'ld') {
        program.push({ index: program.length, line, op: 'ld', cls: 'mem', dest: r1, src1: m.base, src2: null, imm: m.off, text: s })
      } else {
        program.push({ index: program.length, line, op: 'sd', cls: 'mem', dest: null, src1: m.base, src2: r1, imm: m.off, text: s })
      }
      return
    }

    if (tokens.length !== 3) {
      fail(`${opToken.toUpperCase()} 需要 3 个操作数（Fd,Fa,Fb），实际 ${tokens.length} 个`)
      return
    }
    const d = parseReg(tokens[0])
    const a = parseReg(tokens[1])
    const b = parseReg(tokens[2])
    if (d === null) {
      fail(`操作数 "${tokens[0]}" 不是寄存器（应为 F0..F${REG_COUNT - 1}）`)
      return
    }
    if (a === null) {
      fail(`操作数 "${tokens[1]}" 不是寄存器（应为 F0..F${REG_COUNT - 1}）`)
      return
    }
    if (b === null) {
      fail(`操作数 "${tokens[2]}" 不是寄存器（应为 F0..F${REG_COUNT - 1}）`)
      return
    }
    program.push({ index: program.length, line, op: ent.op, cls: ent.cls, dest: d, src1: a, src2: b, imm: null, text: s })
  })

  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, program }
}
