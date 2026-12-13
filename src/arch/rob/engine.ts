import type { MetricGroup, ParamSpec, ParamValues, SimEvent, Simulator, StepOutcome } from '../../core/types'
import {
  MEM_WORDS,
  REG_COUNT,
  UNIT_LABEL,
  parseProgram,
  type RobInstr,
  type RobOp,
  type UnitKind,
} from './isa'

export {
  ISA_HELP,
  MAX_PROGRAM,
  MEM_WORDS,
  REG_COUNT,
  UNIT_LABEL,
  parseProgram,
} from './isa'
export type { RobAsmError, RobInstr, RobOp, RobParseResult, UnitKind } from './isa'

/**
 * ROB / 顺序提交 / 精确异常教学模拟器（，覆盖误区 精确提交）。
 *
 * ── 四阶段与周期模型（本实验的核心假设）──────────────────────────────────────
 * 1 步 = 1 个时钟周期（cycle，从 1 开始）。每个周期严格按以下顺序执行三段：
 *   ① 提交 Commit：从 ROB 头开始，按程序序提交最多 commitWidth 条；
 *   ② 执行 Execute：推进/启动执行部件，完成者把值写入 ROB 条目并标记 complete；
 *      分支方向在同周期其他部件完成之后解析；异常在开始执行时检测并记录；
 *   ③ 发射 Issue：按取指顺序发射最多 1 条（issueWidth 固定为 1），ROB 有空位才发射。
 * 因此：发射的指令最早下一周期开始执行；执行完成的指令最早下一周期提交；
 * 分支在周期末解析，本周期已完成的更年轻错误路径指令会先计入"已完成"再被作废。
 *
 * ── ROB 与寄存器重命名 ──────────────────────────────────────────────────────
 * ROB 为线性表（在飞条目按程序序排列；容量 2..12）。每条指令发射时分配唯一标签
 * seq（= 动态指令序号，也是 entries 下标）：
 * - 写目的寄存器的指令把 specRAT[dest] 改指向自己的 seq；
 * - 源操作数若在 specRAT 中有未提交生产者，则记录生产者 seq 作为标签等待；
 *   否则直接读架构寄存器堆 ARF；
 * - 只有提交才写 ARF 与内存（store 在提交拍写内存），并清除指向自己的映射；
 * - 误预测/异常作废后从 ARF + 剩余 ROB 条目按序重建 specRAT。
 * 这样 WAW/WAR 被重命名消除，错误路径的寄存器与 store 永远不会污染架构状态。
 *
 * ── 完成与提交（精确提交：乱序执行 ≠ 乱序提交）────────────────────────────────
 * 不同单元延迟可配（ALU/load-store/mul/div/branch），后发射的短延迟指令可以先完成；
 * 但 ROB 头未就绪时，其后已完成的指令只能在 ROB 中等待。提交严格按 ROB 顺序进行，
 * 所以架构可见状态永远等价于顺序执行到已提交前缀。实现中 `commitCycle` 单调递增，
 * 而 `completeCycle` 可以乱序——两者直接对照即为误区 精确提交 的反例证据。
 *
 * ── 分支预测与恢复 ──────────────────────────────────────────────────────────
 * predictMode：static-not-taken（默认）/ static-taken / one-bit / two-bit / perfect。
 * - 1 位计数器初值 0（预测不跳转）；2 位初值 01（弱不跳转，>=10 预测跳转）；
 *   计数器按静态分支指令索引（相当于按 PC 索引的 BHT，未建模别名冲突）；
 * - 分支在 EX 阶段（执行完成拍）解析；为防错误路径污染预测器，分支按程序序解析
 *   （更老的未解析分支会阻塞更年轻分支的解析）；
 * - 预测错误：分支本身保留并继续，比它年轻的 ROB 条目全部标记 squash 并移出 ROB，
 *   取指重定向到真实目标；统计误预测次数、作废条数、其中已完成的条数；
 * - j 无条件跳转视为"预测 taken 且必然正确"，不产生误预测；
 * - perfect 为教学对照：initState 用独立顺序解释器预生成动态分支结果序列（oracle），
 *   发射时按序取用；它不是可实现硬件，只用于展示"预测完美时误预测=0"。
 *
 * ── 精确异常 ────────────────────────────────────────────────────────────────
 * div 除数为 0 或 lw/sw 地址越界会在开始执行时检测；检测后只在 ROB 条目记录
 * exception 标记并立即完成（不消耗完整延迟），绝不立即生效。当该指令成为 ROB 头
 * （其前指令全部提交）时，在下一次提交阶段响应：该指令不提交、其后所有指令作废，
 * 架构状态保持为"顺序执行到该指令之前"的状态，模拟停机。本模型不实现异常处理程序
 * （无 trap 入口/处理器态），这是明确的教学简化。
 *
 * ── 访存（简化）─────────────────────────────────────────────────────────────
 * 数据内存按字寻址 64 字；不建模 Cache。为避免访存消歧，采用按序访存：
 * 任何 load/store 开始执行前，所有更老的 load 必须已完成、所有更老的 store 必须已提交；
 * load 在完成拍读取内存，store 只在提交拍写内存。因此错误路径 store 永不改内存。
 *
 * ── 有界性与确定性 ─────────────────────────────────────────────────────────
 * 程序 ≤48 条；周期上限 500，超限置 runtimeError 并停机（绝不静默死循环）。
 * 引擎不使用随机数；相同参数两次运行状态逐字节一致（测试钉住）。
 * 事件使用环形缓冲（最近 400 条 + 总计数），状态可 structuredClone/JSON 序列化。
 *
 * ── 状态输出 ───────────────────────────────────────────────────────────────
 * cycle/pc、ARF、specRAT、内存、在飞 ROB 标签列表 rob、全部已发射条目 entries、
 * 分支预测器状态与每分支计数、统计（提交/作废/误预测/ROB 满阻塞/异常）、事件。
 * 每条 entries 条目含 issue/execStart/execEnd/complete/commit/squash 周期，
 * 视图据此绘制每条指令的时间线。
 *
 * ── 未实现/简化（明确写清）─────────────────────────────────────────────────
 * 不建模：多发射（issueWidth 固定 1）、异常处理程序、分支延迟槽、Cache/虚拟内存、
 * 真实 MIPS div 的 hi/lo、load 推测与访存消歧、预测器别名冲突、重排序缓冲之外的
 * 存储队列、指令精确的字节地址（PC 用指令索引）、停顿信号与时钟门控。
 */

// ---------------- 常量 ----------------

/** 事件环形缓冲上限 */
const MAX_RECENT_EVENTS = 400
/** 周期保护上限：超限置错误停机（绝不静默循环） */
export const CYCLE_LIMIT = 500
/** ROB 容量范围 */
const ROB_MIN = 2
const ROB_MAX = 12
/** 提交宽度范围 */
const COMMIT_MIN = 1
const COMMIT_MAX = 2
/** 部件延迟范围（周期） */
const LAT_MIN = 1
const LAT_MAX = 20

// ---------------- 参数 ----------------

export type PredictMode = 'static-not-taken' | 'static-taken' | 'one-bit' | 'two-bit' | 'perfect'

export const PREDICT_MODES: readonly PredictMode[] = [
  'static-not-taken',
  'static-taken',
  'one-bit',
  'two-bit',
  'perfect',
]

