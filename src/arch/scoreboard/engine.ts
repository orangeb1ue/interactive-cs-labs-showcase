import type { MetricGroup, ParamSpec, ParamValues, SimEvent, Simulator, StepOutcome } from '../../core/types'
import {
  CLASS_LABEL,
  CLASS_PREFIX,
  FP_REGS,
  INIT_F,
  INIT_MEM,
  INIT_R,
  MEM_WORDS,
  parseSProgram,
  type SInstr,
  type SOp,
  type UnitClass,
} from './isa'

export { ISA_HELP, parseSProgram, MAX_PROGRAM } from './isa'
export type { SInstr, SOp, UnitClass, SAsmError, SParseResult } from './isa'

/**
 * 记分牌动态调度教学模拟器（CDC 6600 / H&P 经典记分牌，）。
 *
 * ── 模型假设（与真实处理器的差异全部写入实验 assumptions）────────────────────
 * 1. 每步 = 1 个时钟周期，全机同步推进。拍内四段按固定顺序处理：
 *    ① 读操作数 Read Operands（可乱序，两源同拍原子读取）→ ② 执行 Execute
 *    （先处理"启动"，再记录本拍"完成"）→ ③ 写结果 Write Result（WAR 检查）→
 *    ④ 发射 Issue（按序）。
 * 2. 发射（按序、阻塞）：队首指令的对应部件类有空闲部件，且寄存器结果状态表中
 *    没有其他活跃部件将写同一目的寄存器（WAW 检查）。任一不满足，发射停在该指令
 *    处并阻塞其后所有指令。部件自发射起占用，至写结果释放；写结果当拍释放的部件
 *    只能从下一拍起供发射段复用（结构/WAW 均按拍初状态检查）。
 * 3. 读操作数（可乱序）：本指令捕获的两个源依赖均已解除（Qj/Qk 为空）
 *    才读；两源同拍原子读取并捕获寄存器堆当前值。RAW 相关使读段等待，而无关指令
 *    照常发射、执行、写回——乱序读是乱序完成的基础。发射 c ⇒ 最早 c+1 拍读。
 * 4. 执行：读毕下一拍起占用部件 latency 拍（读 c ⇒ 执行占 c+1..c+L，完成于 c+L 拍），
 *    完成后下一拍起可写 ⇒ 写最早 = 读 + L + 1（延迟 1 的指令亦不例外）。
 * 5. 写结果（可乱序）：WAR 检查——若存在程序序更早、尚未完成读操作数的指令其源
 *    寄存器包含本指令目的寄存器，则暂缓写结果。"尚未读"按本拍开始时判定：本拍
 *    刚完成读的指令当拍仍视为未读 ⇒ 写结果严格晚于读操作数至少一拍（读 c ⇒ 写 ≥ c+1）。
 *    写回当拍更新寄存器堆与寄存器结果状态表、唤醒等待该结果的部件（其 Qj/Qk 清空、
 *    Rj/Rk 置"就绪未读"，下一拍可读），部件同拍释放。
 * 6. 寄存器结果状态表只记录"将被写入某寄存器的最新部件"，仅在发射时被查询
 *    （RAW/WAW 检查）；更早指令读旧值、更晚指令经 Q 标签等新值，配合发射段 WAW
 *    检查可证无死锁、终态与顺序执行语义一致（测试交叉验证钉死）。
 * 7. 第二条 LD 在第5拍发射，MUL/SUB
 *    均在第9拍读数；执行完成与写回分拍，经典六指令在第62拍结束。
 * 8. 访存简化：load/store 延迟固定（memLat，无 cache；访存按程序序约束，较晚 load 等早先 store，store 等早先访存）；基址寄存器
 *    R 恒为 0，有效地址 = 偏移量（解析期静态校验 0..63）；load 在执行启动拍取内存值。
 * 9. 运行时错误（除零）置 runtimeError 并停机，不保证精确异常（前序已写回的结果保留）；
 *    周期超过 CYCLE_LIMIT 置错误停机（绝不静默）。
 *
 * ── 状态定义 ───────────────────────────────────────────────────────────────
 * regsF：浮点寄存器堆；resultStatus：寄存器结果状态表（每寄存器将被哪个部件写）；
 * units：部件状态表（Busy/Op/Fi/Fj/Fk/Qj/Qk/Rj/Rk + 阶段进度）；rows：指令状态表
 * （每条指令四阶段的完成周期）；cfg：initState 时的参数快照。
 *
 * ── 时间与计量单位 ─────────────────────────────────────────────────────────
 * 1 步 = 1 个时钟周期（cycle，从 1 开始计数）；latency 以周期计。
 *
 * ── 未实现行为（明确不支持，属其他知识点）──────────────────────────────────
 * 不建模：分支与推测执行、精确异常/ROB（）、寄存器重命名与 CDB（Tomasulo，
 * ）、多发射、中断、Cache/虚拟内存。程序为直线代码（≤32 条）。
 */

