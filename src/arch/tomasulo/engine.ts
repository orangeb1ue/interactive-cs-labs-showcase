import { LECTURE_PARAMS, readLectureCfg, initializeValues, stepLecture, usesStages, rowFinished, type LectureCfg, type CycleActivity } from './lecture'
import type { MetricGroup, ParamSpec, ParamValues, SimEvent, Simulator, StepOutcome } from '../../core/types'
import {
  FU_PREFIX,
  FP_REGS,
  INT_REGS,
  INIT_MEM,
  INIT_F,
  INIT_I,
  MEM_WORDS,
  parseTProgram,
  type FuClass,
  type TInstr,
  type TOp,
} from './isa'

export { ISA_HELP, parseTProgram, MAX_PROGRAM, MEM_WORDS } from './isa'
export type { TInstr, TOp, FuClass, TParseResult, TAsmError } from './isa'

/** Tomasulo execution, reservation stations and result arbitration. */

// ---------------- 常量 ----------------

/** 事件环形缓冲上限 */
const MAX_RECENT_EVENTS = 400
/** 周期保护上限：超限置错误停机（绝不静默循环） */
export const CYCLE_LIMIT = 2000
/** 保留站数量范围 */
const RS_MIN = 1
const RS_MAX = 8
/** 延迟范围（周期） */
const LAT_MIN = 1
const LAT_MAX = 40
const CDB_MIN = 1
const CDB_MAX = 4

/** 保留站槽位遍历顺序（确定性：完成/启动/捕获都按此顺序处理） */
export const FU_ORDER: readonly FuClass[] = ['add', 'mul', 'int', 'load', 'store']

// ---------------- 参数 ----------------