export const PREDICT_MODE_LABEL: Record<PredictMode, string> = {
  'static-not-taken': '静态：预测不跳转（默认）',
  'static-taken': '静态：预测跳转',
  'one-bit': '动态：1 位饱和计数器（初值 0=不跳转）',
  'two-bit': '动态：2 位饱和计数器（初值 01=弱不跳转）',
  'perfect': '理想：完美预测（oracle，教学对照）',
}

/** 2 位计数器状态文案（值 0..3） */
export const TWO_BIT_LABEL = ['00 强不跳转 SN', '01 弱不跳转 WN', '10 弱跳转 WT', '11 强跳转 ST']

export const DEFAULT_PROGRAM = `addi $1,$0,5
addi $2,$0,3
bne $1,$2,target
addi $3,$0,111
addi $4,$0,222
target: addi $5,$0,333`

function numParam(params: ParamValues, key: string, fallback: number): number {
  const v = params[key]
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? n : fallback
}

export const PARAM_SPECS: ParamSpec[] = [
  {
    key: 'programText', type: 'text', label: '汇编程序（MIPS 整数教学子集）',
    multiline: true, default: DEFAULT_PROGRAM,
    placeholder: 'addi $1,$0,5\nbne $1,$2,target\naddi $3,$0,111\ntarget: addi $5,$0,333',
    help: 'add/sub/and/or/slt、addi/slti/andi/ori、lw/sw、mul/div、beq/bne、j。寄存器 $0..$15（$0 恒零）；标签行首；# 注释；≤48 条；无 halt。',
    group: '程序',
    validate: (v) => {
      const r = parseProgram(v)
      if (!r.ok) return r.errors.map((e) => (e.line > 0 ? `第${e.line}行：${e.message}` : e.message)).join('；')
      if (r.program.length === 0) return '程序为空：请至少写一条指令'
      return null
    },
  },
  {
    key: 'robSize', type: 'number', label: 'ROB 容量（条目数）', default: 8,
    min: ROB_MIN, max: ROB_MAX, integer: true, unit: '项', group: 'ROB 与提交',
    help: 'ROB 满则停止发射；头部指令未完成时，后续已完成指令只能等待，不能越过提交',
  },
  {
    key: 'commitWidth', type: 'number', label: '每周期提交条数（commitWidth）', default: 1,
    min: COMMIT_MIN, max: COMMIT_MAX, integer: true, unit: '条', group: 'ROB 与提交',
    help: '每周期从 ROB 头连续提交最多该数量已完成指令；发射宽度固定为 1（不提供参数）',
  },
  {
    key: 'predictMode', type: 'select', label: '分支预测模式（Predictor）', default: 'static-not-taken',
    options: PREDICT_MODES.map((m) => ({ value: m, label: PREDICT_MODE_LABEL[m] })),
    group: '分支预测',
    help: '1 位/2 位计数器按静态分支指令索引；perfect 用 oracle 预生成动态分支结果（仅教学对照）',
  },
  { key: 'aluLat', type: 'number', label: 'ALU 延迟（add/sub/逻辑/addi 等）', default: 1, min: LAT_MIN, max: LAT_MAX, integer: true, unit: '周期', group: '执行部件延迟（周期）' },
  { key: 'loadLat', type: 'number', label: '访存延迟（lw/sw）', default: 2, min: LAT_MIN, max: LAT_MAX, integer: true, unit: '周期', group: '执行部件延迟（周期）' },
  { key: 'mulLat', type: 'number', label: '乘法延迟（mul）', default: 6, min: LAT_MIN, max: LAT_MAX, integer: true, unit: '周期', group: '执行部件延迟（周期）' },
  { key: 'divLat', type: 'number', label: '除法延迟（div）', default: 12, min: LAT_MIN, max: LAT_MAX, integer: true, unit: '周期', group: '执行部件延迟（周期）' },
  { key: 'branchLat', type: 'number', label: '分支解析延迟（beq/bne/j）', default: 3, min: LAT_MIN, max: LAT_MAX, integer: true, unit: '周期', group: '执行部件延迟（周期）' },
]

export interface RobCfg {
  robSize: number
  commitWidth: number
  aluLat: number
  loadLat: number
  mulLat: number
  divLat: number
  branchLat: number
  predictMode: PredictMode
}

function latencyOf(cfg: RobCfg, unit: UnitKind): number {
  switch (unit) {
    case 'alu': return cfg.aluLat
    case 'load': case 'store': return cfg.loadLat
    case 'mul': return cfg.mulLat
    case 'div': return cfg.divLat
    case 'branch': case 'jump': return cfg.branchLat
  }
}

// ---------------- 状态 ----------------

export type EntryState = 'issue' | 'exec' | 'complete'
export type SquashReason = 'mispredict' | 'exception'

/** ROB 条目 = 一条已发射的动态指令（纯数据，可 JSON 序列化） */
export interface RobEntry {
  /** ROB 标签；数值等于动态指令序号与 entries 下标 */
  seq: number
  /** 静态指令索引（程序中的位置；循环中同一 index 可出现多次） */
  index: number
  text: string
  op: RobOp
  unit: UnitKind
  /** 目的寄存器（写寄存器指令；$0 写入被忽略） */
  dest: number | null
  src1: number | null
  src2: number | null
  /** 第一源：生产者 ROB 标签（未就绪）/ 直接读得的值 */
  src1Tag: number | null
  src1Val: number | null
  /** 第二源：生产者 ROB 标签 / 直接读得的值 */
  src2Tag: number | null
  src2Val: number | null
  imm: number | null
  target: number | null
  state: EntryState
  /** 执行剩余周期（启动拍计 1） */
  remaining: number
  /** 结果或 store 的存数值 */
  value: number | null
  /** 访存地址（执行开始时计算） */
  addr: number | null
  /** 执行阶段检测到的异常标记（不立即生效） */
  exception: boolean
  exceptionReason: string | null
  /** 分支预测方向（发射时确定；非分支为 null） */
  predictedTaken: boolean | null
  /** 分支真实方向（解析时确定） */
  actualTaken: boolean | null
  /** 动态预测器：解析前/后的计数器状态（静态/perfect 为 null） */
  predictorBefore: number | null
  predictorAfter: number | null
  /** 发射时被覆盖的 specRAT 旧生产者标签（仅展示） */
  oldDestTag: number | null
  issueCycle: number
  execStart: number | null
  execEnd: number | null
  completeCycle: number | null
  /** 分支解析周期（可能晚于 completeCycle：分支按程序序解析） */
  resolvedCycle: number | null
  commitCycle: number | null
  squashCycle: number | null
  squashReason: SquashReason | null
}

export interface ExceptionInfo {
  seq: number
  index: number
  text: string
  reason: string
  /** 异常在执行阶段被检测到的周期 */
  detectedCycle: number
  /** 异常在 ROB 头被响应的周期 */
  responseCycle: number
  /** 响应时已提交的指令数（= 异常指令之前的全部指令） */
  committedBefore: number
  /** 响应时被作废的更年轻指令数 */
  squashedYounger: number
  /** 其中已经执行完成的条数 */
  squashedYoungerCompleted: number
}