// ---------------- 常量 ----------------

/** 事件环形缓冲上限 */
const MAX_RECENT_EVENTS = 400
/** 周期保护上限：超限置错误停机（绝不静默循环） */
export const CYCLE_LIMIT = 1000
/** 部件数量范围（每类） */
const UNITS_MIN = 1
const UNITS_MAX = 4
/** 延迟范围（周期） */
const LAT_MIN = 1
const LAT_MAX = 40

/** 部件类遍历顺序（确定性：部件数组按此顺序构建，各段按数组顺序处理） */
export const UNIT_CLASS_ORDER: readonly UnitClass[] = ['add', 'mul', 'div', 'mem']

// ---------------- 参数 ----------------

export const DEFAULT_PROGRAM = `l.d   F6,34(R2)
l.d   F2,45(R3)
mul.d F0,F2,F4
sub.d F8,F6,F2
div.d F10,F0,F6
add.d F6,F8,F2`

function numParam(params: ParamValues, key: string, fallback: number): number {
  const v = params[key]
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? n : fallback
}

export const PARAM_SPECS: ParamSpec[] = [
  {
    key: 'programText', type: 'text', label: '汇编程序（MIPS 浮点教学子集）',
    multiline: true, default: DEFAULT_PROGRAM,
    placeholder: 'mul.d F0,F2,F4\nadd.d F6,F8,F2',
    help: 'add.d/sub.d/mul.d/div.d Fd,Fs,Ft；l.d/s.d F,off(R)。寄存器 F0..F11 与 R0..R9（基址恒 0）。直线程序，无分支/标签；# 注释；≤32 条。',
    group: '程序',
    validate: (v) => {
      const r = parseSProgram(v)
      if (!r.ok) return r.errors.map((e) => `第${e.line}行：${e.message}`).join('；')
      if (r.program.length === 0) return '程序为空：请至少写一条指令'
      return null
    },
  },
  { key: 'addUnits', type: 'number', label: '加法器数量（add.d/sub.d）', default: 1, min: UNITS_MIN, max: UNITS_MAX, integer: true, group: '部件（数量）', help: '记分牌发射时检查对应部件类是否空闲：部件越少，结构冲突越多' },
  { key: 'mulUnits', type: 'number', label: '乘法器数量（mul.d）', default: 1, min: UNITS_MIN, max: UNITS_MAX, integer: true, group: '部件（数量）' },
  { key: 'divUnits', type: 'number', label: '除法器数量（div.d）', default: 1, min: UNITS_MIN, max: UNITS_MAX, integer: true, group: '部件（数量）', help: '除法延迟最长，单个除法器被占用时后续 div.d 全部在发射口阻塞' },
  { key: 'memUnits', type: 'number', label: '访存部件数量（l.d/s.d）', default: 1, min: UNITS_MIN, max: UNITS_MAX, integer: true, group: '部件（数量）' },
  { key: 'addLat', type: 'number', label: 'add.d/sub.d 延迟', default: 2, min: LAT_MIN, max: LAT_MAX, integer: true, unit: '周期', group: '延迟（周期）' },
  { key: 'mulLat', type: 'number', label: 'mul.d 延迟', default: 10, min: LAT_MIN, max: LAT_MAX, integer: true, unit: '周期', group: '延迟（周期）' },
  { key: 'divLat', type: 'number', label: 'div.d 延迟', default: 40, min: LAT_MIN, max: LAT_MAX, integer: true, unit: '周期', group: '延迟（周期）' },
  { key: 'memLat', type: 'number', label: 'l.d/s.d 延迟', default: 1, min: LAT_MIN, max: LAT_MAX, integer: true, unit: '周期', group: '延迟（周期）', help: '访存简化为固定延迟：无 cache、无访存排队' },
]

export interface ScoreboardCfg {
  addUnits: number; mulUnits: number; divUnits: number; memUnits: number
  addLat: number; mulLat: number; divLat: number; memLat: number
}

function latencyOf(cfg: ScoreboardCfg, op: SOp): number {
  switch (op) {
    case 'add.d': case 'sub.d': return cfg.addLat
    case 'mul.d': return cfg.mulLat
    case 'div.d': return cfg.divLat
    case 'l.d': case 's.d': return cfg.memLat
  }
}

// ---------------- 状态 ----------------

