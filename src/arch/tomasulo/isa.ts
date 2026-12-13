/** Tomasulo 教学 ISA。支持标签与有限循环；#数字为立即数，其余 # 为注释。
 * F0..F31、R0..R9 / $0..$9；R0 恒零；内存按字寻址 0..63。
 */

export type TOp = 'add.d' | 'sub.d' | 'mul.d' | 'div.d' | 'l.d' | 's.d' | 'addi' | 'subi' | 'bnez'

/** 功能部件类：保留站按部件类命名（Add/Mult/Int/Load/Store + 序号） */
export type FuClass = 'add' | 'mul' | 'int' | 'load' | 'store'

export const FU_CLASS_OF: Record<TOp, FuClass> = {
  'add.d': 'add',
  'sub.d': 'add',
  'mul.d': 'mul',
  'div.d': 'mul',
  'l.d': 'load',
  's.d': 'store',
  addi: 'int', subi: 'int', bnez: 'int',
}

/** 每类保留站的名称前缀（经典 Tomasulo 命名：Add1/Mult1/Int1/Load1/Store1…） */
export const FU_PREFIX: Record<FuClass, string> = {
  add: 'Add',
  mul: 'Mult',
  int: 'Int',
  load: 'Load',
  store: 'Store',
}

/** 中文部件名（视图/事件文案） */
export const FU_LABEL: Record<FuClass, string> = {
  add: '加法保留站 (Add)',
  mul: '乘法保留站 (Mult)',
  int: '整数保留站 (Int)',
  load: 'Load 缓冲 (Load)',
  store: 'Store 缓冲 (Store)',
}

/** 译码后的指令（纯数据，可序列化，直接进入引擎状态） */
export interface TInstr {
  /** 指令在程序中的索引（0 基） */
  index: number
  target?: number
  targetLabel?: string
  op: TOp
  cls: FuClass
  /** 写回目的寄存器：浮点 Fd（浮点类与 l.d）/ 整数 $t（addi）；s.d 为 null */
  dest: number | null
  /** 目的寄存器是否为整数寄存器（addi 写 $t，其余写 F） */
  destIsInt: boolean
  /** 第一源：浮点 Fs / l.d·s.d 的基址整数寄存器 $s / addi 的 $s */
  src1: number | null
  /** 第二源：浮点 Ft / s.d 的存数浮点寄存器 */
  src2: number | null
  /** 立即数 / 访存偏移 */
  imm: number | null
  /** 是否写寄存器结果状态（s.d 只读不写；$0 写入丢弃） */
  writesReg: boolean
  /** 展示用规范化文本 */
  text: string
}

export interface TAsmError {
  line: number
  message: string
}

export type TParseResult =
  | { ok: true; program: TInstr[] }
  | { ok: false; errors: TAsmError[] }

export const MAX_PROGRAM = 32
export const MEM_WORDS = 64
export const FP_REGS = 32
export const INT_REGS = 10

/** 浮点寄存器初始值：F[i] = i+1（教学约定） */
export const INIT_F: readonly number[] = Array.from({ length: FP_REGS }, (_, i) => i + 1)
/** 未给出数值，约定 mem[a]=a+1，与记分牌一致并避免默认除零。 */
export const INIT_MEM: readonly number[] = Array.from({ length: MEM_WORDS }, (_, i) => i + 1)
/** 整数寄存器全0；R0..R9与$0..$9为别名，R0/$0恒零。 */
export const INIT_I: readonly number[] = new Array(INT_REGS).fill(0)

const IMM_MIN = -32768
const IMM_MAX = 32767

const FP_OPS = ['add.d', 'sub.d', 'mul.d', 'div.d'] as const