export interface RobState {
  cycle: number
  /** 取指 PC（指令索引；指向下一条待发射指令） */
  pc: number
  program: RobInstr[]
  programLength: number
  /** 架构寄存器堆 ARF（$0 恒 0） */
  regs: number[]
  /** 投机映射表：specRAT[reg] = 未提交生产者的 ROB 标签（null=读 ARF） */
  specRat: (number | null)[]
  /** 数据内存（按字寻址 64 字；只在提交时被 store 修改） */
  mem: number[]
  cfg: RobCfg
  /** 在飞 ROB 标签（按程序序；rob[0] 为头） */
  rob: number[]
  /** 全部已发射动态指令（含已提交/已作废，供时间线对照） */
  entries: RobEntry[]
  nextSeq: number
  /** 分支预测器状态（按静态 branch index；1 位 0/1，2 位 0..3） */
  predictorState: number[]
  branchVisits: number[]
  branchMispredicts: number[]
  /** perfect 模式的动态分支真实方向序列（oracle） */
  oracle: boolean[]
  oracleCursor: number
  parseError: string | null
  runtimeError: string | null
  /** 精确异常响应或周期上限导致的停机 */
  halted: boolean
  doneAnnounced: boolean
  // 统计（从真实轨迹累计）
  issueCount: number
  commitCount: number
  mispredictCount: number
  /** 被作废的更年轻指令数（不含异常指令本身；误预测不含分支本身） */
  squashedCount: number
  /** 被作废者中已执行完成的条数（乱序执行≠乱序提交的直接证据） */
  squashedCompleted: number
  robFullStallCycles: number
  maxRobOccupancy: number
  exceptionInfo: ExceptionInfo | null
  /** ROB 满阻塞只在起始周期播报一次 */
  stallNoted: boolean
  recentEvents: SimEvent[]
  eventCount: number
}

// ---------------- 工具 ----------------

function fmtNum(v: number): string {
  if (Number.isInteger(v)) return String(v)
  return String(Number(v.toFixed(4)))
}

function makeErrorState(msg: string, cfg: RobCfg): RobState {
  return {
    cycle: 0, pc: 0, program: [], programLength: 0,
    regs: new Array(REG_COUNT).fill(0),
    specRat: new Array(REG_COUNT).fill(null),
    mem: new Array(MEM_WORDS).fill(0),
    cfg,
    rob: [], entries: [], nextSeq: 0,
    predictorState: [], branchVisits: [], branchMispredicts: [],
    oracle: [], oracleCursor: 0,
    parseError: msg, runtimeError: null, halted: false, doneAnnounced: false,
    issueCount: 0, commitCount: 0, mispredictCount: 0,
    squashedCount: 0, squashedCompleted: 0,
    robFullStallCycles: 0, maxRobOccupancy: 0,
    exceptionInfo: null, stallNoted: false,
    recentEvents: [], eventCount: 0,
  }
}

function readCfg(params: ParamValues): RobCfg | string {
  const modeRaw = String(params.predictMode ?? 'static-not-taken')
  if (!(PREDICT_MODES as readonly string[]).includes(modeRaw)) {
    return `参数错误：未知的预测模式 "${modeRaw}"（支持 ${PREDICT_MODES.join('/')}）`
  }
  const cfg: RobCfg = {
    robSize: numParam(params, 'robSize', 8),
    commitWidth: numParam(params, 'commitWidth', 1),
    aluLat: numParam(params, 'aluLat', 1),
    loadLat: numParam(params, 'loadLat', 2),
    mulLat: numParam(params, 'mulLat', 6),
    divLat: numParam(params, 'divLat', 12),
    branchLat: numParam(params, 'branchLat', 3),
    predictMode: modeRaw as PredictMode,
  }
  if (!Number.isInteger(cfg.robSize) || cfg.robSize < ROB_MIN || cfg.robSize > ROB_MAX) {
    return `参数错误：ROB 容量必须为 ${ROB_MIN}..${ROB_MAX} 的整数，当前为 ${cfg.robSize}（容量 0/1 无法容纳流水）`
  }
  if (!Number.isInteger(cfg.commitWidth) || cfg.commitWidth < COMMIT_MIN || cfg.commitWidth > COMMIT_MAX) {
    return `参数错误：提交宽度必须为 ${COMMIT_MIN}..${COMMIT_MAX} 的整数，当前为 ${cfg.commitWidth}`
  }
  const lats: [string, number][] = [
    ['ALU 延迟', cfg.aluLat], ['访存延迟', cfg.loadLat], ['乘法延迟', cfg.mulLat],
    ['除法延迟', cfg.divLat], ['分支延迟', cfg.branchLat],
  ]
  for (const [name, v] of lats) {
    if (!Number.isInteger(v) || v < LAT_MIN || v > LAT_MAX) {
      return `参数错误：${name}必须为 ${LAT_MIN}..${LAT_MAX} 的整数，当前为 ${v}`
    }
  }
  return cfg
}

/**
 * perfect 预测器专用：从初始架构状态顺序执行程序，记录每个动态分支的真实方向。
 * 仅用于生成 oracle（并非被测引擎语义的一部分，也不供测试生成标准答案）。
 * 带 20000 条动态指令上限，防止无限循环把 initState 拖死。
 */
function buildBranchOracle(program: RobInstr[]): boolean[] {
  const regs = new Array(REG_COUNT).fill(0)
  const mem = new Array(MEM_WORDS).fill(0)
  const out: boolean[] = []
  const CAP = 20000
  let pc = 0
  let steps = 0
  while (pc >= 0 && pc < program.length && steps < CAP) {
    steps++
    const ins = program[pc]
    const v1 = ins.src1 === null ? 0 : regs[ins.src1]
    const v2 = ins.src2 === null ? 0 : regs[ins.src2]
    let next = pc + 1
    switch (ins.op) {
      case 'add': if (ins.dest !== 0) regs[ins.dest!] = v1 + v2; break
      case 'sub': if (ins.dest !== 0) regs[ins.dest!] = v1 - v2; break
      case 'and': if (ins.dest !== 0) regs[ins.dest!] = v1 & v2; break
      case 'or': if (ins.dest !== 0) regs[ins.dest!] = v1 | v2; break
      case 'slt': if (ins.dest !== 0) regs[ins.dest!] = v1 < v2 ? 1 : 0; break
      case 'addi': if (ins.dest !== 0) regs[ins.dest!] = v1 + (ins.imm ?? 0); break
      case 'slti': if (ins.dest !== 0) regs[ins.dest!] = v1 < (ins.imm ?? 0) ? 1 : 0; break
      case 'andi': if (ins.dest !== 0) regs[ins.dest!] = v1 & (ins.imm ?? 0); break
      case 'ori': if (ins.dest !== 0) regs[ins.dest!] = v1 | (ins.imm ?? 0); break
      case 'mul': if (ins.dest !== 0) regs[ins.dest!] = v1 * v2; break
      case 'div':
        if (v2 === 0) return out
        if (ins.dest !== 0) regs[ins.dest!] = Math.trunc(v1 / v2)
        break
      case 'lw': {
        const addr = v1 + (ins.imm ?? 0)
        if (addr < 0 || addr >= MEM_WORDS) return out
        if (ins.dest !== 0) regs[ins.dest!] = mem[addr]
        break
      }
      case 'sw': {
        const addr = v1 + (ins.imm ?? 0)
        if (addr < 0 || addr >= MEM_WORDS) return out
        mem[addr] = v2
        break
      }
      case 'beq': {
        const taken = v1 === v2
        out.push(taken)
        next = taken ? (ins.target ?? pc + 1) : pc + 1
        break
      }
      case 'bne': {
        const taken = v1 !== v2
        out.push(taken)
        next = taken ? (ins.target ?? pc + 1) : pc + 1
        break
      }
      case 'j': next = ins.target ?? pc + 1; break
    }
    pc = next
  }
  return out
}