export type UnitPhase = 'issued' | 'read' | 'exec' | 'completed'

/** 部件状态表条目（经典字段 Busy/Op/Fi/Fj/Fk/Qj/Qk/Rj/Rk，纯数据可序列化） */
export interface UnitState {
  /** 部件名，如 Add1 / Mult1 / Div1 / Mem1 */
  id: string
  cls: UnitClass
  busy: boolean
  /** 占用本部件的指令索引（0 基；空闲为 null） */
  seq: number | null
  op: SOp | null
  text: string
  /** 目的寄存器 Fi（s.d 为 null） */
  fi: number | null
  /** 源寄存器 Fj/Fk（l.d 无数据源为 null；s.d 的 Fj 为存数寄存器） */
  fj: number | null
  fk: number | null
  /** 将生产 Fj/Fk 的部件名（发射时捕获，生产者写回时清空） */
  qj: string | null
  qk: string | null
  /** true = 操作数已就绪且尚未读取（经典 Rj/Rk 旗标） */
  rj: boolean
  rk: boolean
  phase: UnitPhase
  /** 完成读操作数的周期（null = 尚未读） */
  readCycle: number | null
  execStart: number | null
  /** 最后一个执行拍 */
  execEnd: number | null
  /** 自该拍起可参与写结果（= 执行完成拍 + 1） */
  readySince: number | null
  /** 读操作数捕获的源值（展示用） */
  vj: number | null
  vk: number | null
  /** 运算结果（load 为取到的内存值；store 无） */
  result: number | null
  /** 访存地址（执行启动时使用） */
  addr: number | null
  base: number | null
  imm: number | null
  /** WAR 暂缓事件是否已播报（每次占用只播报一次） */
  warAnnounced: boolean
}

/** 指令状态表一行 = 一条程序指令的四阶段完成周期（null = 未到达） */
export interface InstrRow {
  index: number
  text: string
  op: SOp
  unitId: string | null
  issue: number | null
  read: number | null
  execStart: number | null
  execEnd: number | null
  /** 写结果周期（store 为写内存周期） */
  write: number | null
  /** Actual value written by this instruction, retained after unit reuse. */
  result?: number | null
  /** 写结果因 WAR 累计暂缓的拍数 */
  warDeferred: number
}

export interface ScoreboardState {
  cycle: number
  /** 下一条待发射指令索引 */
  pc: number
  program: SInstr[]
  programLength: number
  regsF: number[]
  /** 基址寄存器（恒 0，仅展示） */
  regsR: number[]
  /** 寄存器结果状态表：每个浮点寄存器将被哪个部件写（null = 无在途写者） */
  resultStatus: (string | null)[]
  mem: number[]
  units: UnitState[]
  /** 指令状态表：长度 = 程序长度，按下标对应指令 */
  rows: InstrRow[]
  cfg: ScoreboardCfg
  parseError: string | null
  runtimeError: string | null
  doneAnnounced: boolean
  recentEvents: SimEvent[]
  eventCount: number
  // 统计（从真实轨迹累计）
  issueStallStructural: number
  issueStallWaw: number
  /** 写结果因 WAR 暂缓的总拍数 */
  warDeferralCycles: number
  /** 部件发射后等待源操作数的总拍数（部件·拍） */
  rawWaitCycles: number
  /** 上一次发射阻塞播报键（避免同一条阻塞刷屏） */
  lastStallKey: string | null
}

// ---------------- 工具 ----------------

/** 数值格式化（事件文案用）：整数原样，小数保留 4 位有效并去尾零 */
function fmtNum(v: number): string {
  if (Number.isInteger(v)) return String(v)
  return String(Number(v.toFixed(4)))
}

/** 浮点运算语义（与顺序执行参考实现一致） */
function arith(op: SOp, a: number, b: number): number {
  switch (op) {
    case 'add.d': return a + b
    case 'sub.d': return a - b
    case 'mul.d': return a * b
    case 'div.d': return a / b
    default: return 0
  }
}

function makeUnits(cfg: ScoreboardCfg): UnitState[] {
  const counts: Record<UnitClass, number> = { add: cfg.addUnits, mul: cfg.mulUnits, div: cfg.divUnits, mem: cfg.memUnits }
  const units: UnitState[] = []
  for (const cls of UNIT_CLASS_ORDER) {
    for (let i = 0; i < counts[cls]; i++) {
      units.push({
        id: `${CLASS_PREFIX[cls]}${i + 1}`, cls, busy: false, seq: null, op: null, text: '',
        fi: null, fj: null, fk: null, qj: null, qk: null, rj: false, rk: false,
        phase: 'issued', readCycle: null, execStart: null, execEnd: null, readySince: null,
        vj: null, vk: null, result: null, addr: null, base: null, imm: null, warAnnounced: false,
      })
    }
  }
  return units
}

