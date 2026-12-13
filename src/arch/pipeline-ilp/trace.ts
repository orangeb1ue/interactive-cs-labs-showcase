import { t as tr } from '../../language'
import { createRng } from '../../core/rng'
import { defaultParams, type ParamValues, type SimEvent, type Simulator } from '../../core/types'
import { pipelineSimulator } from '../pipeline/engine'
import { scoreboardSimulator, markAt } from '../scoreboard/engine'
import { tomasuloSimulator } from '../tomasulo/engine'
import { PARAM_SPECS as SUPER_PARAMS, superscalarSimulator } from '../superscalar/engine'
import { initCourse, stepCourse } from '../superscalar/course-vliw'
import { vectorSimulator } from '../vector/engine'
import { robSimulator } from '../rob/engine'
import { ACTIONS, expectedOutput, floatPlan, scalarPlan, type Action, type Anchor, type Machine, type PlanOp, type Task } from './task'

export type Prediction = 'static-taken' | 'static-not-taken' | 'one-bit' | 'two-bit'
export const PREDICTORS: { value: Prediction; label: string }[] = [
  { value: 'two-bit', label: tr('两位饱和计数器', 'Two-bit saturating counter') },
  { value: 'one-bit', label: tr('一位计数器', 'One-bit predictor') },
  { value: 'static-taken', label: tr('总是预测跳转', 'Always taken') },
  { value: 'static-not-taken', label: tr('总是预测不跳转', 'Always not taken') },
]

export interface Settings {
  forwarding: boolean
  advance: number
  pairs: boolean
  rename: boolean
  width: number
  widePairs: boolean
  slots: '2/2/1' | '3/3/2'
  chaining: boolean
  lanes: number
  startup: number
  predict: Prediction
  branchLatency: number
}

export const DEFAULT_SETTINGS: Settings = {
  forwarding: true, advance: 0, pairs: false, rename: false, width: 2, widePairs: true, slots: '2/2/1',
  chaining: true, lanes: 1, startup: 3, predict: 'two-bit', branchLatency: 12,
}

type Tone = 'fetch' | 'work' | 'memory' | 'result' | 'wait' | 'cancel'
export type Cell = { label: string; tone: Tone; detail?: string; anchors?: Anchor[] }
export type Row = { id: string; text: string; anchor?: Anchor; branch?: number; cells: Record<number, Cell>; empty?: Record<number, string> }
export type Point = Anchor & { cycle: number; value: number | null; boundary: string }
export type Run = {
  machine: Machine
  task: Task
  settings: Settings
  cycles: number
  rows: Row[]
  points: Point[]
  output: number[]
  ok: boolean
  error: string | null
  events: SimEvent[][]
  note: string
  summary?: string
  exit?: { cycle: number; boundary: string }
}

function execute<S extends { cycle: number }>(
  simulator: Simulator<S>, params: ParamValues, setup: (state: S) => void,
) {
  const rng = createRng(42)
  let state = simulator.initState(params, rng)
  setup(state)
  const frames: S[] = [state]
  const events: SimEvent[][] = [[]]
  for (let step = 0; !simulator.isDone(state) && step < 500; step++) {
    const outcome = simulator.step(state, params, rng)
    state = outcome.state
    frames[state.cycle] = state
    events[state.cycle] = [...(events[state.cycle] ?? []), ...outcome.events]
  }
  return { state, frames, events, exceeded: !simulator.isDone(state) }
}

type Simulation = Omit<Run, 'machine' | 'task' | 'settings' | 'ok'>

function rowFor(id: number, text: string, anchor?: Anchor): Row {
  return { id: String(id), text, anchor, cells: {} }
}

function mark(row: Row, cycle: number | null, label: string, tone: Tone, detail?: string) {
  if (!cycle) return
  const before = row.cells[cycle]
  row.cells[cycle] = before
    ? { label: before.label + '·' + label, tone, detail: [before.detail, detail].filter(Boolean).join('；') }
    : { label, tone, detail }
}