/** 手写克隆（状态保持 structuredClone 兼容） */
function cloneState(s: RobState): RobState {
  return {
    ...s,
    regs: s.regs.slice(),
    specRat: s.specRat.slice(),
    mem: s.mem.slice(),
    cfg: { ...s.cfg },
    rob: s.rob.slice(),
    entries: s.entries.map((e) => ({ ...e })),
    predictorState: s.predictorState.slice(),
    branchVisits: s.branchVisits.slice(),
    branchMispredicts: s.branchMispredicts.slice(),
    oracle: s.oracle.slice(),
    exceptionInfo: s.exceptionInfo ? { ...s.exceptionInfo } : null,
    recentEvents: s.recentEvents.slice(),
  }
}

function isDoneInternal(s: RobState): boolean {
  if (s.parseError || s.runtimeError || s.halted) return true
  if (s.pc < s.programLength) return false
  return s.rob.length === 0
}

/** 从 ARF + 剩余 ROB 条目按序重建投机映射（误预测/异常恢复的正确性关键） */
function rebuildSpecRat(s: RobState): void {
  for (let r = 0; r < REG_COUNT; r++) s.specRat[r] = null
  for (const tag of s.rob) {
    const e = s.entries[tag]
    if (e.dest !== null && e.dest !== 0) s.specRat[e.dest] = e.seq
  }
}

function sourceReady(s: RobState, tag: number | null, c: number): boolean {
  if (tag === null) return true
  const p = s.entries[tag]
  return p.squashCycle === null && p.completeCycle !== null && p.completeCycle < c
}

function operand1(s: RobState, e: RobEntry): number {
  if (e.src1Tag !== null) return s.entries[e.src1Tag].value ?? 0
  return e.src1Val ?? 0
}

function operand2(s: RobState, e: RobEntry): number {
  if (e.src2Tag !== null) return s.entries[e.src2Tag].value ?? 0
  return e.src2Val ?? 0
}

/** 按序访存就绪：更老 load 已完成、更老 store 已提交（否则不得开始执行） */
function memoryOrderReady(s: RobState, e: RobEntry): boolean {
  for (let i = 0; i < e.seq; i++) {
    const older = s.entries[i]
    if (older.squashCycle !== null) continue
    if (older.unit === 'load' && older.completeCycle === null) return false
    if (older.unit === 'store' && older.commitCycle === null) return false
  }
  return true
}

/** 乱序完成对数：动态序 i<j 但 completeCycle(j) < completeCycle(i) 的已执行完结对 */
export function outOfOrderCompletionPairs(entries: readonly RobEntry[]): number {
  let n = 0
  for (let i = 0; i < entries.length; i++) {
    const a = entries[i]
    if (a.completeCycle === null) continue
    for (let j = i + 1; j < entries.length; j++) {
      const b = entries[j]
      if (b.completeCycle !== null && b.completeCycle < a.completeCycle) n++
    }
  }
  return n
}

/** 本周期提交两条及以上的周期列表（提交宽度 >1 的直接证据） */
export function sameCycleCommitCycles(entries: readonly RobEntry[]): number[] {
  const counts = new Map<number, number>()
  for (const e of entries) {
    if (e.commitCycle !== null) counts.set(e.commitCycle, (counts.get(e.commitCycle) ?? 0) + 1)
  }
  const out: number[] = []
  for (const [c, n] of counts) if (n >= 2) out.push(c)
  return out.sort((a, b) => a - b)
}

/** 分支计数器状态文案 */
export function predictorStateText(mode: PredictMode, v: number): string {
  if (mode === 'one-bit') return v === 1 ? '1 预测跳转 T' : '0 预测不跳转 N'
  if (mode === 'two-bit') return TWO_BIT_LABEL[v] ?? '—'
  return '—'
}

// ---------------- 引擎 ----------------