function makeErrorState(msg: string): ScoreboardState {
  const cfg: ScoreboardCfg = { addUnits: 1, mulUnits: 1, divUnits: 1, memUnits: 1, addLat: 2, mulLat: 10, divLat: 40, memLat: 1 }
  return {
    cycle: 0, pc: 0, program: [], programLength: 0,
    regsF: INIT_F.slice(), regsR: INIT_R.slice(),
    resultStatus: new Array(FP_REGS).fill(null), mem: INIT_MEM.slice(),
    units: makeUnits(cfg), rows: [], cfg,
    parseError: msg, runtimeError: null, doneAnnounced: false,
    recentEvents: [], eventCount: 0,
    issueStallStructural: 0, issueStallWaw: 0, warDeferralCycles: 0, rawWaitCycles: 0,
    lastStallKey: null,
  }
}

function readCfg(params: ParamValues): ScoreboardCfg | string {
  const cfg: ScoreboardCfg = {
    addUnits: numParam(params, 'addUnits', 1), mulUnits: numParam(params, 'mulUnits', 1),
    divUnits: numParam(params, 'divUnits', 1), memUnits: numParam(params, 'memUnits', 1),
    addLat: numParam(params, 'addLat', 2), mulLat: numParam(params, 'mulLat', 10),
    divLat: numParam(params, 'divLat', 40), memLat: numParam(params, 'memLat', 1),
  }
  const counts: [string, number][] = [
    ['加法器数量', cfg.addUnits], ['乘法器数量', cfg.mulUnits], ['除法器数量', cfg.divUnits], ['访存部件数量', cfg.memUnits],
  ]
  for (const [name, v] of counts) {
    if (!Number.isInteger(v) || v < UNITS_MIN || v > UNITS_MAX) {
      return `参数错误：${name}必须为 ${UNITS_MIN}..${UNITS_MAX} 的整数，当前为 ${v}（部件数为 0 无法工作，请至少配置 1 个）`
    }
  }
  const lats: [string, number][] = [
    ['add.d/sub.d 延迟', cfg.addLat], ['mul.d 延迟', cfg.mulLat], ['div.d 延迟', cfg.divLat], ['l.d/s.d 延迟', cfg.memLat],
  ]
  for (const [name, v] of lats) {
    if (!Number.isInteger(v) || v < LAT_MIN || v > LAT_MAX) {
      return `参数错误：${name}必须为 ${LAT_MIN}..${LAT_MAX} 的整数，当前为 ${v}`
    }
  }
  return cfg
}

function isDoneInternal(s: ScoreboardState): boolean {
  if (s.parseError || s.runtimeError) return true
  if (s.pc < s.programLength) return false
  return s.rows.every((r) => r.write !== null)
}

/** 乱序完成对数：程序序 i<j 但写回周期 j<i 的指令对（从真实指令状态表聚合） */
export function oooWritePairs(rows: readonly InstrRow[]): number {
  let n = 0
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const wi = rows[i].write
      const wj = rows[j].write
      if (wi !== null && wj !== null && wj < wi) n++
    }
  }
  return n
}

// ---------------- 甘特时间线标记（视图与测试共用的纯推导） ----------------

export type MarkKind = 'issue' | 'wait' | 'read' | 'exec' | 'defer' | 'write'

/**
 * 某行（指令）在第 c 周期的甘特标记；历史快照只渲染到该快照已知的进度。
 * 语义（与指令状态表严格一致）：
 * - 等 wait   = 已发射、尚未读到操作数（RAW 等待拍：issue < c < read，或发射后至快照末仍未读）
 * - 读 read   = 读操作数拍（1 格）
 * - 执 exec   = 执行窗口 [execStart, execEnd]
 * - 缓 defer  = 执行完成后、写回前（无 WAR 时写回=执行完成次拍、无空隙，故此格仅 WAR 暂缓拍出现）
 * - 写 write  = 写回拍（1 格）；写回之后不再渲染任何标记
 */
export function markAt(row: InstrRow, c: number): MarkKind | null {
  if (row.issue === null || c < row.issue) return null
  if (c === row.issue) return 'issue'
  if (row.write !== null && c > row.write) return null // 写回之后：无标记
  if (row.write === c) return 'write'
  if (row.read === null || c < row.read) return 'wait' // 已发射未读到 = RAW 等待中
  if (c === row.read) return 'read'
  if (row.execStart !== null && c >= row.execStart && (row.execEnd === null || c <= row.execEnd)) return 'exec'
  if (row.execEnd !== null && c > row.execEnd) return 'defer' // 执行完成、写回被 WAR 暂缓
  return null
}

