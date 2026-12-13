import type { Metric, MetricGroup, ParamSpec, ParamValues, SimEvent, Simulator, StepOutcome } from '../../core/types'
import { MAX_PROGRAM, parseProgram, REG_COUNT } from './isa'
import type { Instr, OpClass } from './isa'
import { COURSE_PARAMS, courseMetrics, initCourse, stepCourse, type CourseVliwState } from './course-vliw'

export { ISA_HELP, MAX_PROGRAM, parseProgram, REG_COUNT } from './isa'
export type { AsmError, Instr, OpClass, OpName, ParseResult } from './isa'

/**
 * 多发射结构教学模拟器（超标量顺序发射 / VLIW 静态打包）。
 *
 * 时钟与发射约定（与实验 assumptions、测试手推锚点一致）：
 * - 每步 = 1 个时钟周期，周期号从 1 开始。
 * - 发射（Issue）= 指令开始执行并占用一个空闲功能部件，占用拍 [c, c+lat-1]；
 *   完成拍 = c+lat-1（该拍末写回结果）；依赖指令最早在 c+lat 拍发射（完成次拍可用，无单独写回段）。
 * - 功能部件为非流水（阻塞式）：占用期间不接受新指令，最早在 c+lat 拍被再次发射使用（与结果可用同拍）。
 * - 就绪 = 两个源寄存器的所有更早写者均已完成或在途（发射时即预留"完成次拍可用"）；
 *   寄存器 F0..F11 初值 0，自周期 1 起视为就绪。
 * - 超标量：每拍按程序序最多发射 W 条；遇到第一条不可发射（源未就绪或无空闲部件）的指令
 *   即停止本拍发射（保守顺序发射 in-order：队首受阻，其后指令本拍也不发射）。
 * - VLIW：程序序根据相关与部件约束静态打包（教学示意打包规则，非真实编译器重排）；
 *   同包同拍启动，包间可重叠执行；
 *   编译器预先排除 RAW/WAW/WAR 和结构冲突，空槽为 NOP。
 * - 内存初值为 1，Store 捕获地址/数据；访存按保守程序顺序执行。
 * - 有界性：程序 ≤ 100 条、延迟 ≤ 40 拍 ⇒ 最坏 4000 拍必然终止；事件环形缓冲 200 条；
 *   MAX_CYCLES=5000 为防御性步数保护，超限显式置 stuck 并报错（绝不静默返回）。
 */

// ---------------- 常量 ----------------

const MAX_RECENT_EVENTS = 200
/** 步数保护（合法参数下最坏 4000 拍，该上限为防御性检查） */
export const MAX_CYCLES = 5000

export type Mode = 'superscalar' | 'vliw'

export const CLASS_NAME: Record<OpClass, string> = {
  alu: '加法（ALU）',
  mul: '乘法（MUL）',
  mem: '访存（MEM）',
}

// ---------------- 状态 ----------------

/** 指令的运行时状态（纯数据） */
export interface InstrRun {
  issued: boolean
  /** 发射（开始执行）拍；未发射为 0 */
  issueCycle: number
  /** 最后执行拍 = issueCycle + latency - 1；未发射为 0 */
  endCycle: number
  completed: boolean
  /** 完成拍 = endCycle；未完成为 0 */
  completeCycle: number
  /** 结果值（展示用；调度只依赖就绪标记） */
  value: number | null
  addr: number | null
}

/** VLIW 束记录 */
export interface BundleRec {
  index: number
  members: number[]
  startCycle: number
  endCycle: number
}

export interface MemWrite {
  cycle: number
  addr: number
  value: number
}