export const robSimulator: Simulator<RobState, ParamValues> = {
  initState(params) {
    const cfgOrErr = readCfg(params)
    if (typeof cfgOrErr === 'string') return makeErrorState(cfgOrErr, {
      robSize: 8, commitWidth: 1, aluLat: 1, loadLat: 2, mulLat: 6, divLat: 12,
      branchLat: 3, predictMode: 'static-not-taken',
    })
    const cfg = cfgOrErr
    const parsed = parseProgram(String(params.programText ?? ''))
    if (!parsed.ok) {
      return makeErrorState(
        parsed.errors.map((e) => (e.line > 0 ? `第${e.line}行：${e.message}` : e.message)).join('；'),
        cfg,
      )
    }
    if (parsed.program.length === 0) return makeErrorState('程序为空：请至少写一条指令', cfg)

    const len = parsed.program.length
    const predictorState = new Array(len).fill(0)
    if (cfg.predictMode === 'two-bit') {
      for (let i = 0; i < len; i++) predictorState[i] = 1 // 01 弱不跳转
    }
    const oracle = cfg.predictMode === 'perfect' ? buildBranchOracle(parsed.program) : []

    return {
      cycle: 0, pc: 0,
      program: parsed.program, programLength: len,
      regs: new Array(REG_COUNT).fill(0),
      specRat: new Array(REG_COUNT).fill(null),
      mem: new Array(MEM_WORDS).fill(0),
      cfg,
      rob: [], entries: [], nextSeq: 0,
      predictorState,
      branchVisits: new Array(len).fill(0),
      branchMispredicts: new Array(len).fill(0),
      oracle, oracleCursor: 0,
      parseError: null, runtimeError: null, halted: false, doneAnnounced: false,
      issueCount: 0, commitCount: 0, mispredictCount: 0,
      squashedCount: 0, squashedCompleted: 0,
      robFullStallCycles: 0, maxRobOccupancy: 0,
      exceptionInfo: null, stallNoted: false,
      recentEvents: [], eventCount: 0,
    }
  },

  isDone(state) {
    return isDoneInternal(state)
  },

  describeStep(state) {
    if (state.parseError) return `程序未能运行：${state.parseError}`
    if (state.runtimeError) return `运行时错误：${state.runtimeError}`
    if (state.exceptionInfo) {
      return `周期 ${state.cycle}：精确异常已响应（提交 ${state.commitCount} 条后停机）`
    }
    if (state.cycle === 0) return '周期 0：等待开始'
    const committed = state.entries.filter((e) => e.commitCycle === state.cycle).length
    const completed = state.entries.filter((e) => e.completeCycle === state.cycle).length
    const issued = state.entries.filter((e) => e.issueCycle === state.cycle).length
    const squashed = state.entries.filter((e) => e.squashCycle === state.cycle).length
    return [
      `周期 ${state.cycle}`,
      committed > 0 ? `提交 ${committed} 条` : null,
      completed > 0 ? `完成 ${completed} 条` : null,
      issued > 0 ? `发射 ${issued} 条` : null,
      squashed > 0 ? `作废 ${squashed} 条` : null,
      `ROB ${state.rob.length}/${state.cfg.robSize}`,
    ].filter(Boolean).join('｜')
  },

  step(state, _params): StepOutcome<RobState> {
    const s = cloneState(state)
    if (s.parseError || s.runtimeError || isDoneInternal(s)) return { state: s, events: [] }

    if (s.cycle >= CYCLE_LIMIT) {
      s.runtimeError = `超过周期上限 ${CYCLE_LIMIT}：模拟仍未完成（程序可能存在无法退出的循环），已强制停机以防无限循环`
      s.halted = true
      s.doneAnnounced = true
      const ev: SimEvent = {
        t: s.cycle, kind: 'error',
        message: `运行时错误：${s.runtimeError}`,
        explanation: '周期保护：教学模拟器设置硬性周期上限，超限明确报错而非静默无限运行。',
      }
      s.recentEvents.push(ev)
      if (s.recentEvents.length > MAX_RECENT_EVENTS) s.recentEvents.splice(0, s.recentEvents.length - MAX_RECENT_EVENTS)
      s.eventCount++
      return { state: s, events: [ev] }
    }

    const c = s.cycle + 1
    const events: SimEvent[] = []
    const push = (
      kind: string,
      actor: string,
      message: string,
      explanation?: string,
      data?: Record<string, unknown>,
    ): void => {
      const ev: SimEvent = { t: c, kind, actor, message, explanation, data }
      events.push(ev)
      s.recentEvents.push(ev)
      if (s.recentEvents.length > MAX_RECENT_EVENTS) s.recentEvents.splice(0, s.recentEvents.length - MAX_RECENT_EVENTS)
      s.eventCount++
    }

    // ================= ① 提交段 Commit =================
    let commitsThisCycle = 0
    while (commitsThisCycle < s.cfg.commitWidth && s.rob.length > 0) {
      const head = s.entries[s.rob[0]]
      if (head.exception) {
        respondException(s, head, c, push)
        break
      }
      if (head.completeCycle === null) break

      // 提交：写 ARF（$0 忽略）、清除指向自己的投机映射、store 此刻才写内存
      head.commitCycle = c
      s.rob.shift()
      let archText = ''
      if (head.dest !== null && head.dest !== 0) {
        s.regs[head.dest] = head.value ?? 0
        archText = ` → $${head.dest}=${fmtNum(head.value ?? 0)}`
        if (s.specRat[head.dest] === head.seq) s.specRat[head.dest] = null
      }
      let memText = ''
      if (head.unit === 'store' && head.addr !== null) {
        s.mem[head.addr] = head.value ?? 0
        memText = `；mem[${head.addr}]=${fmtNum(head.value ?? 0)}`
      }
      s.commitCount++
      commitsThisCycle++
      push(
        'commit', `#${head.seq}`,
        `提交 #${head.seq}：${head.text}${archText}${memText}`,
        '提交严格按 ROB 顺序进行。只有到提交拍才写架构寄存器堆与内存（store 此刻才落存），因此错误路径指令与异常指令之后的 store 永远不会污染架构状态；同时清除指向本条目的投机映射。',
        { seq: head.seq, dest: head.dest, value: head.value, storeAddr: head.unit === 'store' ? head.addr : null },
      )
    }

    // ================= ② 执行段 Execute =================
    if (!s.halted) {
      // ②a 推进已在执行的普通指令（先完成后启动；分支在同一周期其他完成之后解析）
      for (const tag of s.rob.slice()) {
        const e = s.entries[tag]
        if (e.state !== 'exec' || e.unit === 'branch' || e.unit === 'jump') continue
        e.remaining -= 1
        if (e.remaining <= 0) completeEntry(s, e, c, push)
      }

      // ②b 启动物理操作数已就绪的等待指令（按 ROB 顺序，确定性）
      for (const tag of s.rob.slice()) {
        const e = s.entries[tag]
        if (e.state !== 'issue') continue
        if (!sourceReady(s, e.src1Tag, c) || !sourceReady(s, e.src2Tag, c)) continue
        if (e.unit === 'load' || e.unit === 'store') {
          if (!memoryOrderReady(s, e)) continue
        }
        const started = startEntry(s, e, c, push)
        if (started && e.unit !== 'branch' && e.unit !== 'jump') {
          e.remaining -= 1
          if (e.remaining <= 0) completeEntry(s, e, c, push)
        }
      }

      // ②c 推进分支/跳转执行（包含本周期刚启动者；启动拍计 1 周期）
      for (const tag of s.rob.slice()) {
        const e = s.entries[tag]
        if (e.state !== 'exec' || (e.unit !== 'branch' && e.unit !== 'jump')) continue
        e.remaining -= 1
        if (e.remaining <= 0) {
          e.execEnd = c
          e.completeCycle = c
          e.state = 'complete'
        }
      }

      // ②d 按程序序解析分支/跳转（更老未解析分支阻塞更年轻者，防止错误路径污染预测器）
      for (const tag of s.rob.slice()) {
        const e = s.entries[tag]
        if (e.unit !== 'branch' && e.unit !== 'jump') continue
        if (e.actualTaken !== null) continue
        if (e.completeCycle === null || e.completeCycle > c) break
        if (e.squashCycle !== null) continue
        resolveBranch(s, e, c, push)
      }
    }

    // ================= ③ 发射段 Issue =================
    if (!s.halted) {
      if (s.pc < s.programLength) {
        if (s.rob.length >= s.cfg.robSize) {
          s.robFullStallCycles++
          if (!s.stallNoted) {
            s.stallNoted = true
            const nextText = s.program[s.pc]?.text ?? ''
            push(
              'rob-full', 'Issue',
              `发射阻塞：ROB 已满（${s.rob.length}/${s.cfg.robSize}），${nextText} 等待空位`,
              'ROB 是投机状态的容器：只有按序提交才能腾出条目。头部长延迟指令未完成时，后续短指令即使完成也不能提交，ROB 很快填满并阻塞发射。',
            )
          }
        } else {
          issueNext(s, c, push)
          s.stallNoted = false
        }
      } else {
        s.stallNoted = false
      }
    }

    // ================= 周期结束 =================
    s.cycle = c
    if (s.rob.length > s.maxRobOccupancy) s.maxRobOccupancy = s.rob.length

    if (isDoneInternal(s) && !s.doneAnnounced) {
      s.doneAnnounced = true
      push(
        'done', 'ROB',
        `程序结束：共 ${s.cycle} 周期，提交 ${s.commitCount} 条，作废 ${s.squashedCount} 条（其中 ${s.squashedCompleted} 条已完成执行），误预测 ${s.mispredictCount} 次`,
        '所有未作废指令都已按 ROB 顺序提交。完成顺序可以与程序序不同（乱序执行），但提交顺序始终等于程序序——乱序执行 ≠ 乱序提交。',
        { cycle: s.cycle, commits: s.commitCount, squashed: s.squashedCount, completedSquashed: s.squashedCompleted, mispredicts: s.mispredictCount },
      )
    }
    return { state: s, events }
  },

  metrics(state): MetricGroup[] {
    if (state.parseError) {
      return [{ title: '输入错误', metrics: [{ key: 'parseError', label: '错误', value: state.parseError }] }]
    }
    if (state.runtimeError) {
      return [{ title: '运行时错误', metrics: [{ key: 'runtimeError', label: '错误', value: state.runtimeError }] }]
    }
    const completed = state.entries.filter((e) => e.completeCycle !== null)
    const squashedRows = state.entries.filter((e) => e.squashCycle !== null)
    const completedNotCommitted = state.entries.filter((e) => e.completeCycle !== null && e.commitCycle === null)
    const sameCycleCommits = sameCycleCommitCycles(state.entries)
    const branchVisits = state.branchVisits.reduce((a, b) => a + b, 0)
    const accuracy = branchVisits > 0
      ? `${(((branchVisits - state.mispredictCount) / branchVisits) * 100).toFixed(1)}%`
      : '—'

    const run: MetricGroup = {
      title: 'ROB 运行统计（真实轨迹）',
      metrics: [
        { key: 'cycle', label: '周期数 Cycles', value: state.cycle, unit: '周期' },
        { key: 'issued', label: '已发射 Issued', value: state.issueCount, help: '顺序取指、每周期至多 1 条（发射宽度固定 1）' },
        { key: 'committed', label: '已提交 Committed', value: state.commitCount, help: '严格按 ROB 顺序；提交才写架构寄存器/内存' },
        { key: 'cpi', label: 'CPI（周期/提交指令）', value: state.commitCount > 0 ? Number((state.cycle / state.commitCount).toFixed(3)) : '—' },
        { key: 'completed', label: '已完成 Execute Completed', value: completed.length, help: '完成 = 值已写入 ROB 条目；完成不等于提交' },
        { key: 'completedNotCommitted', label: '完成但未提交（含作废等待者）', value: completedNotCommitted.length, help: '差值直接体现乱序执行与顺序提交的分离' },
        { key: 'squashed', label: '作废的年轻指令数', value: state.squashedCount, help: '误预测：分支之后的错误路径；异常：异常指令之后（均不含分支/异常指令本身）' },
        { key: 'squashedCompleted', label: '其中已完成执行者', value: state.squashedCompleted, help: '执行完成却永不提交——精确提交 的直接反例证据' },
        { key: 'invalidatedRows', label: '未提交离场条目', value: squashedRows.length, help: '含异常指令本身（异常指令不提交）' },
        { key: 'mispredict', label: '误预测 Mispredictions', value: state.mispredictCount },
        { key: 'robFull', label: 'ROB 满阻塞', value: state.robFullStallCycles, unit: '周期', help: 'ROB 无空位而暂停发射的周期数' },
        { key: 'exception', label: '精确异常', value: state.exceptionInfo ? `${state.exceptionInfo.text} @C${state.exceptionInfo.responseCycle}` : '未发生' },
      ],
    }

    const oooPairs = outOfOrderCompletionPairs(state.entries)
    const evidence: MetricGroup = {
      title: '乱序执行 ≠ 乱序提交（本次证据）',
      metrics: [
        { key: 'oooPairs', label: '完成顺序倒置对数', value: oooPairs, help: '动态序在后却先完成的对数；>0 即乱序完成' },
        { key: 'commitMonotonic', label: '提交周期单调递增', value: commitCyclesMonotonic(state.entries) ? '是（严格程序序）' : '否（错误）' },
        { key: 'commitWidth', label: '提交宽度', value: state.cfg.commitWidth, unit: '条/周期' },
        { key: 'doubleCommit', label: '同周期双提交周期', value: sameCycleCommits.length, help: sameCycleCommits.length > 0 ? `周期 ${sameCycleCommits.join('、')}` : '无' },
        { key: 'maxCommitsPerCycle', label: '单周期最多提交', value: maxCommitsPerCycle(state.entries), unit: '条' },
      ],
    }

    const machine: MetricGroup = {
      title: '当前机器状态',
      metrics: [
        { key: 'pc', label: '取指 PC', value: `${state.pc}/${state.programLength}` },
        { key: 'rob', label: 'ROB 占用', value: `${state.rob.length}/${state.cfg.robSize}` },
        { key: 'maxRob', label: 'ROB 最大占用', value: `${state.maxRobOccupancy}/${state.cfg.robSize}` },
        { key: 'head', label: 'ROB 头', value: state.rob.length > 0 ? `#${state.rob[0]} ${state.entries[state.rob[0]].text}` : '空' },
        { key: 'specRat', label: 'specRAT 非空映射', value: state.specRat.filter((v) => v !== null).length, help: '未提交生产者数量；提交/作废后清除或重建' },
        { key: 'predictor', label: '预测模式', value: PREDICT_MODE_LABEL[state.cfg.predictMode] },
        { key: 'branchVisits', label: '分支解析次数', value: branchVisits },
        { key: 'branchAccuracy', label: '预测准确率', value: accuracy },
      ],
    }

    const predictorRows: MetricGroup[] = []
    if (state.cfg.predictMode === 'one-bit' || state.cfg.predictMode === 'two-bit') {
      const metrics = state.program
        .map((ins, i) => ({ ins, i }))
        .filter(({ ins }) => ins.unit === 'branch')
        .map(({ ins, i }) => ({
          key: `pred-${i}`,
          label: `#${i} ${ins.text}`,
          value: `${predictorStateText(state.cfg.predictMode, state.predictorState[i])}｜解析 ${state.branchVisits[i]} 次，误预测 ${state.branchMispredicts[i]} 次`,
        }))
      predictorRows.push({ title: '分支预测器状态（按静态分支索引）', metrics })
    }

    return [run, evidence, machine, ...predictorRows]
  },
}

