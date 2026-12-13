/**
 * MIPS 教学子集 ISA 与汇编器（五级流水线实验专用）。
 *
 * 指令集（无分支延迟槽，写明于实验 assumptions）：
 * - R 型：add/sub/and/or/slt $d,$s,$t
 * - I 型 ALU：addi/slti $t,$s,imm（符号扩展，-32768..32767）；andi/ori $t,$s,imm（零扩展，0..65535）
 * - 访存：lw/sw $t,off($s)（off：-32768..32767）
 * - 分支：beq/bne $s,$t,label；跳转：j label
 * - 伪指令：halt（终止：停止取指，流水线排空后结束；不占用流水段）
 *
 * 约定：
 * - 寄存器 $0..$9，$0 恒零（写入被丢弃，读取恒为 0）。
 * - PC 用"指令索引"表示（0 基，指向下一条待取指指令）；真实 MIPS 为字节地址 4×index。
 * - 标签 label: 位于行首（可独占一行，也可与指令同行）；# 之后为注释。
 * - 数据内存按字寻址共 256 字（地址 0..255）。
 */

export type OpName =
  | 'add' | 'sub' | 'and' | 'or' | 'slt' | 'mul'
  | 'addi' | 'slti' | 'andi' | 'ori'
  | 'lw' | 'sw'
  | 'beq' | 'bne' | 'j' | 'halt'

export type InstrKind = 'alu' | 'mem' | 'branch' | 'j' | 'halt'

/** 译码后的指令（纯数据，可序列化，可直接进入流水线状态） */
export interface Instr {
  /** 指令在程序中的索引（0 基） */
  index: number
  op: OpName
  kind: InstrKind
  /** 写回目的寄存器（R 型 $d / I 型与 lw 的 $t）；sw、分支、j、halt 为 null */
  dest: number | null
  /** 第一源寄存器 $s（lw/sw 的基址寄存器） */
  src1: number | null
  /** 第二源寄存器 $t（R 型；beq/bne；sw 的存数寄存器） */
  src2: number | null
  /** 立即数 / 访存偏移 */
  imm: number | null
  /** 分支/跳转目标指令索引（汇编期解析标签） */
  target: number | null
  /** 是否写寄存器堆 */
  writesReg: boolean
  /** 展示用原文（去除标签与注释） */
  text: string
}

export interface AsmError {
  line: number
  message: string
  /** 该行原文（便于界面定位） */
  raw: string
}

export type ParseResult =
  | { ok: true; program: Instr[] }
  | { ok: false; errors: AsmError[] }

export const R_OPS = ['add', 'sub', 'and', 'or', 'slt'] as const
export const I_ALU_OPS = ['addi', 'slti', 'andi', 'ori'] as const
export const MEM_OPS = ['lw', 'sw'] as const
export const BRANCH_OPS = ['beq', 'bne'] as const

/** 汇编帮助文本（供 UI 提示） */
export const ISA_HELP = [
  'R 型：add/sub/and/or/slt $d,$s,$t',
  'I 型：addi/slti $t,$s,imm（符号扩展）；andi/ori $t,$s,imm（0..65535）',
  '访存：lw/sw $t,off($s)',
  '分支：beq/bne $s,$t,label 跳转：j label',
  '伪指令：halt（结束程序）；标签 label: 行首；# 注释',
].join('\n')

const SIGNED_IMM_MIN = -32768
const SIGNED_IMM_MAX = 32767
const LOGIC_IMM_MAX = 65535

/** 数据内存字数（按字寻址 0..255） */
export const MEM_WORDS = 256

function isSignedImmOp(op: string): boolean {
  return op === 'addi' || op === 'slti' || op === 'lw' || op === 'sw'
}

/** 解析寄存器操作数：仅 $0..$9；失败返回 null */
function parseReg(token: string): number | null {
  const m = /^\$([0-9])$/.exec(token)
  return m ? Number(m[1]) : null
}

/** 解析访存操作数 off($s)，允许括号周围有空格；失败返回 null */
function parseMemOperand(token: string): { off: number; base: number } | null {
  const m = /^(-?\d+)\s*\(\s*(\$[0-9])\s*\)$/.exec(token)
  if (!m) return null
  const off = Number(m[1])
  const base = parseReg(m[2])
  if (base === null || !Number.isInteger(off)) return null
  return { off, base }
}

/**
 * 汇编器：逐行解析，结构化报错（行号 + 原因 + 原文）。
 * 空程序返回 ok（program 为空数组），由参数校验层决定是否提示。
 */
export function parseProgram(text: string, singleCycleMul = false): ParseResult {
  const errors: AsmError[] = []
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

    const instr = parseInstruction(rest, line, rawLine, errors, singleCycleMul)
    if (instr) {
      instr.index = program.length
      program.push(instr)
    }
  })

  // 第二遍：解析分支/跳转标签为目标索引
  for (const ins of program) {
    if ((ins.kind === 'branch' || ins.kind === 'j') && ins.target === null && ins.labelName) {
      const t = labels.get(ins.labelName)
      if (t === undefined) {
        errors.push({ line: ins.line ?? 0, message: `未知标签 "${ins.labelName}"`, raw: ins.rawLine ?? '' })
      } else {
        ins.target = t
      }
    }
  }

  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, program }
}

