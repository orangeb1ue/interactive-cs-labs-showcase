/**
 * MIPS 整数教学子集 + 汇编器（ROB / 精确异常实验专用）。
 *
 * 指令集（无分支延迟槽）：
 * - R 型：add/sub/and/or/slt $d,$s,$t；mul/div $d,$s,$t
 *   （真实 MIPS 的 div 写 hi/lo，本实验为教学建模简化为写 $d，便于演示除零异常）
 * - I 型：addi/slti $t,$s,imm（符号扩展，-32768..32767）；
 *         andi/ori $t,$s,imm（零扩展，0..65535）
 * - 访存：lw/sw $t,off($s)（off：-32768..32767；数据内存按字寻址 64 字）
 * - 分支：beq/bne $s,$t,label；跳转：j label
 *
 * 约定：
 * - 寄存器 $0..$15，$0 恒零（写入被丢弃、读取恒 0）；初始值全 0。
 * - PC 用"指令索引"表示（0 基）；标签在汇编期解析为指令索引。
 * - 标签 label: 位于行首（可独占一行或与指令同行）；# 之后为注释。
 * - 程序上限 48 条；不支持 halt：程序末尾自动停止取指，ROB 排空即结束。
 *
 * 与 arch/pipeline/isa.ts 的差异（本实验自带 isa.ts 的原因）：
 * 1) 寄存器 $0..$15（流水线实验为 $0..$9）：ROB 实验需要更多物理寄存器做重命名演示；
 * 2) 增加 mul/div 并让 div 写 $d——需要"除零"这一可精确提交的异常源；
 * 3) 不支持 halt（避免"已取指但被作废的 halt"影响取指状态），程序末尾即取指尽头；
 * 4) 数据内存 64 字（流水线实验 256 字），周期与状态更紧凑、便于逐周期手推；
 * 5) 程序上限 48 条（流水线实验 32 条）。
 * 解析器结构与报错风格（行号 + 原因 + 原文）与 pipeline/isa.ts 保持一致。
 */

export type RobOp =
  | 'add' | 'sub' | 'and' | 'or' | 'slt'
  | 'addi' | 'slti' | 'andi' | 'ori'
  | 'lw' | 'sw'
  | 'mul' | 'div'
  | 'beq' | 'bne' | 'j'

/** 功能单元类别（决定延迟参数） */
export type UnitKind = 'alu' | 'load' | 'store' | 'mul' | 'div' | 'branch' | 'jump'

/** 译码后的指令（纯数据、可序列化） */
export interface RobInstr {
  /** 汇编源码行号（从 1 开始）。 */
  line?: number
  /** 静态指令索引（0 基） */
  index: number
  op: RobOp
  unit: UnitKind
  /** 目的寄存器（R 型 $d / I 型与 lw 的 $t）；sw、分支、j 为 null */
  dest: number | null
  /** 第一源寄存器（lw/sw 的基址寄存器） */
  src1: number | null
  /** 第二源寄存器（R 型、分支、sw 的存数寄存器） */
  src2: number | null
  /** 立即数 / 访存偏移 */
  imm: number | null
  /** 分支/跳转目标指令索引（汇编期解析标签） */
  target: number | null
  /** 是否写寄存器堆；$0 在引擎中恒被忽略 */
  writesReg: boolean
  /** 展示用原文（去除标签与注释） */
  text: string
}

export interface RobAsmError {
  line: number
  message: string
  /** 该行原文（便于界面定位） */
  raw: string
}

export type RobParseResult =
  | { ok: true; program: RobInstr[] }
  | { ok: false; errors: RobAsmError[] }

export const REG_COUNT = 16
/** 数据内存字数（按字寻址 0..63） */
export const MEM_WORDS = 64
/** 程序长度上限 */
export const MAX_PROGRAM = 48

export const ISA_HELP = [
  'R 型：add/sub/and/or/slt $d,$s,$t；mul/div $d,$s,$t（div 写 $d，除零触发精确异常）',
  'I 型：addi/slti $t,$s,imm（-32768..32767）；andi/ori $t,$s,imm（0..65535）',
  '访存：lw/sw $t,off($s)（内存 64 字，越界触发精确异常）',
  '分支：beq/bne $s,$t,label 跳转：j label（无延迟槽）',
  '寄存器 $0..$15（$0 恒零）；标签 label: 行首；# 注释；程序 ≤48 条，末尾自动停止取指',
].join('\n')

export const UNIT_LABEL: Record<UnitKind, string> = {
  alu: 'ALU',
  load: 'Load',
  store: 'Store',
  mul: 'Mul',
  div: 'Div',
  branch: 'Branch',
  jump: 'Jump',
}

const SIGNED_IMM_MIN = -32768
const SIGNED_IMM_MAX = 32767
const LOGIC_IMM_MAX = 65535