function fill(row: Row, start: number | null, end: number | null, label: string, tone: Tone, detail?: string) {
  if (start === null || end === null) return
  for (let c = start; c <= end; c++) mark(row, c, label, tone, detail)
}

function point(points: Point[], anchor: Anchor | undefined, cycle: number | null, value: number | null, boundary: string) {
  if (anchor && cycle) points.push({ element: anchor.element, action: anchor.action, cycle, value, boundary })
}

function runPipeline(task: Task, settings: Settings, reordered: boolean): Simulation {
  const plan = scalarPlan(task, reordered ? settings.advance : 0, reordered && settings.pairs)
  const { state, frames, events, exceeded } = execute(pipelineSimulator, {
    programText: plan.map(op => op.text).join('\n'), forwarding: settings.forwarding,
  }, s => s.mem.splice(0, task.values.length, ...task.values))
  const points: Point[] = []
  const kinds = { IF: ['取指', 'fetch'], ID: ['译码 / 读寄存器', 'fetch'], EX: ['执行 / 算地址', 'work'],
    MEM: ['访存阶段', 'memory'], WB: ['写回阶段', 'result'], stall: ['等待源寄存器', 'wait'], flush: ['冲刷', 'cancel'] } as const
  const rows = state.rows.map(entry => {
    const op = plan[entry.index]
    const row = rowFor(entry.seq, entry.text, op)
    for (const { c, k } of entry.marks) {
      const [description, tone] = kinds[k]
      if (k === 'stall') {
        const register = op.action === 'add' && !task.recurrence ? op.element + 1 : undefined
        mark(row, c, '停', tone, register === undefined ? '发生互锁：等待读到源值或旁路可用。' :
          `等待 lw 产生 $${register}。开启转发时，紧随 lw 的消费者仍需让过 MEM 读值拍。`)
        continue
      }
      const relevant = k === 'EX' ? events[c]?.filter(event => event.kind === 'forward') ?? [] : []
      mark(row, c, k, tone, relevant.map(event => event.message).join('；') || description)
      const frame = frames[c]
      if (op.action === 'load' && k === 'MEM') point(points, op, c, frame.memWb?.memData ?? null, 'MEM 读出')
      if (op.action === 'add' && k === 'EX') point(points, op, c, frame.exMem?.aluResult ?? null, 'EX 算完')
      if (op.action === 'store' && k === 'MEM') point(points, op, c, frame.mem[op.element], 'MEM 写内存')
    }
    return row
  })
  return {
    rows, points, events, cycles: state.cycle, output: task.values.map((_, i) => state.mem[i]),
    error: state.parseError ?? state.runtimeError ?? (exceeded ? '超出追踪上限' : null),
    note: '循环体摊成固定地址指令，以同一五段机器核对排法。访存读写在 MEM，算术结果在 EX 末产生。',
    summary: `数据停顿 ${state.stallCycles} 拍 · 转发 ${state.forwardCount} 次`,
  }
}