// 内部携带的行信息，最终不出现在 Instr 公开字段中（用可选私有字段）
interface InstrInternal extends Instr {
  labelName?: string
  line?: number
  rawLine?: string
}

function parseInstruction(
  rest: string,
  line: number,
  rawLine: string,
  errors: AsmError[],
  singleCycleMul: boolean,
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

  const op = opStr as OpName
  if (op === 'halt') {
    if (tokens.length !== 0) return fail('halt 不需要操作数')
    return { index: -1, op, kind: 'halt', dest: null, src1: null, src2: null, imm: null, target: null, writesReg: false, text: rest, line, rawLine }
  }

  if ((singleCycleMul && op === 'mul') || (R_OPS as readonly string[]).includes(op)) {
    if (tokens.length !== 3) return fail(`${op} 需要 3 个操作数（$d,$s,$t），实际 ${tokens.length} 个`)
    const d = parseReg(tokens[0])
    const s1 = parseReg(tokens[1])
    const s2 = parseReg(tokens[2])
    if (d === null) return fail(`操作数 "${tokens[0]}" 不是寄存器（应为 $0..$9）`)
    if (s1 === null) return fail(`操作数 "${tokens[1]}" 不是寄存器（应为 $0..$9）`)
    if (s2 === null) return fail(`操作数 "${tokens[2]}" 不是寄存器（应为 $0..$9）`)
    return { index: -1, op, kind: 'alu', dest: d, src1: s1, src2: s2, imm: null, target: null, writesReg: true, text: rest, line, rawLine }
  }

  if ((I_ALU_OPS as readonly string[]).includes(op)) {
    if (tokens.length !== 3) return fail(`${op} 需要 3 个操作数（$t,$s,imm），实际 ${tokens.length} 个`)
    const t = parseReg(tokens[0])
    const s1 = parseReg(tokens[1])
    if (t === null) return fail(`操作数 "${tokens[0]}" 不是寄存器（应为 $0..$9）`)
    if (s1 === null) return fail(`操作数 "${tokens[1]}" 不是寄存器（应为 $0..$9）`)
    const imm = parseImm(tokens[2], op)
    if (imm === null) {
      return fail(
        isSignedImmOp(op)
          ? `立即数 "${tokens[2]}" 非法（${op} 要求 ${SIGNED_IMM_MIN}..${SIGNED_IMM_MAX} 的整数）`
          : `立即数 "${tokens[2]}" 非法（${op} 要求 0..${LOGIC_IMM_MAX} 的整数）`,
      )
    }
    return { index: -1, op, kind: 'alu', dest: t, src1: s1, src2: null, imm, target: null, writesReg: true, text: rest, line, rawLine }
  }

  if ((MEM_OPS as readonly string[]).includes(op)) {
    if (tokens.length !== 2) return fail(`${op} 需要 2 个操作数（$t,off($s)），实际 ${tokens.length} 个`)
    const t = parseReg(tokens[0])
    if (t === null) return fail(`操作数 "${tokens[0]}" 不是寄存器（应为 $0..$9）`)
    const m = parseMemOperand(tokens[1])
    if (!m) return fail(`访存操作数 "${tokens[1]}" 应形如 off($s)，如 4($2)`)
    if (m.off < SIGNED_IMM_MIN || m.off > SIGNED_IMM_MAX) {
      return fail(`偏移 ${m.off} 超出范围（-32768..32767）`)
    }
    return {
      index: -1, op, kind: 'mem',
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
    const s1 = parseReg(tokens[0])
    const s2 = parseReg(tokens[1])
    if (s1 === null) return fail(`操作数 "${tokens[0]}" 不是寄存器（应为 $0..$9）`)
    if (s2 === null) return fail(`操作数 "${tokens[1]}" 不是寄存器（应为 $0..$9）`)
    return { index: -1, op, kind: 'branch', dest: null, src1: s1, src2: s2, imm: null, target: null, labelName: tokens[2], writesReg: false, text: rest, line, rawLine }
  }

  if (op === 'j') {
    if (tokens.length !== 1) return fail(`j 需要 1 个操作数（label），实际 ${tokens.length} 个`)
    return { index: -1, op, kind: 'j', dest: null, src1: null, src2: null, imm: null, target: null, labelName: tokens[0], writesReg: false, text: rest, line, rawLine }
  }

  return fail(
    `未知指令 "${opStr}"（支持：${[...R_OPS, ...I_ALU_OPS, ...MEM_OPS, ...BRANCH_OPS, 'j', 'halt'].join('/')}）`,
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