// ---------------- 内部函数（在 step 内通过闭包使用的事件 push 由参数传入） ----------------

type PushFn = (
  kind: string,
  actor: string,
  message: string,
  explanation?: string,
  data?: Record<string, unknown>,
) => void

function commitCyclesMonotonic(entries: readonly RobEntry[]): boolean {
  let last = -1
  for (const e of entries) {
    if (e.commitCycle === null) continue
    if (e.commitCycle < last) return false
    last = e.commitCycle
  }
  return true
}

function maxCommitsPerCycle(entries: readonly RobEntry[]): number {
  const counts = new Map<number, number>()
  for (const e of entries) {
    if (e.commitCycle === null) continue
    counts.set(e.commitCycle, (counts.get(e.commitCycle) ?? 0) + 1)
  }
  let max = 0
  for (const n of counts.values()) if (n > max) max = n
  return max
}

function issueNext(s: RobState, c: number, push: PushFn): void {
  const ins = s.program[s.pc]
  if (!ins) return
  const seq = s.nextSeq

  const read = (reg: number | null): { tag: number | null; val: number | null } => {
    if (reg === null) return { tag: null, val: null }
    if (reg === 0) return { tag: null, val: 0 }
    const tag = s.specRat[reg]
    if (tag !== null) return { tag, val: null }
    return { tag: null, val: s.regs[reg] }
  }

  const s1 = read(ins.src1)
  const s2 = read(ins.src2)

  // 寄存器重命名：写目的寄存器则 specRAT 指向本 ROB 标签（$0 不参与）
  let oldDestTag: number | null = null
  let renamedDest: number | null = null
  if (ins.writesReg && ins.dest !== null && ins.dest !== 0) {
    oldDestTag = s.specRat[ins.dest]
    s.specRat[ins.dest] = seq
    renamedDest = ins.dest
  }

  // 分支预测（发射时决定下一条 PC）
  let predictedTaken: boolean | null = null
  let predictorBefore: number | null = null
  if (ins.unit === 'branch') {
    switch (s.cfg.predictMode) {
      case 'static-not-taken':
        predictedTaken = false
        break
      case 'static-taken':
        predictedTaken = true
        break
      case 'one-bit':
        predictorBefore = s.predictorState[ins.index]
        predictedTaken = predictorBefore === 1
        break
      case 'two-bit':
        predictorBefore = s.predictorState[ins.index]
        predictedTaken = predictorBefore >= 2
        break
      case 'perfect':
        predictedTaken = s.oracle[s.oracleCursor] ?? false
        s.oracleCursor++
        break
    }
  } else if (ins.unit === 'jump') {
    predictedTaken = true
  }

  const entry: RobEntry = {
    seq, index: ins.index, text: ins.text, op: ins.op, unit: ins.unit,
    dest: ins.dest, src1: ins.src1, src2: ins.src2,
    src1Tag: s1.tag, src1Val: s1.val, src2Tag: s2.tag, src2Val: s2.val,
    imm: ins.imm, target: ins.target,
    state: 'issue', remaining: 0, value: null, addr: null,
    exception: false, exceptionReason: null,
    predictedTaken, actualTaken: null,
    predictorBefore, predictorAfter: null, oldDestTag,
    issueCycle: c, execStart: null, execEnd: null, completeCycle: null,
    resolvedCycle: null, commitCycle: null, squashCycle: null, squashReason: null,
  }
  s.entries.push(entry)
  s.rob.push(seq)
  s.nextSeq++
  s.issueCount++

  const tags = [s1.tag !== null ? `s1←#${s1.tag}` : null, s2.tag !== null ? `s2←#${s2.tag}` : null].filter(Boolean)
  const predText = predictedTaken === null ? '' : `；预测 ${predictedTaken ? '跳转 T' : '不跳转 N'}`
  push(
    'issue', `#${seq}`,
    `发射 #${seq}：${ins.text}（${UNIT_LABEL[ins.unit]}）${tags.length > 0 ? `，${tags.join('、')}` : ''}${predText}`,
    '顺序发射：ROB 有空位才发射；发射时完成寄存器重命名与源操作数读取。进入 ROB 后即可乱序执行，但只有成为 ROB 头且已完成才能提交。',
    { seq, index: ins.index, dest: ins.dest, src1Tag: s1.tag, src2Tag: s2.tag, predictedTaken },
  )
  if (renamedDest !== null) {
    push(
      'rename', `#${seq}`,
      `重命名：$${renamedDest} 的生产者 ← #${seq}${oldDestTag !== null ? `（原 #${oldDestTag}）` : '（原先读 ARF）'}`,
      '写寄存器的指令在 ROB 中占位后即改写 specRAT：后续消费者记录该 ROB 标签而非等待旧值。RAW/WAW 假相关因此被消除，且错误路径的映射可在作废后按剩余 ROB 重建。',
      { seq, dest: renamedDest, oldTag: oldDestTag },
    )
  }

  // 下一条 PC（分支/跳转按预测方向；顺序指令为 index+1）
  if (ins.unit === 'branch') {
    s.pc = predictedTaken ? (ins.target ?? ins.index + 1) : ins.index + 1
  } else if (ins.unit === 'jump') {
    s.pc = ins.target ?? ins.index + 1
  } else {
    s.pc = ins.index + 1
  }
}