export interface SuperState {
  /** Independent fixed-slot course model; absent in both original modes. */
  course?: CourseVliwState
  /** 已完成的周期数（下一步为第 cycle+1 拍） */
  cycle: number
  mode: Mode
  width: number
  latAdd: number
  latMul: number
  latDiv: number
  latMem: number
  aluUnits: number
  mulUnits: number
  memUnits: number
  program: Instr[]
  instrs: InstrRun[]
  regs: number[]
  mem: Record<number, number>
  wawStallCycles: number
  /** availCycle[r] = 寄存器 r 最早可被依赖指令使用的拍（初值 1；发射时即预留 endCycle+1） */
  availCycle: number[]
  /** 每部件的 busyUntil（最后占用拍；0 = 空闲） */
  units: { alu: number[]; mul: number[]; mem: number[] }
  /** 超标量：下一条待发射指令索引 */
  pc: number
  /** VLIW：下一个束的索引 */
  pcBundle: number
  /** VLIW：静态表中下一包的流出拍 */
  vliwNextStart: number
  /** VLIW：静态计划中尚未发射的成员（预排时刻表） */
  vliwPending: { idx: number; slot: number; start: number }[]
  bundles: BundleRec[]
  memWrites: MemWrite[]
  /** cycleIssue[c-1] = 第 c 拍发射条数 */
  cycleIssue: number[]
  /** cycleComplete[c-1] = 第 c 拍完成条数 */
  cycleComplete: number[]
  issuedCount: number
  completedCount: number
  /** 本拍发射扫描遇到 RAW 阻塞的次数（可能已发射前缀） */
  rawStallCycles: number
  /** 本拍发射扫描遇到结构阻塞的次数（可能已发射前缀） */
  structStallCycles: number
  parseError: string | null
  stuck: string | null
  doneAnnounced: boolean
  /** 事件环形缓冲：仅最近 MAX_RECENT_EVENTS 条 */
  recentEvents: SimEvent[]
  eventCount: number
}

// ---------------- 参数 ----------------

export const DEFAULT_PROGRAM = `L.D   F1,0(F0)
L.D   F2,4(F0)
ADD.D F3,F1,F2
ADD.D F4,F1,F2
ADD.D F5,F3,F4
S.D   F5,8(F0)`

export const PARAM_SPECS: ParamSpec[] = [
  {
    key: 'mode',
    type: 'select',
    label: '执行模式（Mode）',
    default: 'superscalar',
    group: '结构',
    options: [
      { value: 'superscalar', label: '超标量 Superscalar（硬件动态发射）' },
      { value: 'vliw', label: 'VLIW（编译器静态打包）' },
      { value: 'course-vliw', label: '固定槽 VLIW 循环展开' },
    ],
    help: '超标量：硬件逐拍检测"源就绪 + 部件空闲"，按程序序动态发射；VLIW：编译器按相关与部件约束预排合法指令包，硬件按束执行、不重排。切换模式可对比责任分工。',
  },
  ...COURSE_PARAMS,
  {
    key: 'width',
    type: 'number',
    label: '发射宽度（Issue Width）W',
    default: 2,
    min: 1,
    max: 4,
    integer: true,
    group: '结构',
    help: '每拍最多发射的指令数（1/2/4）；VLIW 中即每束的槽位数。IPC 上限 = W。',
  },
  {
    key: 'programText',
    type: 'text',
    label: '指令流（直线代码，无分支）',
    multiline: true,
    default: DEFAULT_PROGRAM,
    placeholder: 'ADD.D F1,F0,F0\nL.D F2,0(F0)\nS.D F2,8(F0)',
    help: 'ADD.D/SUB.D/MUL.D/DIV.D Fd,Fa,Fb；L.D/S.D Fs,off(Fa)；寄存器 F0..F11；# 注释；无分支。',
    group: '程序',
    validate: (v) => {
      const r = parseProgram(v)
      if (!r.ok) return r.errors.map((e) => `第${e.line}行：${e.message}`).join('；')
      if (r.program.length === 0) return '程序为空：请至少写一条指令'
      if (r.program.length > MAX_PROGRAM) return `指令数 ${r.program.length} 超过上限 ${MAX_PROGRAM}`
      return null
    },
  },
  { key: 'latAdd', type: 'number', label: '加法延迟 ADD.D/SUB.D', default: 2, min: 1, max: 20, integer: true, unit: '拍', group: '延迟与部件' },
  { key: 'latMul', type: 'number', label: '乘法延迟 MUL.D', default: 10, min: 1, max: 20, integer: true, unit: '拍', group: '延迟与部件' },
  { key: 'latDiv', type: 'number', label: '除法延迟 DIV.D', default: 40, min: 1, max: 40, integer: true, unit: '拍', group: '延迟与部件' },
  { key: 'latMem', type: 'number', label: '访存延迟 L.D/S.D', default: 2, min: 1, max: 20, integer: true, unit: '拍', group: '延迟与部件' },
  { key: 'aluUnits', type: 'number', label: '加法部件数（ALU）', default: 2, min: 1, max: 4, integer: true, group: '延迟与部件', help: '部件数小于发射宽度时会成为结构瓶颈、限制实际 IPC。' },
  { key: 'mulUnits', type: 'number', label: '乘法部件数（MUL）', default: 1, min: 1, max: 4, integer: true, group: '延迟与部件' },
  { key: 'memUnits', type: 'number', label: '访存部件数（MEM）', default: 1, min: 1, max: 4, integer: true, group: '延迟与部件' },
]