function runScoreboard(task: Task, s: Settings, plan: PlanOp[]): Simulation {
  const { state, frames, events, exceeded } = execute(scoreboardSimulator, {
    programText: plan.map(op => op.text).join('\n'), addUnits: 2, memUnits: 2, memLat: 2,
  }, frame => {
    frame.mem.splice(0, task.values.length, ...task.values)
    frame.regsF[10] = task.recurrence ? 0 : task.increment
  })
  const points: Point[] = []
  const rows = state.rows.map(entry => {
    const op = plan[entry.index]
    const row = rowFor(entry.index, entry.text, op)
    const kinds = { issue: ['发', 'fetch', '发射占用部件，检查结构与 WAW'], wait: ['等', 'wait', '等待源操作数或访存顺序'],
      read: ['读', 'fetch', '读取已就绪的源操作数'], exec: ['执', 'work', '功能部件执行'],
      defer: ['WAR', 'wait', '更老指令还没读走旧值，推迟写回'], write: ['写', 'result', '写回寄存器或内存'] } as const
    for (let c = 1; c <= state.cycle; c++) {
      const kind = markAt(entry, c)
      if (!kind) continue
      const [label, tone, detail] = kinds[kind]
      mark(row, c, label, tone, detail)
    }
    const end = entry.execEnd
    if (end !== null && op.action !== 'store') {
      const unit = frames[end].units.find(unit => unit.seq === entry.index)
      point(points, op, end, unit?.result ?? null, op.action === 'load' ? '访存执行完成' : '部件算完')
    }
    if (entry.write !== null && op.action === 'store') {
      point(points, op, entry.write, frames[entry.write].mem[op.element], '记分牌允许写内存')
    }
    return row
  })
  return {
    rows, points, events, cycles: state.cycle, output: task.values.map((_, i) => state.mem[i]),
    error: state.parseError ?? state.runtimeError ?? (exceeded ? '超出追踪上限' : null),
    note: `顺序发射、就绪后读操作数。当前${s.rename ? '逐元素使用独立寄存器' : '复用 F6'}。`,
    summary: `WAW 发射阻塞 ${state.issueStallWaw} 拍 · WAR 写回延后 ${state.warDeferralCycles} 拍`,
  }
}

function runTomasulo(task: Task, settings: Settings, plan: PlanOp[]): Simulation {
  const { state, frames, events, exceeded } = execute(tomasuloSimulator, {
    programText: plan.map(op => op.text).join('\n'), addLat: 2, loadLat: 2, storeLat: 2,
  }, frame => {
    frame.mem.splice(0, task.values.length, ...task.values)
    frame.regsF[10] = task.recurrence ? 0 : task.increment
  })
  const points: Point[] = []
  const rows = state.rows.map(entry => {
    const op = plan[entry.index]
    const row = rowFor(entry.seq, entry.text, op)
    mark(row, entry.issue, '发', 'fetch', '分配 ' + entry.tag + (entry.waitedTags.length ? '，等待 ' + entry.waitedTags.join('、') : '，操作数已就绪'))
    fill(row, entry.issue + 1, entry.execStart === null ? null : entry.execStart - 1, '等', 'wait', '等待操作数、访存顺序或部件')
    fill(row, entry.execStart, entry.execEnd, '执', 'work', '功能部件执行')
    for (const cycle of new Set(entry.capturedAt)) mark(row, cycle, '收', 'fetch', entry.tag + ' 捕获 CDB 操作数')
    mark(row, entry.write, 'CDB', 'result', entry.tag + ' 广播，唤醒等待该标签的指令')
    mark(row, entry.memWrite, '写', 'result', 'Store 完成并写内存')
    if (op.action === 'store' && entry.memWrite !== null) {
      point(points, op, entry.memWrite, frames[entry.memWrite].mem[op.element], 'Store 写内存')
    } else if (entry.execEnd !== null) {
      const station = Object.values(frames[entry.execEnd].stations).flat().find(station => station?.seq === entry.seq)
      point(points, op, entry.execEnd, station?.result ?? null, op.action === 'load' ? '访存执行完成，随后广播' : '部件算完，随后广播')
    }
    return row
  })
  return {
    rows, points, events, cycles: state.cycle, output: task.values.map((_, i) => state.mem[i]),
    error: state.parseError ?? state.runtimeError ?? (exceeded ? '超出追踪上限' : null),
    note: `保留站以生产者标签跟踪源值，CDB 广播交接。当前${settings.rename ? '逐元素使用独立寄存器' : '复用 F6'}。`,
    summary: `CDB 被等待者捕获 ${state.captureCount} 次`,
  }
}