const R_OPS = ['add', 'sub', 'and', 'or', 'slt', 'mul', 'div'] as const
const I_ALU_OPS = ['addi', 'slti', 'andi', 'ori'] as const
const MEM_OPS = ['lw', 'sw'] as const
const BRANCH_OPS = ['beq', 'bne'] as const

function isSignedImmOp(op: string): boolean {
  return op === 'addi' || op === 'slti' || op === 'lw' || op === 'sw'
}

/** 解析寄存器操作数：仅 $0..$15；失败返回 null */
export function parseRegToken(token: string): number | null {
  const m = /^\$([0-9]{1,2})$/.exec(token)
  if (!m) return null
  const n = Number(m[1])
  return n >= 0 && n < REG_COUNT ? n : null
}

/** 解析访存操作数 off($s)，允许括号周围空格；失败返回 null */
function parseMemOperand(token: string): { off: number; base: number } | null {
  const m = /^(-?\d+)\s*\(\s*(\$[0-9]{1,2})\s*\)$/.exec(token)
  if (!m) return null
  const off = Number(m[1])
  const base = parseRegToken(m[2])
  if (base === null || !Number.isInteger(off)) return null
  return { off, base }
}

function unitOf(op: RobOp): UnitKind {
  switch (op) {
    case 'add': case 'sub': case 'and': case 'or': case 'slt':
    case 'addi': case 'slti': case 'andi': case 'ori':
      return 'alu'
    case 'lw': return 'load'
    case 'sw': return 'store'
    case 'mul': return 'mul'
    case 'div': return 'div'
    case 'beq': case 'bne': return 'branch'
    case 'j': return 'jump'
  }
}

/** 内部携带的行信息，最终不出现在 RobInstr 公开字段中 */
interface InstrInternal extends RobInstr {
  labelName?: string
  line?: number
  rawLine?: string
}

/**
 * 汇编器：逐行解析，结构化报错（行号 + 原因 + 原文），不抛异常。
 * 空程序返回 ok（program 为空数组），由参数校验层决定是否提示。
 */
export function parseProgram(text: string): RobParseResult {
  const errors: RobAsmError[] = []
  const program: InstrInternal[] = []
  const labels = new Map<string, number>()
  const rawLines = text.replace(/\r/g, '').split('\n')

  rawLines.forEach((rawLine, idx) => {
    const line = idx + 1
    let s = rawLine
    const hash = s.indexOf('#')
    if (hash >= 0) s = s.slice(0, hash)
    s = s.trim()
    if (s.length === 0) return

    // 行首标签：label: [指令]
    let rest = s
    const labelMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(s)
    if (labelMatch) {
      const name = labelMatch[1]
      if (labels.has(name)) {
        errors.push({ line, message: `标签 "${name}" 重复定义`, raw: rawLine })
      } else {
        labels.set(name, program.length)
      }
      rest = labelMatch[2].trim()
    }
    if (rest.length === 0) return

    const instr = parseInstruction(rest, line, rawLine, errors)
    if (instr) {
      instr.index = program.length
      program.push(instr)
    }
  })

  // 第二遍：解析分支/跳转标签为目标索引
  for (const ins of program) {
    if ((ins.unit === 'branch' || ins.unit === 'jump') && ins.target === null && ins.labelName) {
      const t = labels.get(ins.labelName)
      if (t === undefined) {
        errors.push({ line: ins.line ?? 0, message: `未知标签 "${ins.labelName}"`, raw: ins.rawLine ?? '' })
      } else {
        ins.target = t
      }
    }
  }

  if (errors.length === 0 && program.length > MAX_PROGRAM) {
    errors.push({
      line: 0,
      message: `程序超过上限 ${MAX_PROGRAM} 条（当前 ${program.length} 条）`,
      raw: '',
    })
  }

  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, program }
}