// ---------------- 工具 ----------------

type PushFn = (kind: string, message: string, explanation?: string) => void

function latencyOf(s: Pick<SuperState, 'latAdd' | 'latMul' | 'latDiv' | 'latMem'>, ins: Instr): number {
  if (ins.op === 'div') return s.latDiv
  if (ins.cls === 'alu') return s.latAdd
  if (ins.cls === 'mul') return s.latMul
  return s.latMem
}

/** 返回在周期 c 空闲（busyUntil < c）的部件下标；无则 -1 */
function freeUnit(units: number[], c: number): number {
  for (let i = 0; i < units.length; i++) {
    if (units[i] < c) return i
  }
  return -1
}

/** 计算算术结果与 Store 存数值（Load 在 capture 中读取内存） */
function computeValue(ins: Instr, regs: number[]): number {
  const a = ins.src1 !== null ? regs[ins.src1] : 0
  const b = ins.src2 !== null ? regs[ins.src2] : 0
  switch (ins.op) {
    case 'add': return a + b
    case 'sub': return a - b
    case 'mul': return a * b
    case 'div': return a / b
    case 'ld': return 1
    case 'sd': return b
  }
}

function checkInt(raw: unknown, label: string, min: number, max: number, errors: string[]): number {
  const v = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isInteger(v) || v < min || v > max) {
    errors.push(`${label} ${String(raw)} 非法：须为 ${min}..${max} 的整数`)
    return min
  }
  return v
}

function makeErrorState(msg: string): SuperState {
  return {
    cycle: 0,
    mode: 'superscalar',
    width: 2,
    latAdd: 2, latMul: 10, latDiv: 40, latMem: 2,
    aluUnits: 2, mulUnits: 1, memUnits: 1,
    program: [],
    instrs: [],
    regs: new Array(REG_COUNT).fill(0),
    mem: {}, wawStallCycles: 0,
    availCycle: new Array(REG_COUNT).fill(1),
    units: { alu: [0, 0], mul: [0], mem: [0] },
    pc: 0,
    pcBundle: 0,
    vliwNextStart: 1,
    vliwPending: [],
    bundles: [],
    memWrites: [],
    cycleIssue: [],
    cycleComplete: [],
    issuedCount: 0,
    completedCount: 0,
    rawStallCycles: 0,
    structStallCycles: 0,
    parseError: msg,
    stuck: null,
    doneAnnounced: false,
    recentEvents: [],
    eventCount: 0,
  }
}

function isDoneInternal(s: SuperState): boolean {
  if (s.parseError || s.stuck) return true
  if (s.course) return s.course.cycle >= s.course.drain
  return s.completedCount === s.program.length
}

// ---------------- 发射逻辑 ----------------