export const DEFAULT_PROGRAM = `l.d F6,34(R2)
l.d F2,45(R3)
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
  ...LECTURE_PARAMS,
  {
    key: 'programText', type: 'text', label: '汇编程序（MIPS 浮点教学子集）',
    multiline: true, default: DEFAULT_PROGRAM,
    placeholder: 'mul.d F1,F2,F3\nadd.d F1,F4,F5',
    help: 'add.d/sub.d/mul.d/div.d Fd,Fs,Ft；l.d/s.d F,off($s)；addi $t,$s,imm。寄存器 F0..F31 与 $0..$9（$0 恒零）。支持 SUBI、BNEZ、LOOP: 标签与 LD/SD/ADDD 别名；#数字为立即数，其余 # 为注释；≤32 条静态指令。',
    group: '程序',
    validate: (v) => {
      const r = parseTProgram(v)
      if (!r.ok) return r.errors.map((e) => `第${e.line}行：${e.message}`).join('；')
      if (r.program.length === 0) return '程序为空：请至少写一条指令'
      return null
    },
  },
  ...(['add', 'mul', 'int'] as const).map((cls): ParamSpec => ({ key: `${cls}Units`, type: 'number', label: `${cls} 执行部件数（非流水）`, default: 1, min: 1, max: 8, integer: true, group: '部件与保留站' })),
  { key: 'addRs', type: 'number', label: '加法保留站数（Add：add.d/sub.d）', default: 3, min: RS_MIN, max: RS_MAX, integer: true, group: '部件与保留站', help: '保留站容纳等待/执行/待广播的指令；执行并行度另由执行部件数决定' },
  { key: 'mulRs', type: 'number', label: '乘法保留站数（Mult：mul.d/div.d）', default: 2, min: RS_MIN, max: RS_MAX, integer: true, group: '部件与保留站' },
  { key: 'intRs', type: 'number', label: '整数保留站数（Int：ADDI/SUBI/BNEZ）', default: 2, min: RS_MIN, max: RS_MAX, integer: true, group: '部件与保留站' },
  { key: 'ldBuf', type: 'number', label: 'Load 缓冲数（l.d）', default: 2, min: RS_MIN, max: RS_MAX, integer: true, group: '部件与保留站' },
  { key: 'stBuf', type: 'number', label: 'Store 缓冲数（s.d）', default: 2, min: RS_MIN, max: RS_MAX, integer: true, group: '部件与保留站' },
  { key: 'addLat', type: 'number', label: 'add.d/sub.d 延迟', default: 2, min: LAT_MIN, max: LAT_MAX, integer: true, unit: '周期', group: '延迟（周期）' },
  { key: 'mulLat', type: 'number', label: 'mul.d 延迟', default: 10, min: LAT_MIN, max: LAT_MAX, integer: true, unit: '周期', group: '延迟（周期）' },
  { key: 'divLat', type: 'number', label: 'div.d 延迟', default: 40, min: LAT_MIN, max: LAT_MAX, integer: true, unit: '周期', group: '延迟（周期）' },
  { key: 'intLat', type: 'number', label: '整数/分支执行延迟', default: 1, min: LAT_MIN, max: LAT_MAX, integer: true, unit: '周期', group: '延迟（周期）' },
  { key: 'ldLat', type: 'number', label: 'l.d 合并延迟（仅原有直线模式）', default: 2, min: LAT_MIN, max: LAT_MAX, integer: true, unit: '周期', group: '延迟（周期）' },
  { key: 'stLat', type: 'number', label: 's.d 合并延迟（仅原有直线模式）', default: 1, min: LAT_MIN, max: LAT_MAX, integer: true, unit: '周期', group: '延迟（周期）' },
  { key: 'cdbWidth', type: 'number', label: 'CDB 宽度（每周期广播条数）', default: 1, min: CDB_MIN, max: CDB_MAX, integer: true, group: 'CDB', help: '多条结果同时完成时按（完成拍、发射序）串行广播；冲突只推迟写结果，不直接阻塞发射' },
]

export interface TomasuloCfg extends LectureCfg {
  addRs: number; mulRs: number; intRs: number; ldBuf: number; stBuf: number
  addLat: number; mulLat: number; divLat: number; intLat: number; ldLat: number; stLat: number
  cdbWidth: number
  addUnits: number; mulUnits: number; intUnits: number
}

function latencyOf(cfg: TomasuloCfg, op: TOp): number {
  switch (op) {
    case 'add.d': case 'sub.d': return cfg.addLat
    case 'mul.d': return cfg.mulLat
    case 'div.d': return cfg.divLat
    case 'addi': case 'subi': case 'bnez': return cfg.intLat
    case 'l.d': return cfg.ldLat
    case 's.d': return cfg.stLat
  }
}

// ---------------- 状态 ----------------

export type EntryPhase = 'wait' | 'exec' | 'ready'

/** 保留站条目（经典字段名 Qj/Vj/Qk/Vk，纯数据可序列化） */
export interface RsEntry {
  stage?: 'address' | 'memory' | 'arithmetic'
  unit?: string
  /** 保留站标签，如 Mult1 */
  tag: string
  cls: FuClass
  /** 发射序（0 基，等于时空图行号） */
  seq: number
  /** 静态指令索引 */
  index: number
  text: string
  op: TOp
  /** 第一源：标签（未就绪）/ 值（就绪）；l.d·s.d 为基址寄存器，s.d 另有 qk/vk=存数值 */
  qj: string | null
  sj: string | null
  sk: string | null
  symbolicResult: string | null
  vj: number | null
  /** 第二源：mul/add/div 的 Ft / s.d 的存数浮点寄存器 */
  qk: string | null
  vk: number | null
  imm: number | null
  /** 写回目的寄存器（浮点 Fd / 整数 $t / s.d 为 null） */
  dest: number | null
  destIsInt: boolean
  phase: EntryPhase
  /** 执行中剩余周期 */
  remaining: number
  /** 完成待写的起始周期（= 执行完成拍 +1；从该拍起参与 CDB 仲裁） */
  readySince: number | null
  /** 执行开始周期 */
  execStart: number | null
  /** 访存地址（执行开始时计算并越界检查） */
  addr: number | null
  /** 执行完成算得的结果（store 无） */
  result: number | null
}

/** 时空图一行 = 一条已发射指令 */
export interface SpaceTimeRow {
  iteration?: number
  memStart?: number
  memEnd?: number
  address?: number
  branchResolved?: number
  branchTaken?: boolean
  predictedPc?: number
  squashedAt?: number
  result?: number | null
  symbolicResult?: string | null
  dependencies?: number[]
  reason?: string
  seq: number
  index: number
  text: string
  /** 保留站标签 */
  tag: string
  cls: FuClass
  op: TOp
  /** 发射周期 */
  issue: number
  execStart: number | null
  /** 执行完成周期（最后一个执行拍） */
  execEnd: number | null
  /** CDB 广播周期（store 为 null） */
  write: number | null
  /** store 写内存周期 */
  memWrite: number | null
  /** 发射时等待的标签（Qj/Qk 原始值） */
  waitedTags: string[]
  /** 经 CDB 捕获操作数的周期（与 waitedTags 部分对应） */
  capturedAt: number[]
}

export interface TomasuloState {
  iteration?: number
  activity?: CycleActivity[]
  cycle: number
  pc: number
  program: TInstr[]
  programLength: number
  symbolsF: string[]
  symbolsI: string[]
  memorySymbols: (string | null)[]
  regsF: number[]
  regsI: number[]
  regStatusF: (string | null)[]
  regStatusI: (string | null)[]
  /** 数据内存（按字寻址，MEM_WORDS 字，初值 mem[a]=a+1） */
  mem: number[]
  stations: Record<FuClass, (RsEntry | null)[]>
  cfg: TomasuloCfg
  parseError: string | null
  runtimeError: string | null
  doneAnnounced: boolean
  rows: SpaceTimeRow[]
  // 统计（从真实轨迹累计）
  issuedCount: number
  writtenCount: number
  storeDoneCount: number
  cdbConflictCycles: number
  issueBlockRs: number
  issueBlockCdb: number
  captureCount: number
  /** 当前在发射口停顿的指令索引（事件只在停顿起始播报一次） */
  stallHead: number | null
  /** 顺序执行基线（模型推算，见 metrics 帮助） */
  baselineCycles: number
  recentEvents: SimEvent[]
  eventCount: number
}

// ---------------- 工具 ----------------

/** 数值格式化（事件文案用）：整数原样，小数保留 4 位有效并去尾零 */
function fmtNum(v: number): string {
  if (Number.isInteger(v)) return String(v)
  return String(Number(v.toFixed(4)))
}

function makeErrorState(msg: string, cfg: TomasuloCfg): TomasuloState {
  return {
    cycle: 0, pc: 0, program: [], programLength: 0,
    regsF: INIT_F.slice(), regsI: INIT_I.slice(),
      symbolsF: INIT_F.map((_, i) => `Reg[F${i}]`), symbolsI: INIT_I.map((_, i) => `Reg[R${i}]`),
      memorySymbols: INIT_MEM.map(() => null),
    regStatusF: new Array(FP_REGS).fill(null), regStatusI: new Array(INT_REGS).fill(null),
    mem: INIT_MEM.slice(),
    stations: {
      add: new Array(cfg.addRs).fill(null),
      mul: new Array(cfg.mulRs).fill(null),
      int: new Array(cfg.intRs).fill(null),
      load: new Array(cfg.ldBuf).fill(null),
      store: new Array(cfg.stBuf).fill(null),
    },
    cfg, parseError: msg, runtimeError: null, doneAnnounced: false, rows: [],
    issuedCount: 0, writtenCount: 0, storeDoneCount: 0, cdbConflictCycles: 0,
    issueBlockRs: 0, issueBlockCdb: 0, captureCount: 0, stallHead: null,
    baselineCycles: 0, recentEvents: [], eventCount: 0,
  }
}

function readCfg(params: ParamValues): TomasuloCfg | string {
  const extra = readLectureCfg(params)
  if (typeof extra === 'string') return extra
  const cfg: TomasuloCfg = {
    ...extra,
    addRs: numParam(params, 'addRs', 3), mulRs: numParam(params, 'mulRs', 2),
    intRs: numParam(params, 'intRs', 2), ldBuf: numParam(params, 'ldBuf', 2),
    stBuf: numParam(params, 'stBuf', 2),
    addLat: numParam(params, 'addLat', 2), mulLat: numParam(params, 'mulLat', 10),
    divLat: numParam(params, 'divLat', 40), intLat: numParam(params, 'intLat', 1),
    ldLat: numParam(params, 'ldLat', 2), stLat: numParam(params, 'stLat', 1),
    addUnits: numParam(params, 'addUnits', 1), mulUnits: numParam(params, 'mulUnits', 1), intUnits: numParam(params, 'intUnits', 1),
    cdbWidth: numParam(params, 'cdbWidth', 1),
  }
  const counts: [string, number][] = [
    ['加法执行部件数', cfg.addUnits], ['乘除执行部件数', cfg.mulUnits], ['整数执行部件数', cfg.intUnits],
    ['加法保留站数', cfg.addRs], ['乘法保留站数', cfg.mulRs], ['整数保留站数', cfg.intRs],
    ['Load 缓冲数', cfg.ldBuf], ['Store 缓冲数', cfg.stBuf],
  ]
  for (const [name, v] of counts) {
    if (!Number.isInteger(v) || v < RS_MIN || v > RS_MAX) {
      return `参数错误：${name}必须为 ${RS_MIN}..${RS_MAX} 的整数，当前为 ${v}（部件数为 0 无法工作，请至少配置 1 个）`
    }
  }
  const lats: [string, number][] = [
    ['add.d/sub.d 延迟', cfg.addLat], ['mul.d 延迟', cfg.mulLat], ['div.d 延迟', cfg.divLat],
    ['addi 延迟', cfg.intLat], ['l.d 延迟', cfg.ldLat], ['s.d 延迟', cfg.stLat],
  ]
  for (const [name, v] of lats) {
    if (!Number.isInteger(v) || v < LAT_MIN || v > LAT_MAX) {
      return `参数错误：${name}必须为 ${LAT_MIN}..${LAT_MAX} 的整数，当前为 ${v}`
    }
  }
  if (!Number.isInteger(cfg.cdbWidth) || cfg.cdbWidth < CDB_MIN || cfg.cdbWidth > CDB_MAX) {
    return `参数错误：CDB 宽度必须为 ${CDB_MIN}..${CDB_MAX} 的整数，当前为 ${cfg.cdbWidth}`
  }
  return cfg
}

/**
 * 顺序执行基线（模型推算，非实测）：同延迟参数的"顺序单发射串行机器"——
 * 每条指令依次完整经过 发射 1 拍 + 执行 L 拍 + 写 1 拍（Store无额外写回拍），下一条在前一条写完后开始。
 * baselineCycles = Σ(发射1 + latency + 非Store写回1)。用于与 Tomasulo 实测周期对比展示 ILP 收益，
 * UI 中明确标注"模型推算"。
 */
function computeBaseline(program: TInstr[], cfg: TomasuloCfg): number {
  let total = 0
  for (const ins of program) total += (ins.op === 's.d' ? 1 : 2) + latencyOf(cfg, ins.op)
  return total
}

/**
 * 手写克隆（状态保持 structuredClone 兼容）。
 * program 只读共享；寄存器/状态表/保留站/行逐份复制；
 * 行的 capturedAt/waitedTags 复制（写时捕获追加）。
 */
function cloneState(s: TomasuloState): TomasuloState {
  const stations = {} as Record<FuClass, (RsEntry | null)[]>
  for (const cls of FU_ORDER) stations[cls] = s.stations[cls].map((e) => (e ? { ...e } : null))
  return {
    ...s,
    symbolsF: s.symbolsF.slice(), symbolsI: s.symbolsI.slice(), memorySymbols: s.memorySymbols.slice(),
    regsF: s.regsF.slice(),
    regsI: s.regsI.slice(),
    regStatusF: s.regStatusF.slice(),
    regStatusI: s.regStatusI.slice(),
    mem: s.mem.slice(),
    stations,
    rows: s.rows.map((r) => ({ ...r, waitedTags: r.waitedTags.slice(), capturedAt: r.capturedAt.slice() })),
    cfg: { ...s.cfg },
    recentEvents: s.recentEvents.slice(),
  }
}

function isDoneInternal(s: TomasuloState): boolean {
  if (s.parseError || s.runtimeError) return true
  if (s.pc < s.programLength) return false
  return s.rows.every(rowFinished)
}

/** 指令完成周期（CDB 广播或 store 写内存；未完成为 Infinity） */
export function completionCycle(r: SpaceTimeRow): number {
  return r.squashedAt != null ? Number.POSITIVE_INFINITY : r.write ?? r.memWrite ?? r.branchResolved ?? Number.POSITIVE_INFINITY
}

/** 乱序完成对数：发射序 i<j 但完成周期 j<i 的指令对（从真实时空图行聚合） */
export function outOfOrderPairs(rows: readonly SpaceTimeRow[]): number {
  let n = 0
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      if (rows[i].squashedAt == null && rows[j].squashedAt == null && completionCycle(rows[j]) < completionCycle(rows[i])) n++
    }
  }
  return n
}

// ---------------- 引擎 ----------------

export const tomasuloSimulator: Simulator<TomasuloState, ParamValues> = {
  initState(params) {
    const cfgOrErr = readCfg(params)
    if (typeof cfgOrErr === 'string') return makeErrorState(cfgOrErr, {
      ...(readLectureCfg({}) as LectureCfg),
      addRs: 3, mulRs: 2, intRs: 2, ldBuf: 2, stBuf: 2,
      addLat: 2, mulLat: 10, divLat: 40, intLat: 1, ldLat: 2, stLat: 1, cdbWidth: 1, addUnits: 1, mulUnits: 1, intUnits: 1,
    })
    const cfg = cfgOrErr
    const parsed = parseTProgram(String(params.programText ?? ''))
    if (!parsed.ok) {
      return makeErrorState(parsed.errors.map((e) => `第${e.line}行：${e.message}`).join('；'), cfg)
    }
    if (parsed.program.length === 0) {
      return makeErrorState('程序为空：请至少写一条指令', cfg)
    }
    return initializeValues({
      iteration: 1, activity: [],
      cycle: 0, pc: 0,
      program: parsed.program, programLength: parsed.program.length,
      regsF: INIT_F.slice(), regsI: INIT_I.slice(),
      symbolsF: INIT_F.map((_, i) => `Reg[F${i}]`), symbolsI: INIT_I.map((_, i) => `Reg[R${i}]`),
      memorySymbols: INIT_MEM.map(() => null),
      regStatusF: new Array(FP_REGS).fill(null), regStatusI: new Array(INT_REGS).fill(null),
      mem: INIT_MEM.slice(),
      stations: {
        add: new Array(cfg.addRs).fill(null),
        mul: new Array(cfg.mulRs).fill(null),
        int: new Array(cfg.intRs).fill(null),
        load: new Array(cfg.ldBuf).fill(null),
        store: new Array(cfg.stBuf).fill(null),
      },
      cfg,
      parseError: null, runtimeError: null, doneAnnounced: false, rows: [],
      issuedCount: 0, writtenCount: 0, storeDoneCount: 0, cdbConflictCycles: 0,
      issueBlockRs: 0, issueBlockCdb: 0, captureCount: 0, stallHead: null,
      baselineCycles: cfg.mode === 'lecture' || parsed.program.some(i => i.op === 'bnez') ? 0 : computeBaseline(parsed.program, cfg),
      recentEvents: [], eventCount: 0,
    }, params)
  },

  isDone(state) {
    return isDoneInternal(state)
  },

  describeStep(state) {
    if (state.parseError) return `程序未能运行：${state.parseError}`
    if (state.runtimeError) return `运行时错误：${state.runtimeError}`
    const exec: string[] = []
    const ready: string[] = []
    for (const cls of FU_ORDER) {
      for (const e of state.stations[cls]) {
        if (!e) continue
        if (e.phase === 'exec') exec.push(`${e.tag}:${e.text}`)
        else if (e.phase === 'ready') ready.push(`${e.tag}:${e.text}`)
      }
    }
    const parts = [
      exec.length > 0 ? `执行中 ${exec.join('、')}` : '执行段空',
      ready.length > 0 ? `完成待写 ${ready.join('、')}` : null,
      `已流出 ${state.issuedCount} 条；静态 PC ${state.pc}/${state.programLength}`,
    ].filter(Boolean)
    return `周期 ${state.cycle}：${parts.join('｜')}`
  },

  step(state, _params): StepOutcome<TomasuloState> {
    const s = cloneState(state)
    if (s.parseError || s.runtimeError || isDoneInternal(s)) return { state: s, events: [] }

    if (s.cycle >= CYCLE_LIMIT) {
      s.runtimeError = `超过周期上限 ${CYCLE_LIMIT}：模拟仍未完成（程序过长或部件过少/延迟过大），已强制停机以防无限循环`
      const ev: SimEvent = { t: s.cycle, kind: 'error', message: `运行时错误：${s.runtimeError}`, explanation: '周期保护：教学模拟器设置硬性周期上限，超限明确报错而非无限运行。' }
      s.recentEvents.push(ev)
      if (s.recentEvents.length > MAX_RECENT_EVENTS) s.recentEvents.splice(0, s.recentEvents.length - MAX_RECENT_EVENTS)
      s.eventCount++
      return { state: s, events: [ev] }
    }

    if (usesStages(s)) return stepLecture(state)

    const c = s.cycle + 1
    const events: SimEvent[] = []
    const push = (kind: string, actor: string, message: string, explanation?: string, data?: Record<string, unknown>): void => {
      const ev: SimEvent = { t: c, kind, actor, message, explanation, data }
      events.push(ev)
      s.recentEvents.push(ev)
      if (s.recentEvents.length > MAX_RECENT_EVENTS) s.recentEvents.splice(0, s.recentEvents.length - MAX_RECENT_EVENTS)
      s.eventCount++
    }
    /** 写时复制：给某行追加捕获记录 */
    const noteCapture = (seq: number, at: number): void => {
      const row = s.rows[seq]
      if (row) s.rows[seq] = { ...row, capturedAt: [...row.capturedAt, at] }
    }

    // ========== ① 执行段 Execute：先处理完成，再处理启动 ==========
    // 完成处理（store 写内存 / 运算与 load 产生结果待广播）。
    // 执行占 latency 拍（含启动拍）：完成发生在 execStart+latency-1 拍末。
    const completeEntry = (e: RsEntry, slots: (RsEntry | null)[], idx: number): void => {
      const row = s.rows[e.seq]
      if (e.op === 's.d') {
        row.execEnd = c
        s.mem[e.addr!] = e.vk ?? 0
        s.memorySymbols[e.addr!] = e.sk
        row.memWrite = c
        row.result = e.vk
        s.storeDoneCount++
        push('store', e.tag, `Store 完成：${e.text} ⇒ mem[${e.addr}] = ${fmtNum(e.vk ?? 0)}`,
          'Store 不产生结果值，不经 CDB 广播：地址与存数值就绪后执行完毕即写内存、释放 Store 缓冲。')
        slots[idx] = null
      } else {
        // 执行完成拍统一计算结果（除零已在启动拍检查拦截）
        switch (e.op) {
          case 'add.d': e.result = (e.vj ?? 0) + (e.vk ?? 0); break
          case 'sub.d': e.result = (e.vj ?? 0) - (e.vk ?? 0); break
          case 'mul.d': e.result = (e.vj ?? 0) * (e.vk ?? 0); break
          case 'div.d': e.result = (e.vj ?? 0) / (e.vk ?? 0); break
          case 'addi': e.result = (e.vj ?? 0) + (e.imm ?? 0); break
          case 'subi': e.result = (e.vj ?? 0) - (e.imm ?? 0); break
          case 'l.d': e.result = s.mem[e.addr!]; break
          default: e.result = 0; break
        }
        const operators: Partial<Record<TOp, string>> = { 'add.d': '+', 'sub.d': '−', 'mul.d': '×', 'div.d': '÷', addi: '+', subi: '−' }
        const operator = operators[e.op]
        const expression = e.op === 'l.d'
          ? s.memorySymbols[e.addr!] ?? `M[A${s.program.slice(0, e.index + 1).filter(i => i.op === 'l.d' || i.op === 's.d').length}]`
          : `(${e.sj} ${operator} ${(e.op === 'addi' || e.op === 'subi') ? e.imm : e.sk})`
        // Bound repeated doubling in custom programs; I# remains a stable instruction reference.
        e.symbolicResult = expression.length > 240 ? `结果(I${e.index + 1})` : expression
        row.execEnd = c
        e.phase = 'ready'
        e.readySince = c + 1
        push('exec', e.tag, `执行完成：${e.text}（结果 ${fmtNum(e.result ?? 0)} 待 CDB 广播）`,
          '执行占满延迟周期后在最后一个执行拍末完成，从下一周期起参与 CDB 仲裁。')
      }
    }

    // 部件按拍初占用仲裁，完成拍仍占用；最老的就绪指令优先。
    const busy = { add: 0, mul: 0, int: 0 }
    for (const cls of ['add', 'mul', 'int'] as const) busy[cls] = s.stations[cls].filter(e => e?.phase === 'exec').length

    // ①a 完成：执行中条目推进一拍；计满即完成（启动拍已算作第一个执行拍）
    for (const cls of FU_ORDER) {
      const slots = s.stations[cls]
      for (let i = 0; i < slots.length; i++) {
        const e = slots[i]
        if (!e || e.phase !== 'exec') continue
        e.remaining -= 1
        if (e.remaining <= 0) completeEntry(e, slots, i)
      }
    }

    // ①b 启动：操作数就绪（Qj/Qk 均为空）且满足按序访存条件 → 本周期开始执行
    // （启动拍即第一个执行拍；延迟 1 的指令在启动拍当拍完成）
    for (const cls of FU_ORDER) {
      const slots = s.stations[cls]
      const waiting = slots.flatMap((e, i) => e?.phase === 'wait' ? [{ e, i }] : []).sort((a, b) => a.e.seq - b.e.seq)
      for (const { e, i } of waiting) {
        if (e.qj !== null || e.qk !== null) continue
        if (cls === 'add' || cls === 'mul' || cls === 'int') {
          if (busy[cls] >= s.cfg[`${cls}Units`]) continue
        }
        // 按序访存（教学简化）：load 等更早 store 写完；store 等更早 load 读完 + 更早 store 写完
        let memOk = true
        if (cls === 'load' || cls === 'store') {
          for (const r of s.rows) {
            if (r.seq >= e.seq) continue
            if (r.cls === 'store' && (r.memWrite === null || r.memWrite >= c)) { memOk = false; break }
            if (cls === 'store' && r.cls === 'load' && (r.execEnd === null || r.execEnd >= c)) { memOk = false; break }
          }
        }
        if (!memOk) continue
        if (cls === 'load' || cls === 'store') {
          const addr = (e.vj ?? 0) + (e.imm ?? 0)
          if (!Number.isInteger(addr) || addr < 0 || addr >= MEM_WORDS) {
            s.runtimeError = `${e.text} 的访存地址 ${addr} 越界（有效范围 0..${MEM_WORDS - 1}）`
            push('error', e.tag, `运行时错误：${s.runtimeError}`, '本模型不实现异常处理，模拟立即停机（真实硬件将触发地址错误异常）。')
            s.cycle = c
            return { state: s, events }
          }
          e.addr = addr
        }
        if (e.op === 'div.d' && (e.vk ?? 0) === 0) {
          s.runtimeError = `${e.text} 除零错误（除数值为 0）`
          push('error', e.tag, `运行时错误：${s.runtimeError}`, '本模型不实现异常处理，模拟立即停机。')
          s.cycle = c
          return { state: s, events }
        }
        const lat = latencyOf(s.cfg, e.op)
        if (cls === 'add' || cls === 'mul' || cls === 'int') busy[cls]++
        e.phase = 'exec'
        e.execStart = c
        e.remaining = lat - 1
        s.rows[e.seq].execStart = c
        const row = s.rows[e.seq]
        const via = row.waitedTags.length > 0
          ? `操作数已就绪（${row.waitedTags.map((t) => `标签 ${t} 的值已经 CDB 捕获`).join('、')}）`
          : '操作数在发射时即已读得'
        push('exec', e.tag, `开始执行：${e.text}（${e.op === 's.d' ? `写 mem[${(e.vj ?? 0) + (e.imm ?? 0)}]` : `延迟 ${lat} 周期`}）`,
          `Tomasulo 的执行段在操作数就绪且取得空闲执行部件后启动（按最老就绪优先）。${via}。`)
        if (lat === 1) completeEntry(e, slots, i)
      }
    }

    // ========== ② 写结果段 Write：CDB 仲裁与广播 ==========
    // 候选：完成待写且 readySince ≤ 本周期；按（完成拍、发射序）严格排序——无饥饿。
    const candidates = []
    for (const cls of FU_ORDER) {
      for (const e of s.stations[cls]) {
        if (e && e.phase === 'ready' && e.readySince !== null && e.readySince <= c) candidates.push(e)
      }
    }
    candidates.sort((a, b) => (a.readySince! - b.readySince!) || (a.seq - b.seq))
    const cdbConflict = candidates.length > s.cfg.cdbWidth
    if (cdbConflict) {
      s.cdbConflictCycles++
      push('cdb-conflict', 'CDB', `CDB 冲突：${candidates.length} 条结果同时待广播（${candidates.map((e) => e.tag).join('、')}），宽度 ${s.cfg.cdbWidth}，仅前 ${s.cfg.cdbWidth} 条本周期广播`,
        '公共数据总线是全机唯一结果通路：同一周期完成的多条结果必须串行广播，其余按（完成拍、发射序）等待——CDB 宽度是乱序完成的重要瓶颈。')
    }
    for (const w of candidates.slice(0, s.cfg.cdbWidth)) {
      const value = w.result ?? 0
      const tag = w.tag
      s.rows[w.seq].write = c
      s.rows[w.seq].result = value
      s.writtenCount++
      // 广播：所有等待该标签者当拍捕获
      let captured = 0
      for (const cls of FU_ORDER) {
        for (const e of s.stations[cls]) {
          if (!e) continue
          if (e.qj === tag) { e.vj = value; e.sj = w.symbolicResult; e.qj = null; captured++; noteCapture(e.seq, c) }
          if (e.qk === tag) { e.vk = value; e.sk = w.symbolicResult; e.qk = null; captured++; noteCapture(e.seq, c) }
        }
      }
      s.captureCount += captured
      // 寄存器结果状态：只有 Qi 指名本标签的寄存器被写入（重命名消除 WAW 的关键）
      let regWritten: number | null = null
      if (w.dest !== null) {
        if (w.destIsInt) {
          if (w.dest !== 0 && s.regStatusI[w.dest] === tag) { s.regsI[w.dest] = value; s.symbolsI[w.dest] = w.symbolicResult!; s.regStatusI[w.dest] = null; regWritten = w.dest }
        } else if (s.regStatusF[w.dest] === tag) {
          s.regsF[w.dest] = value; s.symbolsF[w.dest] = w.symbolicResult!; s.regStatusF[w.dest] = null; regWritten = w.dest
        }
      }
      const destText = w.dest !== null
        ? (w.destIsInt ? `$${w.dest}` : `F${w.dest}`)
        : ''
      const wawNote = w.dest !== null && regWritten === null
        ? `；${destText} 的 Qi 当前不指向 ${tag}（已被程序序更晚的写者重命名），本次广播不覆盖寄存器堆——重命名消除 WAW`
        : ''
      push('write', tag, `CDB 广播：${tag} 写结果 ${w.symbolicResult} = ${fmtNum(value)}${w.dest !== null ? ` → ${destText}` : ''}${captured > 0 ? `，${captured} 个等待者捕获` : ''}${wawNote}`,
        `写结果占用 CDB 一个周期，广播当拍所有等待该标签的保留站与寄存器状态表同时捕获值（无需逐个传递）。${wawNote ? '先完成写者的广播只供给等待它的消费者，不覆盖寄存器堆：最终寄存器值由程序序最后写者决定，与顺序执行语义一致。' : ''}`,
        { tag, value, dest: w.dest, captured })
      // 释放保留站（本周期发射段可复用）
      const slots = s.stations[w.cls]
      const idx = slots.findIndex((e) => e === w)
      if (idx >= 0) slots[idx] = null
    }

    // ========== ③ 发射段 Issue：顺序单发射 ==========
    if (s.pc < s.programLength) {
      const ins = s.program[s.pc]
      const slots = s.stations[ins.cls]
      const slotIdx = slots.findIndex((e) => e === null)
      if (slotIdx < 0) {
        s.issueBlockRs++
        if (s.stallHead !== s.pc) {
          s.stallHead = s.pc
          push('issue-stall', 'Issue', `发射阻塞：${ins.text} 等待空闲保留站（${ins.cls} 类已满）`,
            '顺序发射遇到对应部件类无空闲保留站时暂停：标签是保留站名，站满即无新标签可领。后续同部件指令发射被阻塞，直到在站指令写结果释放。')
        }
      } else {
        const tag = `${FU_PREFIX[ins.cls]}${slotIdx + 1}`
        // 读源操作数：Qi 有标签→记标签；否则→直接取寄存器值
        const srcF = (r: number): { q: string | null; v: number | null } =>
          s.regStatusF[r] !== null ? { q: s.regStatusF[r], v: null } : { q: null, v: s.regsF[r] }
        const srcI = (r: number): { q: string | null; v: number | null } =>
          r === 0 ? { q: null, v: 0 } : s.regStatusI[r] !== null ? { q: s.regStatusI[r], v: null } : { q: null, v: s.regsI[r] }
        let qj: string | null = null, vj: number | null = null
        let qk: string | null = null, vk: number | null = null
        const waited: string[] = []
        const take = (src: { q: string | null; v: number | null }, isFirst: boolean): void => {
          if (isFirst) { qj = src.q; vj = src.v } else { qk = src.q; vk = src.v }
          if (src.q !== null) waited.push(src.q)
        }
        if (ins.op === 'add.d' || ins.op === 'sub.d' || ins.op === 'mul.d' || ins.op === 'div.d') {
          take(srcF(ins.src1!), true)
          take(srcF(ins.src2!), false)
        } else if (ins.op === 'l.d' || ins.op === 's.d') {
          take(srcI(ins.src1!), true)
          if (ins.op === 's.d') take(srcF(ins.src2!), false)
        } else {
          take(srcI(ins.src1!), true)
        }
        // 重命名：写寄存器指令领取标签并改写目的寄存器 Qi（$0 恒零不重命名）
        let renamed: string | null = null
        if (ins.writesReg && ins.dest !== null && !(ins.destIsInt && ins.dest === 0)) {
          if (ins.destIsInt) s.regStatusI[ins.dest] = tag
          else s.regStatusF[ins.dest] = tag
          renamed = ins.destIsInt ? `$${ins.dest}` : `F${ins.dest}`
        }
        slots[slotIdx] = {
          tag, cls: ins.cls, seq: s.rows.length, index: ins.index, text: ins.text, op: ins.op,
          sj: qj ? null : (ins.src1 === null ? null : (ins.op === 'l.d' || ins.op === 's.d' || ins.cls === 'int' ? s.symbolsI : s.symbolsF)[ins.src1]),
          sk: qk || ins.src2 === null ? null : s.symbolsF[ins.src2], symbolicResult: null,
          qj, vj, qk, vk, imm: ins.imm, dest: ins.dest, destIsInt: ins.destIsInt,
          phase: 'wait', remaining: 0, readySince: null, execStart: null, addr: null, result: null,
        }
        s.rows.push({
          seq: s.rows.length, index: ins.index, text: ins.text, tag, cls: ins.cls, op: ins.op,
          issue: c, execStart: null, execEnd: null, write: null, memWrite: null,
          waitedTags: waited, capturedAt: [],
        })
        s.pc++
        s.issuedCount++
        s.stallHead = null
        const qText = waited.length > 0 ? `；Q 标签 ${waited.join('/')}（等待生产者经 CDB 广播）` : '；操作数值已随发射读得'
        push('issue', tag, `发射：${ins.text} → ${tag}${renamed !== null ? `；重命名 ${renamed} ← ${tag}` : ''}${qText}`,
          renamed !== null
            ? '发射即重命名：目的寄存器的 Qi 指向本保留站标签。写同一寄存器的多条指令各拿不同标签，WAW/WAR 相关被寄存器重命名自动消除（无需暂缓读写）。'
            : `发射条件：对应部件类有空闲保留站。${qText ? '只读寄存器的指令（store）不改写任何 Qi。' : ''}`)
      }
    }

    // ========== 周期结束 ==========
    s.cycle = c
    if (isDoneInternal(s) && !s.doneAnnounced) {
      s.doneAnnounced = true
      const pairs = outOfOrderPairs(s.rows)
      push('done', 'Tomasulo', `程序完成：共 ${s.cycle} 周期，发射 ${s.issuedCount} 条（CDB 广播 ${s.writtenCount}、store 写内存 ${s.storeDoneCount}），乱序完成对数 ${pairs}`,
        '所有在站指令都已完成（写结果/写内存），保留站全部释放，模拟到达终态。')
    }
    return { state: s, events }
  },

  metrics(state): MetricGroup[] {
    if (state.parseError) {
      return [{ title: '输入错误', metrics: [{ key: 'parseError', label: '错误', value: state.parseError }] }]
    }
    const total = state.rows.filter(r => r.squashedAt == null).length
    const doneCount = state.rows.filter(r => r.squashedAt == null && rowFinished(r)).length
    const stat: MetricGroup = {
      title: 'Tomasulo 统计（真实轨迹）',
      metrics: [
        { key: 'cycle', label: '周期数 Cycles', value: state.cycle, unit: '周期' },
        { key: 'issued', label: '已发射 Issued', value: state.issuedCount, help: usesStages(state) ? '包含预测后清除的动态指令；有效条数见分组表' : '顺序单发射：每周期至多 1 条' },
        { key: 'done', label: '已完成 Done', value: doneCount, help: `CDB 广播 ${state.writtenCount} + store 写内存 ${state.storeDoneCount}` },
        { key: 'cpi', label: 'CPI（周期/指令）', value: total > 0 ? Number((state.cycle / total).toFixed(3)) : '—', help: 'CPI = 总周期 / 已发射指令数' },
        { key: 'ooo', label: '乱序完成对数', value: outOfOrderPairs(state.rows), help: '发射序在后的指令先写结果的（有序对）数目——乱序完成的直接证据' },
        { key: 'cdbConflict', label: 'CDB 冲突周期', value: state.cdbConflictCycles, help: '同一周期待广播条数超过 CDB 宽度的周期数' },
        { key: 'blockRs', label: '发射阻塞（保留站满）', value: state.issueBlockRs, unit: '周期', help: '对应部件类无空闲保留站而暂停发射的周期数' },
        { key: 'capture', label: 'CDB 捕获操作数', value: state.captureCount, help: '消费者经 CDB 广播捕获操作数值的次数（标签传播）' },
      ],
    }
    const baseline: MetricGroup = {
      title: '与顺序执行对比（基线为模型推算，非实测）',
      metrics: [
        { key: 'baseline', label: '顺序基线周期', value: state.baselineCycles, help: '模型推算：顺序单发射串行机器，每条指令 发射 1 拍 + 执行 L 拍 + 写 1 拍（Store无额外写回拍）' },
        { key: 'baselineCpi', label: '顺序基线 CPI', value: total > 0 ? Number((state.baselineCycles / total).toFixed(3)) : '—' },
        { key: 'speedup', label: '加速比（基线/实测）', value: state.cycle > 0 && total > 0 ? Number((state.baselineCycles / state.cycle).toFixed(3)) : '—', help: '来自动态调度对独立指令的并行执行与重命名消除假相关' },
      ],
    }
    const occupancy = (cls: FuClass): number => state.stations[cls].filter((e) => e !== null).length
    const machine: MetricGroup = {
      title: '当前机器状态',
      metrics: [
        { key: 'pc', label: '发射指针 pc', value: `${state.pc}/${state.programLength}` },
        { key: 'addOcc', label: '加法保留站占用', value: `${occupancy('add')}/${state.cfg.addRs}` },
        { key: 'mulOcc', label: '乘法保留站占用', value: `${occupancy('mul')}/${state.cfg.mulRs}` },
        { key: 'intOcc', label: '整数保留站占用', value: `${occupancy('int')}/${state.cfg.intRs}` },
        { key: 'ldOcc', label: 'Load 缓冲占用', value: `${occupancy('load')}/${state.cfg.ldBuf}` },
        { key: 'stOcc', label: 'Store 缓冲占用', value: `${occupancy('store')}/${state.cfg.stBuf}` },
        { key: 'cdb', label: 'CDB 宽度', value: state.cfg.cdbWidth },
      ],
    }
    if (usesStages(state)) return [stat, machine]
    return [stat, baseline, machine]
  },
}