function markException(e: RobEntry, c: number, reason: string, push: PushFn): void {
  e.execStart = c
  e.execEnd = c
  e.completeCycle = c
  e.state = 'complete'
  e.remaining = 0
  e.exception = true
  e.exceptionReason = reason
  push(
    'exception-detected', `#${e.seq}`,
    `检测到异常（尚未生效）：${e.text} — ${reason}`,
    '异常在执行阶段检测后只记录在 ROB 条目上，绝不立即生效。精确异常要求等它成为 ROB 头、此前指令全部提交后才响应；更年轻的指令可以继续执行（但最终会被作废）。',
    { seq: e.seq, index: e.index, reason },
  )
}

function startEntry(s: RobState, e: RobEntry, c: number, push: PushFn): boolean {
  // 访存：先算地址并检查越界（异常只记录、不立即生效）
  if (e.unit === 'load' || e.unit === 'store') {
    const addr = operand1(s, e) + (e.imm ?? 0)
    if (!Number.isInteger(addr) || addr < 0 || addr >= MEM_WORDS) {
      markException(e, c, `访存地址 ${addr} 越界（有效范围 0..${MEM_WORDS - 1}）`, push)
      return false
    }
    e.addr = addr
  }
  if (e.op === 'div' && operand2(s, e) === 0) {
    markException(e, c, '除数为 0（div 的 $t 操作数为 0）', push)
    return false
  }
  if (e.unit === 'store') e.value = operand2(s, e)

  const lat = latencyOf(s.cfg, e.unit)
  e.state = 'exec'
  e.execStart = c
  e.remaining = lat
  const extra = e.unit === 'store'
    ? `；地址 ${e.addr}，存数值 ${fmtNum(operand2(s, e))}（提交时才写内存）`
    : e.unit === 'load'
      ? `；地址 ${e.addr}`
      : ''
  push(
    'exec-start', `#${e.seq}`,
    `开始执行 #${e.seq}：${e.text}（${UNIT_LABEL[e.unit]}，延迟 ${lat} 周期）${extra}`,
    '操作数就绪（源标签对应的 ROB 条目均已完成）且按序访存条件满足后启动。不同单元延迟不同，因此后发射的短延迟指令可以先完成——但完成不等于提交。',
    { seq: e.seq, latency: lat, addr: e.addr },
  )
  return true
}

function completeEntry(s: RobState, e: RobEntry, c: number, push: PushFn): void {
  e.remaining = 0
  e.execEnd = c
  e.completeCycle = c
  e.state = 'complete'
  switch (e.op) {
    case 'add': e.value = operand1(s, e) + operand2(s, e); break
    case 'sub': e.value = operand1(s, e) - operand2(s, e); break
    case 'and': e.value = operand1(s, e) & operand2(s, e); break
    case 'or': e.value = operand1(s, e) | operand2(s, e); break
    case 'slt': e.value = operand1(s, e) < operand2(s, e) ? 1 : 0; break
    case 'addi': e.value = operand1(s, e) + (e.imm ?? 0); break
    case 'slti': e.value = operand1(s, e) < (e.imm ?? 0) ? 1 : 0; break
    case 'andi': e.value = operand1(s, e) & (e.imm ?? 0); break
    case 'ori': e.value = operand1(s, e) | (e.imm ?? 0); break
    case 'mul': e.value = operand1(s, e) * operand2(s, e); break
    case 'div': e.value = Math.trunc(operand1(s, e) / operand2(s, e)); break
    case 'lw': e.value = e.addr === null ? 0 : s.mem[e.addr]; break
    case 'sw': e.value = operand2(s, e); break
    case 'beq': case 'bne': case 'j': e.value = null; break
  }
  push(
    'complete', `#${e.seq}`,
    `执行完成 #${e.seq}：${e.text}${e.value !== null ? `，结果 ${fmtNum(e.value)}` : ''}（写入 ROB 条目，标记 complete）`,
    '完成只表示结果已写入 ROB 条目并置 complete，不写架构状态。能否提交取决于它是否到达 ROB 头以及提交宽度；更老的指令未完成时只能在 ROB 中等待。',
    { seq: e.seq, value: e.value },
  )
}