function pushRecent(s: ScoreboardState, ev: SimEvent): void {
  s.recentEvents.push(ev)
  if (s.recentEvents.length > MAX_RECENT_EVENTS) s.recentEvents.splice(0, s.recentEvents.length - MAX_RECENT_EVENTS)
  s.eventCount++
}

/** 重置部件为空闲（写结果释放时调用） */
function releaseUnit(u: UnitState): void {
  u.busy = false
  u.seq = null
  u.op = null
  u.text = ''
  u.fi = null
  u.fj = null
  u.fk = null
  u.qj = null
  u.qk = null
  u.rj = false
  u.rk = false
  u.phase = 'issued'
  u.readCycle = null
  u.execStart = null
  u.execEnd = null
  u.readySince = null
  u.vj = null
  u.vk = null
  u.result = null
  u.addr = null
  u.base = null
  u.imm = null
  u.warAnnounced = false
}

// ---------------- 引擎 ----------------

export const scoreboardSimulator: Simulator<ScoreboardState, ParamValues> = {
  initState(params) {
    const cfgOrErr = readCfg(params)
    if (typeof cfgOrErr === 'string') return makeErrorState(cfgOrErr)
    const cfg = cfgOrErr
    const parsed = parseSProgram(String(params.programText ?? ''))
    if (!parsed.ok) {
      return makeErrorState(parsed.errors.map((e) => `第${e.line}行：${e.message}`).join('；'))
    }
    if (parsed.program.length === 0) {
      return makeErrorState('程序为空：请至少写一条指令')
    }
    return {
      cycle: 0, pc: 0,
      program: parsed.program, programLength: parsed.program.length,
      regsF: INIT_F.slice(), regsR: INIT_R.slice(),
      resultStatus: new Array(FP_REGS).fill(null), mem: INIT_MEM.slice(),
      units: makeUnits(cfg),
      rows: parsed.program.map((ins) => ({
        index: ins.index, text: ins.text, op: ins.op, unitId: null,
        issue: null, read: null, execStart: null, execEnd: null, write: null, warDeferred: 0,
      })),
      cfg,
      parseError: null, runtimeError: null, doneAnnounced: false,
      recentEvents: [], eventCount: 0,
      issueStallStructural: 0, issueStallWaw: 0, warDeferralCycles: 0, rawWaitCycles: 0,
      lastStallKey: null,
    }
  },

  isDone(state) {
    return isDoneInternal(state)
  },

  describeStep(state) {
    if (state.parseError) return `程序未能运行：${state.parseError}`
    if (state.runtimeError) return `运行时错误：${state.runtimeError}`
    const exec: string[] = []
    const ready: string[] = []
    for (const u of state.units) {
      if (!u.busy) continue
      if (u.phase === 'exec') exec.push(u.id)
      else if (u.phase === 'completed') ready.push(u.id)
    }
    return `周期 ${state.cycle}：已发射 ${state.pc}/${state.programLength}｜执行中 ${exec.join('/') || '无'}｜完成待写 ${ready.join('/') || '无'}`
  },

  step(state, _params): StepOutcome<ScoreboardState> {
    const s = structuredClone(state)
    if (s.parseError || s.runtimeError || isDoneInternal(s)) return { state: s, events: [] }

    if (s.cycle >= CYCLE_LIMIT) {
      s.runtimeError = `超过周期上限 ${CYCLE_LIMIT}：模拟仍未完成（程序过长或部件过少/延迟过大），已强制停机以防无限循环`
      const ev: SimEvent = {
        t: s.cycle, kind: 'error', message: `运行时错误：${s.runtimeError}`,
        explanation: '周期保护：教学模拟器设置硬性周期上限，超限明确报错而非无限运行。',
      }
      pushRecent(s, ev)
      return { state: s, events: [ev] }
    }

    const c = s.cycle + 1
    // 发射与 WAR 检查只看拍初状态，不能复用本拍刚释放的部件或目的寄存器。
    const unitsAtStart = s.units.map((u) => ({ ...u }))
    const resultAtStart = s.resultStatus.slice()
    const events: SimEvent[] = []
    const push = (kind: string, actor: string, message: string, explanation?: string, data?: Record<string, unknown>): void => {
      const ev: SimEvent = { t: c, kind, actor, message, explanation, data }
      events.push(ev)
      pushRecent(s, ev)
    }
    const fail = (message: string, explanation: string): StepOutcome<ScoreboardState> => {
      s.runtimeError = message
      push('error', 'Scoreboard', `运行时错误：${message}`, explanation)
      s.cycle = c
      return { state: s, events }
    }

    // ========== ① 读操作数 Read Operands（可乱序；两源同拍原子读取） ==========
    // 条件：本指令捕获的 Qj/Qk 均为空；后发写者不阻止更早读者取旧值。
    let waiting = 0
    for (const u of s.units) {
      if (!u.busy || u.phase !== 'issued') continue
      if (u.qj !== null || u.qk !== null) {
        waiting++
        continue
      }
      u.readCycle = c
      if (u.fj !== null) {
        u.vj = s.regsF[u.fj]
        u.rj = false
      }
      if (u.fk !== null) {
        u.vk = s.regsF[u.fk]
        u.rk = false
      }
      if (u.base !== null && u.imm !== null) {
        const addr = s.regsR[u.base] + u.imm
        if (!Number.isInteger(addr) || addr < 0 || addr >= MEM_WORDS) {
          return fail(`${u.text} 的访存地址 ${addr} 越界（有效范围 0..${MEM_WORDS - 1}）`,
            '本模型不实现异常处理，模拟立即停机（真实硬件将触发地址错误异常）。')
        }
        u.addr = addr
      }
      u.phase = 'read'
      s.rows[u.seq!].read = c
      const srcText = u.op === 'l.d'
        ? `基址 R${u.base} 就绪，生成地址 ${u.addr}`
        : u.op === 's.d'
          ? `存数 F${u.fj}=${fmtNum(u.vj ?? 0)}、地址 ${u.addr}`
          : `两源同拍读取：F${u.fj}=${fmtNum(u.vj ?? 0)}、F${u.fk}=${fmtNum(u.vk ?? 0)}`
      push('read', u.id, `读操作数：${u.text}（${srcText}）`,
        '读操作数条件：本指令两个源的依赖标签 Qj/Qk 均已清空，对应操作数就绪且尚未读取。后发指令占用同名寄存器不阻止本指令读取旧值；两源同拍原子读取，读取后 Rj/Rk 置否。',
        { seq: u.seq, vj: u.vj, vk: u.vk })
    }
    s.rawWaitCycles += waiting

    // ========== ② 执行 Execute：先启动，再记录本拍完成（含延迟 1） ==========
    // 启动：读毕的下一拍开始执行（readCycle < c），执行占 latency 拍。
    for (const u of s.units) {
      if (!u.busy || u.phase !== 'read') continue
      if (u.readCycle! >= c) continue
      // 多访存部件也必须保持内存语义：load 等较早 store 写完；store 等较早
      // load 已读取、较早 store 已写入。拍初判定，避免部件遍历顺序影响结果。
      if (u.op === 'l.d' || u.op === 's.d') {
        const blocked = state.rows.some(r => r.index < u.seq! && (
          (r.op === 's.d' && r.write === null) ||
          (u.op === 's.d' && r.op === 'l.d' && r.execStart === null)
        ))
        if (blocked) continue
      }
      if (u.op === 'div.d' && (u.vk ?? 0) === 0) {
        return fail(`${u.text} 除零错误（除数 F${u.fk} = 0）`,
          '本模型不实现异常处理，模拟立即停机；记分牌不保证精确异常（真实硬件将触发浮点异常）。')
      }
      const lat = latencyOf(s.cfg, u.op!)
      u.phase = 'exec'
      u.execStart = c
      u.execEnd = c + lat - 1
      // 结果在执行启动拍算得（load 访问内存；store 无结果值）
      if (u.op === 'l.d') u.result = s.mem[u.addr!]
      else if (u.op !== 's.d') u.result = arith(u.op!, u.vj ?? 0, u.vk ?? 0)
      s.rows[u.seq!].execStart = c
      push('exec-start', u.id, `开始执行：${u.text}（${CLASS_LABEL[u.cls]}，延迟 ${lat} 拍）`,
        '操作数读毕后占用部件执行 latency 拍；不同部件上的指令并行执行，长延迟部件（乘/除）与其他部件互不等待。')
    }

    for (const u of s.units) {
      if (!u.busy || u.phase !== 'exec' || c < u.execEnd!) continue
      u.phase = 'completed'
      u.readySince = c + 1
      s.rows[u.seq!].execEnd = c
      push('exec-done', u.id, `执行完成：${u.text}（结果 ${u.op === 's.d' ? '待写内存' : fmtNum(u.result ?? 0)} 待写回）`,
        '本拍执行占满延迟，进入完成待写状态；最早下一拍通过 WAR 检查后写结果。',
        { seq: u.seq })
    }

    // ========== ③ 写结果 Write Result（WAR 检查） ==========
    for (const u of s.units) {
      if (!u.busy || u.phase !== 'completed') continue
      if (u.readySince! > c) continue
      // WAR 检查：存在程序序更早、尚未完成读操作数的指令其源寄存器包含本指令目的寄存器。
      // 使用拍初快照：本拍刚完成的读操作数仍会阻止写回，下一拍才解除 WAR。
      let blocker: UnitState | undefined
      if (u.fi !== null) {
        blocker = unitsAtStart.find((b) =>
          b.busy && b.seq !== null && b.seq < u.seq!
          && b.readCycle === null
          && ((b.fj === u.fi && b.qj === null) || (b.fk === u.fi && b.qk === null)))
      }
      if (blocker !== undefined) {
        s.warDeferralCycles++
        s.rows[u.seq!].warDeferred++
        if (!u.warAnnounced) {
          u.warAnnounced = true
          push('war-wait', u.id,
            `写结果暂缓：${u.text} 的目的寄存器 F${u.fi} 被更早的 ${blocker.text}（${blocker.id}）引用且尚未读操作数（WAR）`,
            'WAR 反相关：此刻写入会让更早的指令读到错误的新值。记分牌没有寄存器重命名，只能暂缓写结果，直到该指令完成读操作数（本拍刚读完的按约定也要再等一拍）——与 Tomasulo 靠重命名自动消除 WAR 形成核心对比。',
            { seq: u.seq, blocker: blocker.seq })
        }
        continue
      }
      if (u.op === 's.d') {
        s.mem[u.addr!] = u.vj ?? 0
        push('write', u.id, `写内存：${u.text} ⇒ mem[${u.addr}] = ${fmtNum(u.vj ?? 0)}`,
          'Store 不产生寄存器结果：地址与存数值就绪、执行完成后即写内存并释放部件（不参与 WAR 检查——它不写任何寄存器）。',
          { seq: u.seq, addr: u.addr, value: u.vj })
      } else {
        const value = u.result ?? 0
        s.regsF[u.fi!] = value
        if (s.resultStatus[u.fi!] === u.id) s.resultStatus[u.fi!] = null
        for (const b of s.units) {
          if (!b.busy) continue
          if (b.qj === u.id) {
            b.qj = null
            b.rj = true
          }
          if (b.qk === u.id) {
            b.qk = null
            b.rk = true
          }
        }
        const deferred = s.rows[u.seq!].warDeferred
        const warNote = deferred > 0 ? `（因 WAR 已暂缓 ${deferred} 拍）` : ''
        push('write', u.id, `写结果：${u.text} ⇒ F${u.fi} = ${fmtNum(value)}${warNote}`,
          warNote
            ? 'WAR 暂缓结束：引用该寄存器的更早指令已完成读操作数（取走旧值），本拍写入新值并释放部件。'
            : '写结果条件：没有更早的指令还在等待读本指令的目的寄存器（WAR 检查通过）。本拍写回并释放部件，消费者下一拍可读，部件及目的寄存器下一拍才可供发射复用。',
          { seq: u.seq, dest: u.fi, value })
      }
      s.rows[u.seq!].write = c
      s.rows[u.seq!].result = u.op === 's.d' ? u.vj : u.result
      releaseUnit(u)
    }

    // ========== ④ 发射 Issue（按序；结构冲突 + WAW 检查） ==========
    if (s.pc < s.programLength) {
      const ins = s.program[s.pc]
      const idx = unitsAtStart.findIndex((u) => !u.busy && u.cls === ins.cls)
      if (idx < 0) {
        s.issueStallStructural++
        const key = `${s.pc}:struct`
        if (s.lastStallKey !== key) {
          s.lastStallKey = key
          push('issue-stall', 'Issue',
            `发射阻塞：${ins.text} 的${CLASS_LABEL[ins.cls]}全部忙（结构冲突），其后所有指令暂停发射`,
            '记分牌按序发射：部件自发射占用至写结果释放。队首指令对应部件类无空闲部件时，发射停在该指令处并阻塞后续所有发射——长延迟部件（如除法器）被占用是发射阻塞的主要来源。')
        }
      } else if (ins.fi !== null && resultAtStart[ins.fi] !== null) {
        s.issueStallWaw++
        const key = `${s.pc}:waw`
        if (s.lastStallKey !== key) {
          s.lastStallKey = key
          push('issue-stall', 'Issue',
            `发射阻塞：${ins.text} 的目的寄存器 F${ins.fi} 在拍初仍由 ${resultAtStart[ins.fi]} 占用（WAW 输出相关）`,
            '记分牌没有寄存器重命名：两条指令写同一寄存器时，后一条必须等前一条写完才能发射，否则最终寄存器值可能错序。WAW 与结构冲突一样阻塞发射口（Tomasulo 用标签重命名消除 WAW，无需阻塞）。')
        }
      } else {
        const u = s.units[idx]
        u.busy = true
        u.seq = ins.index
        u.op = ins.op
        u.text = ins.text
        u.fi = ins.fi
        u.fj = ins.fj
        u.fk = ins.fk
        u.qj = ins.fj !== null ? s.resultStatus[ins.fj] : null
        u.qk = ins.fk !== null ? s.resultStatus[ins.fk] : null
        u.rj = u.qj === null
        u.rk = u.qk === null
        u.base = ins.base
        u.imm = ins.imm
        u.phase = 'issued'
        u.readCycle = null
        u.execStart = null
        u.execEnd = null
        u.readySince = null
        u.vj = null
        u.vk = null
        u.result = null
        u.addr = null
        u.warAnnounced = false
        if (ins.fi !== null) s.resultStatus[ins.fi] = u.id
        s.rows[ins.index].unitId = u.id
        s.rows[ins.index].issue = c
        s.pc++
        s.lastStallKey = null
        push('issue', u.id, `发射：${ins.text} → ${u.id}`,
          '发射条件：对应部件类有空闲部件，且没有其他活跃部件将写同一目的寄存器（WAW 检查通过）。发射时按寄存器结果状态表记录源寄存器的生产者（Qj/Qk），部件自此占用直至写结果。',
          { seq: ins.index })
      }
    }

    // ========== 周期结束 ==========
    s.cycle = c
    if (isDoneInternal(s) && !s.doneAnnounced) {
      s.doneAnnounced = true
      push('done', 'Scoreboard',
        `程序完成：共 ${s.cycle} 周期，发射 ${s.pc} 条，乱序完成 ${oooWritePairs(s.rows)} 对，WAR 暂缓 ${s.warDeferralCycles} 拍`,
        '所有指令均已写回（store 为写内存），部件全部释放，记分牌到达终态。终态寄存器/内存与顺序执行语义一致：暂缓读写只改时序、不改语义。')
    }
    return { state: s, events }
  },

  metrics(state): MetricGroup[] {
    if (state.parseError) {
      return [{ title: '输入错误', metrics: [{ key: 'parseError', label: '错误', value: state.parseError }] }]
    }
    const total = state.pc
    const completed = state.rows.filter((r) => r.write !== null).length
    const stat: MetricGroup = {
      title: '记分牌统计（真实轨迹）',
      metrics: [
        { key: 'cycle', label: '周期数 Cycles', value: state.cycle, unit: '周期' },
        { key: 'issued', label: '已发射 Issued', value: total, help: '顺序发射：每周期至多 1 条' },
        { key: 'written', label: '已写回 Written', value: completed, help: '写结果（store 为写内存）的指令数' },
        { key: 'cpi', label: 'CPI（周期/指令）', value: total > 0 ? Number((state.cycle / total).toFixed(3)) : '—', help: 'CPI = 总周期 / 已发射指令数' },
        { key: 'ooo', label: '乱序完成对数', value: oooWritePairs(state.rows), help: '程序序在后的指令先写结果的有序对数——乱序完成的直接证据' },
        { key: 'stallStruct', label: '发射阻塞（结构冲突）', value: state.issueStallStructural, unit: '拍', help: '对应部件类全部忙而暂停发射的周期数' },
        { key: 'stallWaw', label: '发射阻塞（WAW）', value: state.issueStallWaw, unit: '拍', help: '目的寄存器将被其他活跃部件写入而暂停发射的周期数（无重命名，靠发射阻塞）' },
        { key: 'war', label: '写结果暂缓（WAR）', value: state.warDeferralCycles, unit: '拍', help: '因更早指令尚未读操作数而暂缓写结果的周期数（无重命名，靠暂缓写）' },
        { key: 'raw', label: '读操作数等待（RAW）', value: state.rawWaitCycles, unit: '部件·拍', help: '部件发射后等待源操作数就绪的周期数（按部件累计）' },
      ],
    }
    const machine: MetricGroup = {
      title: '当前机器状态',
      metrics: [
        { key: 'pc', label: '发射指针 pc', value: `${state.pc}/${state.programLength}` },
        ...UNIT_CLASS_ORDER.map((cls) => {
          const all = state.units.filter((u) => u.cls === cls)
          const busy = all.filter((u) => u.busy).length
          return { key: `occ-${cls}`, label: `${CLASS_LABEL[cls]}占用`, value: `${busy}/${all.length}` }
        }),
      ],
    }
    return [stat, machine]
  },
}