function runSuperscalar(task: Task, s: Settings): Simulation {
  const plan = floatPlan(task, true, 'F0', s.widePairs)
  const { state, frames, events, exceeded } = execute(superscalarSimulator, {
    ...defaultParams(SUPER_PARAMS), programText: plan.map(op => op.text).join('\n'), width: s.width, memUnits: 2,
  }, frame => {
    task.values.forEach((value, i) => { frame.mem[i] = value })
    frame.regs[10] = task.recurrence ? 0 : task.increment
  })
  const points: Point[] = []
  const rows = state.instrs.map((instr, index) => {
    const op = plan[index]
    const row = rowFor(index, state.program[index].text, op)
    mark(row, instr.issueCycle, '发', 'fetch', '本拍源就绪且有空闲部件，按程序序发射')
    fill(row, instr.issueCycle + 1, instr.completeCycle - 1, '执', 'work')
    mark(row, instr.completeCycle, op.action === 'store' ? '写' : '完', 'result', op.action === 'store' ? '执行结束并写内存' : '本拍末产出，下一拍可用')
    point(points, op, instr.completeCycle, instr.value, op.action === 'store' ? '执行结束写内存' : '执行完成')
    return row
  })
  for (let c = 1; c <= state.cycle; c++) {
    const wait = events[c].find(event => ['wait', 'waw', 'memory-wait', 'structural'].includes(event.kind))
    const blocked = rows[frames[c].pc]
    if (wait && blocked) mark(blocked, c, '等', 'wait', wait.message + '。' + (wait.explanation ?? ''))
  }
  return {
    rows, points, events, cycles: state.cycle, output: task.values.map((_, i) => state.mem[i]),
    error: state.parseError ?? state.stuck ?? (exceeded ? '超出追踪上限' : null),
    note: `硬件每拍按序检查就绪，最多发射 ${s.width} 条，队首遇到相关就停止扫描。`,
    summary: `发射峰值 ${Math.max(0, ...state.cycleIssue)} 条/拍 · RAW 阻塞 ${state.rawStallCycles} 拍`,
  }
}

function runVliw(task: Task, s: Settings): Simulation {
  const course = initCourse({ courseN: task.values.length, courseSlots: s.slots }, task)
  const events: SimEvent[][] = [[]]
  while (course.cycle < course.drain) {
    events[course.cycle + 1] = stepCourse(course)
  }
  const rows = Array.from({ length: course.width }, (_, slot) => rowFor(slot,
    slot < course.memSlots ? '访存槽 ' + (slot + 1) : slot < course.memSlots + course.fpSlots
      ? '浮点槽 ' + (slot - course.memSlots + 1) : '整数槽 ' + (slot - course.memSlots - course.fpSlots + 1)))
  const points: Point[] = []
  const exit = course.ops.find(op => op.kind === 'branch')
  for (const op of course.ops) {
    const action = op.kind === 'branch' || op.kind === 'pointer' ? undefined : op.kind
    const anchor = action && op.iteration !== null ? { element: op.iteration, action } : undefined
    rows[op.slot].cells[op.cycle] = {
      label: op.kind === 'pointer' ? 'R1' : op.kind === 'branch' ? 'BNE' : ACTIONS.find(action => action.id === op.kind)?.short + String(op.iteration! + 1),
      tone: op.kind === 'load' || op.kind === 'store' ? 'memory' : 'work',
      detail: `${op.text}；静态计划在第 ${op.end} 拍末完成`,
      anchors: anchor ? [anchor] : undefined,
    }
    const boundary = op.kind === 'load' ? '槽中采样，访存结果于拍末可用' : op.kind === 'store' ? '访存槽操作完成，写内存' : '浮点槽操作完成'
    point(points, anchor, op.end, op.value, boundary)
  }
  for (let slot = 0; slot < rows.length; slot++) {
    const row = rows[slot]
    row.empty = {}
    for (let c = 1; c <= course.bundles; c++) {
      if (row.cells[c]) continue
      const future = course.ops.find(op => op.cycle > c && (slot < course.memSlots ? op.kind === 'load' || op.kind === 'store' :
        slot < course.memSlots + course.fpSlots ? op.kind === 'add' : op.kind === 'pointer' || op.kind === 'branch'))
      const producer = future?.kind === 'add' || future?.kind === 'store' ? course.ops.find(op =>
        op.iteration === future.iteration && op.kind === (future.kind === 'add' ? 'load' : 'add')) : undefined
      row.empty[c] = producer && producer.end >= c
        ? `后续 ${future!.text} 要等 ${producer.text} 第 ${producer.end} 拍末产出；当前这条槽没有可排入的操作。`
        : future ? `该槽未分配操作。下一条同类操作 ${future.text} 排在第 ${future.cycle} 束。` : '该资源没有尚待发射的操作。'
    }
  }
  return {
    rows, points, events, cycles: course.cycle, output: task.values.map((_, i) => course.mem[8 * (course.n - i)]),
    error: course.semanticOk ? null : '固定槽计划未通过语义校验',
    exit: exit ? { cycle: exit.end, boundary: '整个展开块共用一条 BNE' } : undefined,
    note: '每列一个指令束，行是固定资源槽。所有元素共用一条块末分支。',
    summary: `实际占用 ${course.ops.length}/${course.width * course.bundles} 个槽 · 第 ${course.bundles} 拍发完`,
  }
}