function resolveBranch(s: RobState, e: RobEntry, c: number, push: PushFn): void {
  e.resolvedCycle = c
  if (e.unit === 'jump') {
    e.actualTaken = true
    push(
      'branch-resolved', `#${e.seq}`,
      `跳转解析 #${e.seq}：${e.text} → 目标指令 ${e.target}`,
      'j 视为预测 taken 且必然正确，不产生误预测；取指在发射时已重定向到目标。',
      { seq: e.seq, taken: true },
    )
    return
  }

  const v1 = operand1(s, e)
  const v2 = operand2(s, e)
  const taken = e.op === 'beq' ? v1 === v2 : v1 !== v2
  const predicted = e.predictedTaken ?? false
  e.actualTaken = taken

  // 动态预测器：解析时更新（按静态分支索引）
  if (s.cfg.predictMode === 'one-bit') {
    const before = s.predictorState[e.index]
    const after = taken ? 1 : 0
    e.predictorBefore = before
    e.predictorAfter = after
    s.predictorState[e.index] = after
  } else if (s.cfg.predictMode === 'two-bit') {
    const before = s.predictorState[e.index]
    const after = Math.max(0, Math.min(3, before + (taken ? 1 : -1)))
    e.predictorBefore = before
    e.predictorAfter = after
    s.predictorState[e.index] = after
  }
  s.branchVisits[e.index]++

  if (predicted === taken) {
    push(
      'branch-resolved', `#${e.seq}`,
      `分支解析 #${e.seq}：${e.text}，实际 ${taken ? '跳转 T' : '不跳转 N'}（预测 ${predicted ? 'T' : 'N'}）——预测正确`,
      '分支在 EX 阶段解析。预测正确时取指路径已经是正确路径，无需作废；动态计数器仍按真实方向更新。',
      { seq: e.seq, taken, predicted },
    )
    return
  }

  // 误预测：分支保留，其后年轻条目全部作废，取指重定向
  s.mispredictCount++
  s.branchMispredicts[e.index]++
  const squash = squashYounger(s, e, c, 'mispredict')
  s.pc = taken ? (e.target ?? e.index + 1) : e.index + 1
  push(
    'mispredict', `#${e.seq}`,
    `误预测 #${e.seq}：${e.text}，实际 ${taken ? '跳转 T' : '不跳转 N'}，预测 ${predicted ? 'T' : 'N'}；作废其后 ${squash.count} 条指令（其中 ${squash.completed} 条已完成执行），取指重定向到指令 ${s.pc}`,
    `分支在 EX 阶段才解析出真实方向，取指早已沿预测路径进行。ROB 中比它年轻的 ${squash.count} 条投机指令全部标记作废并移出 ROB——即使其中 ${squash.completed} 条已经执行完成、结果已在 ROB 中，它们也永远不会提交，更不会写架构寄存器/内存。这是"乱序执行 ≠ 乱序提交"的直接证据。`,
    { seq: e.seq, taken, predicted, squashed: squash.count, squashedCompleted: squash.completed, victimSeqs: squash.seqs, redirectPc: s.pc },
  )
  if (squash.count > 0) {
    const list = squash.seqs.slice(0, 5).map((tag) => {
      const v = s.entries[tag]
      return `#${tag} ${v.text}${v.completeCycle !== null ? '（已完成）' : ''}`
    }).join('、')
    push(
      'squash', `#${e.seq}`,
      `作废 ${squash.count} 条更年轻指令：${list}${squash.seqs.length > 5 ? ` 等 ${squash.seqs.length} 条` : ''}`,
      '误预测恢复：ROB 中该分支之后的所有条目被标记作废并移出 ROB；已完成者的结果只保留在 entries 里作为教学证据，永不提交，也不写 ARF/内存。specRAT 已从 ARF + 剩余 ROB 条目按序重建，错误路径的重命名不会残留。',
      { branchSeq: e.seq, victimSeqs: squash.seqs, squashedCompleted: squash.completed },
    )
  }
}

/** 作废比 e 年轻的所有在飞条目；返回作废条数/其中已完成数 */
function squashYounger(s: RobState, e: RobEntry, c: number, reason: SquashReason): {
  count: number
  completed: number
  seqs: number[]
} {
  const pos = s.rob.indexOf(e.seq)
  if (pos < 0) return { count: 0, completed: 0, seqs: [] }
  const victims = s.rob.slice(pos + 1)
  let completed = 0
  let count = 0
  for (const tag of victims) {
    const v = s.entries[tag]
    if (v.squashCycle !== null) continue
    v.squashCycle = c
    v.squashReason = reason
    count++
    if (v.completeCycle !== null) completed++
  }
  s.rob = s.rob.slice(0, pos + 1)
  s.squashedCount += count
  s.squashedCompleted += completed
  rebuildSpecRat(s)
  return { count, completed, seqs: victims }
}

/** 精确异常响应：异常指令成为 ROB 头时调用（其前指令已全部提交） */
function respondException(s: RobState, e: RobEntry, c: number, push: PushFn): void {
  const younger = s.rob.slice(1) // e 是头
  let completed = 0
  let count = 0
  for (const tag of younger) {
    const v = s.entries[tag]
    if (v.squashCycle !== null) continue
    v.squashCycle = c
    v.squashReason = 'exception'
    count++
    if (v.completeCycle !== null) completed++
  }
  e.squashCycle = c
  e.squashReason = 'exception' // 异常指令本身不提交，但不计入 squashedCount（该计数只算年轻受害者）
  s.rob = []
  s.squashedCount += count
  s.squashedCompleted += completed
  rebuildSpecRat(s)
  s.halted = true
  s.doneAnnounced = true
  s.exceptionInfo = {
    seq: e.seq,
    index: e.index,
    text: e.text,
    reason: e.exceptionReason ?? '未知异常',
    detectedCycle: e.completeCycle ?? c,
    responseCycle: c,
    committedBefore: s.commitCount,
    squashedYounger: count,
    squashedYoungerCompleted: completed,
  }
  push(
    'exception', `#${e.seq}`,
    `精确异常响应 #${e.seq}：${e.text} — ${e.exceptionReason ?? '未知异常'}；此前已提交 ${s.commitCount} 条，异常指令不提交，其后 ${count} 条作废（其中 ${completed} 条已完成执行），模拟停机`,
    '异常指令虽然可能早就执行完成并停留在 ROB 中，但检测时只做标记；直到它成为 ROB 头（此前指令全部提交）才在提交阶段响应。因此架构状态精确等于"顺序执行到该指令之前"：之前指令的提交全部保留，异常指令及其后指令全部不生效（本模型不实现异常处理程序）。',
    {
      seq: e.seq, reason: e.exceptionReason, committedBefore: s.commitCount,
      squashedYounger: count, squashedYoungerCompleted: completed,
      youngerSeqs: younger,
    },
  )
  if (count > 0) {
    const list = younger.slice(0, 5).map((tag) => {
      const v = s.entries[tag]
      return `#${tag} ${v.text}${v.completeCycle !== null ? '（已完成）' : ''}`
    }).join('、')
    push(
      'squash', `#${e.seq}`,
      `精确异常作废 ${count} 条更年轻指令：${list}${younger.length > 5 ? ` 等 ${younger.length} 条` : ''}`,
      '异常指令成为 ROB 头后，其后的年轻投机指令全部无效化：即使它们已经执行完成、结果已在 ROB 中，也不得提交或写架构状态。异常指令本身同样不提交，因此架构状态精确停在异常点之前。',
      { exceptionSeq: e.seq, victimSeqs: younger, squashedCompleted: completed },
    )
  }
}