/** 超标量：按程序序发射至多 W 条；遇到第一条不可发射的指令即停止本拍发射 */
function issueSuperscalar(s: SuperState, c: number, push: PushFn): number {
  const n = s.program.length
  let issued = 0
  let i = s.pc
  while (issued < s.width && i < n) {
    const ins = s.program[i]
    let blockReg = -1
    if (ins.src1 !== null && s.availCycle[ins.src1] > c) blockReg = ins.src1
    if (blockReg < 0 && ins.src2 !== null && s.availCycle[ins.src2] > c) blockReg = ins.src2
    if (blockReg >= 0) {
      s.rawStallCycles++
      push('wait', `周期 ${c} 未发射：${ins.text} 等待 F${blockReg}`,
        `RAW 数据相关：F${blockReg} 的生产者尚未完成，结果最早周期 ${s.availCycle[blockReg]} 可用。顺序发射约定：队首受阻时，其后指令本拍也不发射。`)
      break
    }
    // 无重命名的顺序发射机必须阻止 WAW；WAR 由发射时取走源值解决。
    if (ins.dest !== null && s.availCycle[ins.dest] > c) {
      s.wawStallCycles++
      push('waw', `周期 ${c} 未发射：${ins.text} 等待 F${ins.dest} 的早先写者`, 'WAW：本机无寄存器重命名，等待早先写回后才能发射。')
      break
    }
    if (ins.cls === 'mem' && s.program.some((prev, j) => j < i && prev.cls === 'mem' &&
      (ins.op === 'sd' || prev.op === 'sd') && !s.instrs[j].completed)) {
      push('memory-wait', `周期 ${c} 未发射：${ins.text} 等待早先访存`, '保守内存顺序：Store 等较早访存，Load 等较早 Store。')
      break
    }
    const u = freeUnit(s.units[ins.cls], c)
    if (u < 0) {
      s.structStallCycles++
      const earliest = Math.min(...s.units[ins.cls]) + 1
      push('structural', `周期 ${c} 未发射：${ins.text} 无空闲${CLASS_NAME[ins.cls]}部件`,
        `结构冒险（Structural Hazard）：${CLASS_NAME[ins.cls]}部件共 ${s.units[ins.cls].length} 个且均被占用，最早周期 ${earliest} 释放。顺序发射约定：队首受阻时，其后指令本拍也不发射。`)
      break
    }
    const lat = latencyOf(s, ins)
    s.units[ins.cls][u] = c + lat - 1
    const st = s.instrs[i]
    st.issued = true
    st.issueCycle = c
    st.endCycle = c + lat - 1
    capture(s, ins, st)
    // 发射即预留结果可用拍（endCycle+1）：在途生产者也会阻塞其后读者
    if (ins.dest !== null) s.availCycle[ins.dest] = Math.max(s.availCycle[ins.dest], c + lat)
    s.issuedCount++
    push('issue', `周期 ${c} 发射（槽 ${issued + 1}/${s.width}）：${ins.text}`,
      `发射 = 开始执行：占用${CLASS_NAME[ins.cls]}部件周期 ${c}..${c + lat - 1}，结果最早周期 ${c + lat} 可被依赖指令使用。`)
    issued++
    i++
  }
  s.pc = i
  return issued
}

/** 简单静态编译器：保留程序序，按延迟、RAW/WAW/WAR 与非流水部件排出合法包。
 * 同一包内所有成员同拍启动；不同包可以重叠执行。未填满的槽即 NOP。
 * 不做循环展开/寄存器重命名/指令重排，因而不声称是最优编译器。
 */
function compileVliw(s: SuperState): void {
  const units = { alu: s.units.alu.map(() => 0), mul: s.units.mul.map(() => 0), mem: s.units.mem.map(() => 0) }
  const starts: number[] = [], ends: number[] = []
  const used: Record<number, number> = {}
  for (const ins of s.program) {
    let c = starts.at(-1) ?? 1
    for (let j = 0; j < ins.index; j++) {
      const prev = s.program[j]
      if (prev.dest !== null && (prev.dest === ins.src1 || prev.dest === ins.src2 || prev.dest === ins.dest)) c = Math.max(c, ends[j] + 1)
      if (ins.dest !== null && (ins.dest === prev.src1 || ins.dest === prev.src2)) c = Math.max(c, starts[j])
      if (ins.cls === 'mem' && prev.cls === 'mem' && (ins.op === 'sd' || prev.op === 'sd')) c = Math.max(c, ends[j] + 1)
    }
    while ((used[c] ?? 0) >= s.width || freeUnit(units[ins.cls], c) < 0) c++
    const u = freeUnit(units[ins.cls], c)
    const end = c + latencyOf(s, ins) - 1
    units[ins.cls][u] = end
    starts.push(c); ends.push(end)
    used[c] = (used[c] ?? 0) + 1
    s.vliwPending.push({ idx: ins.index, slot: used[c], start: c })
  }
}