const VECTOR_ACTIONS: Action[] = ['load', 'add', 'store']
export const VECTOR_PROGRAM = 'LV V1,(R0)\nADDV V2,V1,V0\nSV (R0),V2'

function runVector(task: Task, s: Settings): Simulation {
  const { state, events, exceeded } = execute(vectorSimulator, {
    programText: VECTOR_PROGRAM, vlr: task.values.length, chaining: s.chaining, lanes: s.lanes,
    loadStart: s.startup, addStart: s.startup, storeStart: s.startup,
  }, frame => {
    frame.mem.splice(0, task.values.length, ...task.values)
    frame.vregs[0].values.fill(task.increment)
  })
  const points: Point[] = []
  const rows = state.rows.map((entry, index) => {
    const action = VECTOR_ACTIONS[index]
    const row = rowFor(entry.seq, entry.text)
    const boundary = index === 0 ? '该元素从内存读出' : index === 1 ? '该元素的向量加法完成' : '该元素写入内存'
    fill(row, entry.start, entry.end, '·', 'work', '该向量功能部件被占用')
    if (entry.start !== null) row.cells[entry.start] = { label: '启', tone: 'fetch', detail: entry.chainedStart ? '通过链接与较老的向量指令重叠启动' : '开始占用功能部件' }
    entry.completionAt.forEach((cycle, element) => {
      if (cycle === null) return
      const anchor = { element, action }
      const done = row.cells[cycle]?.anchors ?? []
      const anchors = [...done, anchor]
      row.cells[cycle] = { label: anchors.map(a => a.element + 1).join('·'), tone: 'result', anchors, detail: boundary + '（格内数字为元素编号）' }
      const value = index === 2 ? state.mem[element] : state.vregs[index + 1].values[element]
      point(points, anchor, cycle, value, boundary)
    })
    return row
  })
  return {
    rows, points, events, cycles: state.cycle, output: task.values.map((_, i) => state.mem[i]),
    error: state.parseError ?? state.limitError ?? (exceeded ? '超出追踪上限' : null),
    note: `一行一条向量指令；格内数字是当拍产出的元素。当前每部件启动延迟 ${s.startup} 拍、${s.lanes} 条通道，链接${s.chaining ? '开启' : '关闭'}。程序中没有标量循环分支。`,
  }
}

export function simulateRob(task: Task, settings: Settings) {
  const calculate = task.recurrence ? 'add $8,$8,$1' : `addi $1,$1,${task.increment}`
  const programText = [
    `addi $4,$0,${task.values.length}`,
    'loop: sw $2,63($0)',
    'lw $1,0($2)',
    calculate,
    `sw ${task.recurrence ? '$8' : '$1'},0($2)`,
    'addi $2,$2,1',
    'lw $7,63($0)',
    'addi $7,$7,1',
    'bne $7,$4,loop',
  ].join('\n')
  const run = execute(robSimulator, {
    programText, robSize: 12, predictMode: settings.predict, branchLat: settings.branchLatency,
  }, frame => {
    frame.mem.splice(0, task.values.length, ...task.values)
    frame.mem[63] = -1
  })
  const branches = run.state.entries.filter(entry => entry.actualTaken !== null && entry.commitCycle !== null)
  return { ...run, branches }
}