function parseInstruction(
  rest: string,
  line: number,
  rawLine: string,
  errors: RobAsmError[],
): InstrInternal | null {
  const fail = (message: string): null => {
    errors.push({ line, message, raw: rawLine })
    return null
  }
  const spaceIdx = rest.search(/\s/)
  const opStr = (spaceIdx < 0 ? rest : rest.slice(0, spaceIdx)).toLowerCase()
  const operandPart = spaceIdx < 0 ? '' : rest.slice(spaceIdx + 1).trim()
  const tokens = operandPart.length === 0 ? [] : operandPart.split(',').map((t) => t.trim())

  // 含内部空格且不是合法访存操作数 ⇒ 多半是缺逗号
  for (const t of tokens) {
    if (/\s/.test(t) && !parseMemOperand(t)) {
      return fail(`操作数 "${t}" 中缺少逗号分隔（操作数应以逗号隔开）`)
    }
  }

  if (opStr === 'halt') {
    return fail('不支持 halt：程序末尾会自动停止取指，ROB 排空即结束')
  }

  const op = opStr as RobOp
  if ((R_OPS as readonly string[]).includes(op)) {
    if (tokens.length !== 3) return fail(`${op} 需要 3 个操作数（$d,$s,$t），实际 ${tokens.length} 个`)
    const d = parseRegToken(tokens[0])
    const s1 = parseRegToken(tokens[1])
    const s2 = parseRegToken(tokens[2])
    if (d === null) return fail(`操作数 "${tokens[0]}" 不是寄存器（应为 $0..$${REG_COUNT - 1}）`)
    if (s1 === null) return fail(`操作数 "${tokens[1]}" 不是寄存器（应为 $0..$${REG_COUNT - 1}）`)
    if (s2 === null) return fail(`操作数 "${tokens[2]}" 不是寄存器（应为 $0..$${REG_COUNT - 1}）`)
    return {
      index: -1, op, unit: unitOf(op), dest: d, src1: s1, src2: s2, imm: null,
      target: null, writesReg: true, text: rest, line, rawLine,
    }
  }

  if ((I_ALU_OPS as readonly string[]).includes(op)) {
    if (tokens.length !== 3) return fail(`${op} 需要 3 个操作数（$t,$s,imm），实际 ${tokens.length} 个`)
    const t = parseRegToken(tokens[0])
    const s1 = parseRegToken(tokens[1])
    if (t === null) return fail(`操作数 "${tokens[0]}" 不是寄存器（应为 $0..$${REG_COUNT - 1}）`)
    if (s1 === null) return fail(`操作数 "${tokens[1]}" 不是寄存器（应为 $0..$${REG_COUNT - 1}）`)
    const imm = parseImm(tokens[2], op)
    if (imm === null) {
      return fail(
        isSignedImmOp(op)
          ? `立即数 "${tokens[2]}" 非法（${op} 要求 ${SIGNED_IMM_MIN}..${SIGNED_IMM_MAX} 的整数）`
          : `立即数 "${tokens[2]}" 非法（${op} 要求 0..${LOGIC_IMM_MAX} 的整数）`,
      )
    }
    return {
      index: -1, op, unit: unitOf(op), dest: t, src1: s1, src2: null, imm,
      target: null, writesReg: true, text: rest, line, rawLine,
    }
  }

  if ((MEM_OPS as readonly string[]).includes(op)) {
    if (tokens.length !== 2) return fail(`${op} 需要 2 个操作数（$t,off($s)），实际 ${tokens.length} 个`)
    const t = parseRegToken(tokens[0])
    if (t === null) return fail(`操作数 "${tokens[0]}" 不是寄存器（应为 $0..$${REG_COUNT - 1}）`)
    const m = parseMemOperand(tokens[1])
    if (!m) return fail(`访存操作数 "${tokens[1]}" 应形如 off($s)，如 4($2)`)
    if (m.off < SIGNED_IMM_MIN || m.off > SIGNED_IMM_MAX) {
      return fail(`偏移 ${m.off} 超出范围（${SIGNED_IMM_MIN}..${SIGNED_IMM_MAX}）`)
    }
    return {
      index: -1, op, unit: unitOf(op),
      dest: op === 'lw' ? t : null,
      src1: m.base,
      src2: op === 'sw' ? t : null,
      imm: m.off, target: null,
      writesReg: op === 'lw',
      text: rest, line, rawLine,
    }
  }

  if ((BRANCH_OPS as readonly string[]).includes(op)) {
    if (tokens.length !== 3) return fail(`${op} 需要 3 个操作数（$s,$t,label），实际 ${tokens.length} 个`)
    const s1 = parseRegToken(tokens[0])
    const s2 = parseRegToken(tokens[1])
    if (s1 === null) return fail(`操作数 "${tokens[0]}" 不是寄存器（应为 $0..$${REG_COUNT - 1}）`)
    if (s2 === null) return fail(`操作数 "${tokens[1]}" 不是寄存器（应为 $0..$${REG_COUNT - 1}）`)
    return {
      index: -1, op, unit: 'branch', dest: null, src1: s1, src2: s2, imm: null,
      target: null, labelName: tokens[2], writesReg: false, text: rest, line, rawLine,
    }
  }

  if (op === 'j') {
    if (tokens.length !== 1) return fail(`j 需要 1 个操作数（label），实际 ${tokens.length} 个`)
    return {
      index: -1, op, unit: 'jump', dest: null, src1: null, src2: null, imm: null,
      target: null, labelName: tokens[0], writesReg: false, text: rest, line, rawLine,
    }
  }

  return fail(
    `未知指令 "${opStr}"（支持：add/sub/and/or/slt/addi/slti/andi/ori/lw/sw/mul/div/beq/bne/j）`,
  )
}

function parseImm(token: string, op: string): number | null {
  if (!/^-?\d+$/.test(token)) return null
  const v = Number(token)
  if (isSignedImmOp(op)) {
    return v >= SIGNED_IMM_MIN && v <= SIGNED_IMM_MAX ? v : null
  }
  return v >= 0 && v <= LOGIC_IMM_MAX ? v : null
}