/** 捕获源操作数与地址；Store 必须在发射时捕获旧值，不能等完成时重读。 */
function capture(s: SuperState, ins: Instr, st: InstrRun): void {
  st.value = computeValue(ins, s.regs)
  st.addr = ins.cls === 'mem' ? (s.regs[ins.src1!] + (ins.imm ?? 0)) : null
  if (st.addr !== null && !Number.isSafeInteger(st.addr)) s.stuck = `访存地址非法：${st.addr}`
  if (ins.op === 'div' && s.regs[ins.src2!] === 0) s.stuck = `除零错误：${ins.text}`
  if (ins.op === 'ld') st.value = s.mem[st.addr!] ?? 1
}

function issueVliw(s: SuperState, c: number, push: PushFn): number {
  if (s.cycle === 0) compileVliw(s)
  const ready = s.vliwPending.filter(p => p.start === c)
  if (ready.length === 0) return 0
  const members = ready.map(p => p.idx)
  const end = Math.max(...members.map(i => c + latencyOf(s, s.program[i]) - 1))
  const bIdx = s.pcBundle++
  s.bundles.push({ index: bIdx, members, startCycle: c, endCycle: end })
  push('bundle', `周期 ${c} Bundle ${bIdx}：${members.length}/${s.width} 槽，其余为 NOP`,
    '编译器预先排除数据与结构冲突；同包同拍流出，后续包可与本包重叠执行。')
  for (const p of ready) {
    const ins = s.program[p.idx], st = s.instrs[p.idx]
    st.issued = true; st.issueCycle = c; st.endCycle = c + latencyOf(s, ins) - 1
    s.units[ins.cls][freeUnit(s.units[ins.cls], c)] = st.endCycle
    capture(s, ins, st)
    if (ins.dest !== null) s.availCycle[ins.dest] = st.endCycle + 1
    s.issuedCount++
    push('issue', `周期 ${c} 发射（Bundle ${bIdx} 槽 ${p.slot}）：${ins.text}`, '按静态时刻表执行，硬件无需重新调度。')
  }
  s.vliwPending = s.vliwPending.filter(p => p.start > c)
  s.vliwNextStart = s.vliwPending[0]?.start ?? end + 1
  return ready.length
}

// ---------------- 模拟器 ----------------