function runRob(task: Task, s: Settings): Simulation {
  const { state, branches, events, exceeded } = simulateRob(task, s)
  const exit = branches.find(entry => entry.actualTaken === false)
  const points: Point[] = []
  let element = 0
  const rows = state.entries.map(entry => {
    const action: Action | undefined = entry.index === 2 ? 'load' : entry.index === 3 ? 'add' : entry.index === 4 ? 'store' : undefined
    const anchor = action && entry.commitCycle !== null ? { element, action } : undefined
    const row = rowFor(entry.seq, entry.text + (entry.index === 1 ? '  · 观察字' : ''), anchor)
    const visit = branches.indexOf(entry)
    if (visit >= 0) {
      row.branch = visit
      element++
    }
    mark(row, entry.issueCycle, '发', 'fetch', `分配 ROB #${entry.seq}`)
    fill(row, entry.issueCycle + 1, entry.execStart === null ? null : entry.execStart - 1, '等', 'wait', '等待源值、访存顺序或部件')
    fill(row, entry.execStart, entry.execEnd, '执', 'work')
    mark(row, entry.completeCycle, '完', 'result', '结果已进入 ROB')
    mark(row, entry.resolvedCycle, '判', 'memory', `预测 ${entry.predictedTaken ? 'T' : 'N'}，实际 ${entry.actualTaken ? 'T' : 'N'}`)
    mark(row, entry.commitCycle, '提', 'result', entry.op === 'sw' ? '到达 ROB 头并提交，写入内存' : '到达 ROB 头并提交')
    mark(row, entry.squashCycle, '撤', 'cancel', '错误路径，撤销这个年轻条目')
    point(points, anchor, action === 'store' ? entry.commitCycle : entry.completeCycle, entry.value,
      action === 'store' ? '按序提交，写内存' : action === 'load' ? 'Load 完成，值进入 ROB' : '算完，值进入 ROB')
    return row
  })
  return {
    rows, points, events, cycles: state.cycle, output: task.values.map((_, i) => state.mem[i]),
    error: state.parseError ?? state.runtimeError ?? (exceeded ? '超出追踪上限' : null),
    exit: exit?.resolvedCycle ? { cycle: exit.resolvedCycle, boundary: '最后一轮 BNE 解析' } : undefined,
    note: '实际执行回跳。每轮开头写观察字 mem[63]，末尾读回并用它判断出口。',
    summary: `误预测 ${state.mispredictCount} 次 · 作废 ${state.squashedCount} 条`,
  }
}

export function runTask(machine: Machine, task: Task, settings: Settings): Run {
  if (task.recurrence && (machine === 'vliw' || machine === 'vector')) {
    return { machine, task, settings, cycles: 0, rows: [], points: [], output: [], ok: false,
      note: '', error: '当前模型的程序表示要求各元素独立。', events: [[]] }
  }
  let trace: Simulation
  switch (machine) {
    case 'pipeline': case 'static': trace = runPipeline(task, settings, machine === 'static'); break
    case 'scoreboard': trace = runScoreboard(task, settings, floatPlan(task, settings.rename, 'R0')); break
    case 'tomasulo': trace = runTomasulo(task, settings, floatPlan(task, settings.rename, 'R0')); break
    case 'superscalar': trace = runSuperscalar(task, settings); break
    case 'vliw': trace = runVliw(task, settings); break
    case 'vector': trace = runVector(task, settings); break
    case 'rob': trace = runRob(task, settings); break
  }
  const expected = expectedOutput(task)
  return { ...trace, machine, task, settings, ok: !trace.error && trace.output.length === expected.length && trace.output.every((value, i) => value === expected[i]) }
}