/** 汇编帮助文本（供 UI 提示） */
export const ISA_HELP = [
  '浮点：add.d/sub.d/mul.d/div.d Fd,Fs,Ft（F0..F31）',
  '访存：l.d Fd,off($s) 载入；s.d Fs,off($s) 存出（也支持 R0..R9）',
  '整数：ADDI / SUBI R1,R1,#8；BNEZ R1,LOOP；支持 LOOP: 标签',
  '≤32 条静态指令；#数字为立即数，其余 # 或 ; 为注释；动态指令有上限',
  '初始值：F[i]=i+1（F0=1…F31=32），整数寄存器全 0；mem[a]=a+1',
].join('\n')

/** 解析浮点寄存器记号 F0..F31；失败返回 null */
function parseFReg(token: string): number | null {
  const m = /^[Ff]([0-9]+)$/.exec(token)
  return m && Number(m[1]) < FP_REGS ? Number(m[1]) : null
}

/** 解析整数寄存器记号 $0..$9；失败返回 null */
function parseIReg(token: string): number | null {
  const m = /^(?:\$|[Rr])([0-9])$/.exec(token)
  return m ? Number(m[1]) : null
}

/** 解析访存操作数 off($s)；失败返回 null */
function parseMemOperand(token: string): { off: number; base: number } | null {
  const m = /^(-?\d+)\s*\(\s*((?:\$|[Rr])[0-9])\s*\)$/.exec(token)
  if (!m) return null
  const off = Number(m[1])
  const base = parseIReg(m[2])
  if (base === null || !Number.isInteger(off)) return null
  return { off, base }
}

/**
 * 汇编器：逐行解析，结构化报错（行号 + 原因）。
 * 空程序返回 ok（program 为空数组），由参数校验层决定是否提示"程序为空"。
 */
export function parseTProgram(text: string): TParseResult {
  const errors: TAsmError[] = []
  const program: TInstr[] = []
  const rawLines = text.replace(/\r/g, '').split('\n')

  const labels = new Map<string, number>()
  const branches: { ins: TInstr; line: number }[] = []
  rawLines.forEach((rawLine, idx) => {
    const line = idx + 1
    let s = rawLine.replace(/;.*$/, '').replace(/#(?!-?\d).*$/, '').trim()
    while (/^[A-Za-z_][A-Za-z0-9_]*\s*:/.test(s)) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*/.exec(s)!
      const name = m[1].toUpperCase()
      if (labels.has(name)) errors.push({ line, message: `重复标签 ${name}` })
      else labels.set(name, program.length)
      s = s.slice(m[0].length)
    }
    if (!s) return
    const instr = parseInstruction(s, line, errors)
    if (instr) {
      instr.index = program.length
      program.push(instr)
      if (instr.op === 'bnez') branches.push({ ins: instr, line })
    }
  })
  for (const { ins, line } of branches) {
    const target = labels.get(ins.targetLabel!)
    if (target === undefined) errors.push({ line, message: `未定义标签 ${ins.targetLabel}` })
    else ins.target = target
  }

  if (program.length > MAX_PROGRAM) {
    errors.push({ line: 0, message: `程序共 ${program.length} 条指令，超过上限 ${MAX_PROGRAM} 条` })
  }

  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, program }
}