export const superscalarSimulator: Simulator<SuperState, ParamValues> = {
  initState(params) {
    if (params.mode === 'course-vliw') {
      try {
        const course = initCourse(params)
        return { ...makeErrorState(''), parseError: null, mode: 'vliw', width: course.width, course }
      } catch (error) {
        return makeErrorState(error instanceof Error ? error.message : '模式参数无效')
      }
    }
    const errors: string[] = []
    const modeRaw = String(params.mode ?? 'superscalar')
    let mode: Mode = 'superscalar'
    if (modeRaw === 'vliw') mode = 'vliw'
    else if (modeRaw !== 'superscalar') errors.push(`未知执行模式 "${modeRaw}"（应为 superscalar 或 vliw）`)
    const width = checkInt(params.width, '发射宽度', 1, 8, errors)
    const latAdd = checkInt(params.latAdd, '加法延迟', 1, 20, errors)
    const latMul = checkInt(params.latMul, '乘法延迟', 1, 20, errors)
    const latDiv = checkInt(params.latDiv ?? 40, '除法延迟', 1, 40, errors)
    const latMem = checkInt(params.latMem, '访存延迟', 1, 20, errors)
    const aluUnits = checkInt(params.aluUnits, '加法部件数', 1, 8, errors)
    const mulUnits = checkInt(params.mulUnits, '乘法部件数', 1, 8, errors)
    const memUnits = checkInt(params.memUnits, '访存部件数', 1, 8, errors)

    const parsed = parseProgram(String(params.programText ?? ''))
    let program: Instr[] = []
    if (!parsed.ok) {
      errors.push(...parsed.errors.map((e) => `第${e.line}行：${e.message}`))
    } else {
      program = parsed.program
      if (program.length === 0) errors.push('程序为空：请至少写一条指令')
      else if (program.length > MAX_PROGRAM) errors.push(`指令数 ${program.length} 超过上限 ${MAX_PROGRAM}`)
    }

    if (errors.length > 0) return makeErrorState(errors.join('；'))

    return {
      cycle: 0,
      mode,
      width,
      latAdd, latMul, latDiv, latMem,
      aluUnits, mulUnits, memUnits,
      program,
      instrs: program.map(() => ({ issued: false, issueCycle: 0, endCycle: 0, completed: false, completeCycle: 0, value: null, addr: null })),
      regs: new Array(REG_COUNT).fill(0),
      mem: {}, wawStallCycles: 0,
      availCycle: new Array(REG_COUNT).fill(1),
      units: {
        alu: new Array(aluUnits).fill(0),
        mul: new Array(mulUnits).fill(0),
        mem: new Array(memUnits).fill(0),
      },
      pc: 0,
      pcBundle: 0,
      vliwNextStart: 1,
      vliwPending: [],
      bundles: [],
      memWrites: [],
      cycleIssue: [],
      cycleComplete: [],
      issuedCount: 0,
      completedCount: 0,
      rawStallCycles: 0,
      structStallCycles: 0,
      parseError: null,
      stuck: null,
      doneAnnounced: false,
      recentEvents: [],
      eventCount: 0,
    }
  },

  isDone(state) {
    return isDoneInternal(state)
  },

  step(state, _params): StepOutcome<SuperState> {
    const s: SuperState = structuredClone(state)
    if (isDoneInternal(s)) return { state: s, events: [] }
    if (s.course) {
      const events = stepCourse(s.course)
      s.cycle = s.course.cycle
      s.issuedCount = s.course.ops.filter(o => o.issued).length
      s.completedCount = s.course.ops.filter(o => o.completed).length
      s.cycleIssue.push(s.course.ops.filter(o => o.cycle === s.cycle).length)
      s.cycleComplete.push(s.course.ops.filter(o => o.end === s.cycle).length)
      s.recentEvents = [...s.recentEvents, ...events].slice(-MAX_RECENT_EVENTS)
      s.eventCount += events.length
      s.doneAnnounced = isDoneInternal(s)
      return { state: s, events }
    }

    const events: SimEvent[] = []
    const c = s.cycle + 1
    const push: PushFn = (kind, message, explanation) => {
      const ev: SimEvent = explanation === undefined ? { t: c, kind, message } : { t: c, kind, message, explanation }
      events.push(ev)
      s.recentEvents.push(ev)
      if (s.recentEvents.length > MAX_RECENT_EVENTS) {
        s.recentEvents.splice(0, s.recentEvents.length - MAX_RECENT_EVENTS)
      }
      s.eventCount++
    }

    // 步数保护（合法参数下最坏 4000 拍，此为防御性检查）
    if (c > MAX_CYCLES) {
      s.stuck = `超过 ${MAX_CYCLES} 拍仍未完成，已停止（步数保护）`
      push('error', `步数保护触发：${s.stuck}`, '直线代码在本模型下必然终止（指令数与延迟均有上限）；该保护仅防御异常参数。')
      s.cycle = c
      return { state: s, events }
    }

    // ---- 发射（先于完成：lat=1 的指令在本拍发射并在本拍末完成） ----
    let issued = 0
    if (s.mode === 'superscalar') issued = issueSuperscalar(s, c, push)
    else issued = issueVliw(s, c, push)
    s.cycleIssue.push(issued)
    if (s.stuck) {
      push('error', s.stuck, '运行时错误：停止模拟，不用伪造结果继续执行。')
      s.cycle = c
      return { state: s, events }
    }

    // ---- 完成（endCycle === c：本拍末写回，次拍可用） ----
    let completed = 0
    for (let i = 0; i < s.program.length; i++) {
      const st = s.instrs[i]
      if (!st.issued || st.completed || st.endCycle !== c) continue
      st.completed = true
      st.completeCycle = c
      s.completedCount++
      completed++
      const ins = s.program[i]
      if (ins.dest !== null) {
        s.regs[ins.dest] = st.value ?? 0
        s.availCycle[ins.dest] = Math.max(s.availCycle[ins.dest], c + 1)
      }
      if (ins.op === 'sd') {
        const v = st.value ?? 0
        s.mem[st.addr!] = v
        s.memWrites.push({ cycle: c, addr: st.addr!, value: v })
        push('mem-write', `周期 ${c} 完成写事件：${ins.text}（mem[${st.addr}] ← F${ins.src2}=${v}）`,
          'S.D 使用发射时捕获的地址与存数值写入内存；访存保持保守程序顺序。')
      } else if (ins.op === 'ld') {
        push('complete', `周期 ${c} 完成：${ins.text} ⇒ F${ins.dest}=${st.value}（读取 mem[${st.addr}]）`,
          `L.D 的结果于本拍末写回，周期 ${c + 1} 起可被依赖指令使用；未写过的内存字初值为 1。`)
      } else {
        push('complete', `周期 ${c} 完成：${ins.text} ⇒ F${ins.dest}=${st.value}`,
          `结果于本拍末写回，周期 ${c + 1} 起可被依赖指令发射使用。`)
      }
      if (s.mode === 'vliw') {
        const b = s.bundles.find(bundle => bundle.members.includes(i))
        if (b && b.members.every((m) => s.instrs[m].completed)) {
          push('bundle-end', `周期 ${c} Bundle ${b.index} 全部完成（执行周期 ${b.startCycle}..${b.endCycle}）`,
            '本包最后一个操作完成；不同包可重叠执行。')
        }
      }
    }
    s.cycleComplete.push(completed)
    s.cycle = c

    // ---- 终态 ----
    if (s.completedCount === s.program.length && !s.doneAnnounced) {
      s.doneAnnounced = true
      push('halt', `全部 ${s.program.length} 条指令发射并完成：共 ${c} 拍，IPC=${(s.issuedCount / c).toFixed(3)}`,
        '模拟到达终态：所有指令均已发射并完成。')
    }
    return { state: s, events }
  },

  describeStep(state) {
    if (state.parseError) return `输入有误：${state.parseError}`
    if (state.course) return ` VLIW 第 ${state.cycle} 拍：已发射 ${state.issuedCount} 个操作，已写回 ${state.course.results}/${state.course.n} 个结果；${state.course.bundles} 拍发完，${state.course.drain} 拍排空。`
    if (state.stuck) return `步数保护：${state.stuck}`
    const issued = state.cycleIssue[state.cycle - 1] ?? 0
    const completed = state.cycleComplete[state.cycle - 1] ?? 0
    if (state.mode === 'vliw') {
      const next = state.vliwPending.length > 0
        ? `下一束 Bundle ${state.pcBundle}（最早周期 ${state.vliwNextStart}）`
        : '束已发完'
      return `周期 ${state.cycle}：发射 ${issued} 条 ｜ 完成 ${completed} 条 ｜ ${next}`
    }
    const next = state.pc < state.program.length ? `下一条 ${state.program[state.pc].text}` : '指令已发完'
    return `周期 ${state.cycle}：发射 ${issued} 条 ｜ 完成 ${completed} 条 ｜ ${next}`
  },

  metrics(state): MetricGroup[] {
    if (state.course) return courseMetrics(state.course)
    if (state.parseError) {
      return [{ title: '输入错误', metrics: [{ key: 'parseError', label: '错误', value: state.parseError }] }]
    }
    if (state.stuck) {
      return [{ title: '错误', metrics: [{ key: 'stuck', label: '步数保护', value: state.stuck }] }]
    }
    const total = state.cycle
    const ipc = total > 0 && state.issuedCount > 0 ? Number((state.issuedCount / total).toFixed(3)) : '—'
    const idle = state.cycleIssue.filter((v) => v === 0).length
    const bubble = total > 0 ? Number((idle / total).toFixed(3)) : 0
    const distParts: string[] = []
    for (let k = 0; k <= state.width; k++) {
      const cnt = state.cycleIssue.filter((v) => v === k).length
      if (cnt > 0) distParts.push(`${k}条:${cnt}拍`)
    }
    const perf: MetricGroup = {
      title: '性能（Performance）',
      metrics: [
        { key: 'cycles', label: '总周期 Cycles', value: total, unit: '拍' },
        { key: 'issued', label: '已发射指令 Issued', value: state.issuedCount },
        { key: 'completed', label: '已完成指令 Completed', value: state.completedCount },
        { key: 'ipc', label: 'IPC（发射数/总周期）', value: ipc, help: 'IPC = 已发射指令数 / 总周期；发射宽度上限为 W' },
        { key: 'width', label: '发射宽度上限 Issue Width', value: state.width },
        { key: 'idle', label: '空转拍（无发射）', value: idle, help: '整拍没有任何指令开始执行的周期数' },
        { key: 'bubble', label: '气泡率 Bubble Rate', value: bubble, help: '空转拍 / 总周期' },
        { key: 'dist', label: '逐拍发射分布', value: distParts.join('  ') || '—', help: '每拍发射条数的分布（0..W）' },
      ],
    }
    const modeMetric: Metric = state.mode === 'superscalar'
      ? { key: 'pc', label: '待发射指针 pc', value: state.pc < state.program.length ? `${state.pc}（${state.program[state.pc].text}）` : '已发完' }
      : { key: 'bundle', label: '下一束 Bundle', value: state.vliwPending.length > 0 ? `Bundle ${state.pcBundle}（最早周期 ${state.vliwNextStart}）` : '已发完' }
    const run: MetricGroup = {
      title: '运行状态（Run State）',
      metrics: [
        { key: 'mode', label: '执行模式', value: state.mode === 'superscalar' ? '超标量（动态发射）' : 'VLIW（静态打包）' },
        { key: 'units', label: '部件配置', value: `ALU×${state.aluUnits} / MUL×${state.mulUnits} / MEM×${state.memUnits}` },
        { key: 'lat', label: '延迟配置', value: `加 ${state.latAdd} / 乘 ${state.latMul} / 访存 ${state.latMem} 拍` },
        modeMetric,
        { key: 'raw', label: 'RAW 等待次数', value: state.rawStallCycles, help: '按程序序检查发射时遇"源未就绪"指令而停止的次数（含当拍已发射部分指令后其后的指令被阻塞）' },
        { key: 'struct', label: '结构等待次数', value: state.structStallCycles, help: '按程序序检查发射时遇"无空闲部件"指令而停止的次数' },
        { key: 'inflight', label: '执行中（已发未完）', value: state.issuedCount - state.completedCount },
        { key: 'sd', label: 'S.D 写事件数', value: state.memWrites.length },
      ],
    }
    if (state.mode === 'vliw') {
      const nb = state.bundles.length
      const avgLen = nb > 0 ? Number((state.bundles.reduce((a, b) => a + (b.endCycle - b.startCycle + 1), 0) / nb).toFixed(2)) : '—'
      run.metrics.push(
        { key: 'bundles', label: '束数 Bundles', value: nb, help: '根据相关与结构约束生成的合法指令包数' },
        { key: 'avglen', label: '平均束长（拍）', value: avgLen, help: '包内最慢操作的执行跨度；包之间可以重叠，不表示串行' },
      )
    }
    return [perf, run]
  },
}