function parseInstruction(rest: string, line: number, errors: TAsmError[]): TInstr | null {
  const fail = (message: string): null => {
    errors.push({ line, message })
    return null
  }
  const spaceIdx = rest.search(/\s/)
  const rawOp = (spaceIdx < 0 ? rest : rest.slice(0, spaceIdx)).toLowerCase()
  const aliases: Record<string, string> = { ld: 'l.d', sd: 's.d', addd: 'add.d', subd: 'sub.d', multd: 'mul.d', muld: 'mul.d', divd: 'div.d' }
  const opStr = aliases[rawOp] ?? rawOp
  const operandPart = spaceIdx < 0 ? '' : rest.slice(spaceIdx + 1).trim()
  const tokens = operandPart.length === 0 ? [] : operandPart.split(',').map((t) => t.trim())

  // 含内部空格且不是合法访存操作数 ⇒ 多半是缺逗号
  for (const t of tokens) {
    if (/\s/.test(t) && !parseMemOperand(t)) {
      return fail(`操作数 "${t}" 中缺少逗号分隔（操作数应以逗号隔开）`)
    }
  }

  if ((FP_OPS as readonly string[]).includes(opStr)) {
    const op = opStr as (typeof FP_OPS)[number]
    if (tokens.length !== 3) return fail(`${op} 需要 3 个操作数（Fd,Fs,Ft），实际 ${tokens.length} 个`)
    const d = parseFReg(tokens[0])
    const s1 = parseFReg(tokens[1])
    const s2 = parseFReg(tokens[2])
    if (d === null) return fail(`操作数 "${tokens[0]}" 不是浮点寄存器（应为 F0..F31）`)
    if (s1 === null) return fail(`操作数 "${tokens[1]}" 不是浮点寄存器（应为 F0..F31）`)
    if (s2 === null) return fail(`操作数 "${tokens[2]}" 不是浮点寄存器（应为 F0..F31）`)
    return {
      index: -1, op, cls: FU_CLASS_OF[op], dest: d, destIsInt: false,
      src1: s1, src2: s2, imm: null, writesReg: true, text: rest,
    }
  }

  if (opStr === 'l.d' || opStr === 's.d') {
    const op = opStr as 'l.d' | 's.d'
    if (tokens.length !== 2) return fail(`${op} 需要 2 个操作数（F,off($s)），实际 ${tokens.length} 个`)
    if (op === 's.d' && parseMemOperand(tokens[0])) tokens.reverse()
    const f = parseFReg(tokens[0])
    if (f === null) return fail(`操作数 "${tokens[0]}" 不是浮点寄存器（应为 F0..F31）`)
    const m = parseMemOperand(tokens[1])
    if (!m) return fail(`访存操作数 "${tokens[1]}" 应形如 off($s)，如 8($1)`)
    if (m.off < IMM_MIN || m.off > IMM_MAX) return fail(`偏移 ${m.off} 超出范围（${IMM_MIN}..${IMM_MAX}）`)
    return {
      index: -1, op, cls: FU_CLASS_OF[op], dest: op === 'l.d' ? f : null, destIsInt: false,
      src1: m.base, src2: op === 's.d' ? f : null, imm: m.off,
      writesReg: op === 'l.d', text: rest,
    }
  }

  if (opStr === 'bnez') {
    const src = parseIReg(tokens[0] ?? '')
    if (tokens.length !== 2 || src === null || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(tokens[1])) return fail('BNEZ 需要整数寄存器与标签：BNEZ R1,LOOP')
    return { index: -1, op: 'bnez', cls: 'int', dest: null, destIsInt: true, src1: src, src2: null, imm: null, writesReg: false, text: rest, targetLabel: tokens[1].toUpperCase() }
  }

  if (opStr === 'addi' || opStr === 'subi') {
    if (tokens.length !== 3) return fail(`addi 需要 3 个操作数（$t,$s,imm），实际 ${tokens.length} 个`)
    const t = parseIReg(tokens[0])
    const s1 = parseIReg(tokens[1])
    if (t === null) return fail(`操作数 "${tokens[0]}" 不是整数寄存器（应为 $0..$9）`)
    if (s1 === null) return fail(`操作数 "${tokens[1]}" 不是整数寄存器（应为 $0..$9）`)
    tokens[2] = tokens[2].replace(/^#/, '')
    if (!/^-?\d+$/.test(tokens[2])) return fail(`立即数 "${tokens[2]}" 非法（应为 ${IMM_MIN}..${IMM_MAX} 的整数）`)
    const imm = Number(tokens[2])
    if (imm < IMM_MIN || imm > IMM_MAX) return fail(`立即数 ${imm} 超出范围（${IMM_MIN}..${IMM_MAX}）`)
    return {
      index: -1, op: opStr, cls: 'int', dest: t, destIsInt: true,
      src1: s1, src2: null, imm, writesReg: true, text: rest,
    }
  }

  return fail(
    `未知指令 "${opStr}"（支持：add.d/sub.d/mul.d/div.d、l.d、s.d、addi、subi、bnez）`,
  )
}
