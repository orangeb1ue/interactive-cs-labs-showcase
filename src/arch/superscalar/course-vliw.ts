import type { MetricGroup, ParamSpec, ParamValues, SimEvent } from '../../core/types'

export const COURSE_PARAMS: ParamSpec[] = [
  { key: 'courseN', type: 'number', label: '循环展开次数 n', default: 15, min: 1, max: 60, integer: true, group: 'VLIW', help: '仅 VLIW 模式生效。每次迭代：Load → Add → Store；展开后共用一次指针更新与一次分支。' },
  { key: 'courseSlots', type: 'select', label: '固定槽位配置', default: '3/3/2', group: 'VLIW', options: [{ value: '3/3/2', label: '3 访存 + 3 浮点 + 2 整数/分支' }, { value: '2/2/1', label: '2 访存 + 2 浮点 + 1 整数/分支' }], help: '模式固定 Load→Add 间隔 2 拍、Add→Store 间隔 3 拍，各部件可流水。通用模式的宽度、延迟、程序文本不参与此模式。' },
]

export type CourseOpKind = 'load' | 'add' | 'store' | 'pointer' | 'branch'
export interface CourseOp {
  kind: CourseOpKind
  iteration: number | null
  cycle: number
  end: number
  slot: number
  text: string
  address?: number
  offset?: number
  dest?: string
  source?: string
  value: number | null
  issued: boolean
  completed: boolean
}
export interface CoursePlan {
  n: number
  profile: string
  memSlots: number
  fpSlots: number
  intSlots: number
  width: number
  bundles: number
  drain: number
  lowerBound: number
  ops: CourseOp[]
}
export interface CourseVliwState extends CoursePlan {
  cycle: number
  regs: Record<string, number>
  mem: Record<number, number>
  initialMem: Record<number, number>
  results: number
  semanticOk: boolean | null
}

// These are symbolic compiler temporaries,
// not a claim that a real MIPS register file extends past F31.
export const loadReg = (i: number) => `F${i === 0 ? 0 : 4 * i + 2}`
export const addReg = (i: number) => `F${4 * i + 4}`

/** List scheduling of independent chains, with a shared load/store slot budget.
 * All loads are issued as early as possible; ready stores use remaining slots.
 * Both supported profiles have equal memory and FP widths, so adds can follow
 * their loads exactly two cycles later. No modulo / inter-block scheduling.
 */
export function buildCoursePlan(n: number, profile = '3/3/2'): CoursePlan {
  if (!Number.isInteger(n) || n < 1 || n > 60) throw new Error('循环展开次数 n 必须是 1..60 的整数')
  if (profile !== '3/3/2' && profile !== '2/2/1') throw new Error('未知槽位配置')
  const [memSlots, fpSlots, intSlots] = profile.split('/').map(Number)
  const width = memSlots + fpSlots + intSlots
  const ops: CourseOp[] = []
  const loads: number[] = [], adds: number[] = []
  const updateCycle = Math.ceil(n / memSlots)
  const push = (op: Omit<CourseOp, 'issued' | 'completed' | 'value'>) => ops.push({ ...op, issued: false, completed: false, value: null })
  let loaded = 0, added = 0, stored = 0, c = 0
  while (stored < n) {
    c++
    let slot = 0
    while (loaded < n && slot < memSlots) {
      const i = loaded++
      loads[i] = c
      push({ kind: 'load', iteration: i, cycle: c, end: c + 1, slot: slot++, text: `L.D ${loadReg(i)},${-8 * i}(R1)`, address: 8 * (n - i), offset: -8 * i, dest: loadReg(i) })
    }
    while (stored < added && adds[stored] + 3 <= c && slot < memSlots) {
      const i = stored++, offset = -8 * i + (c > updateCycle ? 8 * n : 0)
      push({ kind: 'store', iteration: i, cycle: c, end: c + 1, slot: slot++, text: `S.D ${addReg(i)},${offset}(R1)`, address: 8 * (n - i), offset, source: addReg(i) })
    }
    let fp = 0
    while (added < loaded && loads[added] + 2 <= c && fp < fpSlots) {
      const i = added++
      adds[i] = c
      push({ kind: 'add', iteration: i, cycle: c, end: c + 2, slot: memSlots + fp++, text: `ADD.D ${addReg(i)},${loadReg(i)},F2`, dest: addReg(i), source: loadReg(i) })
    }
  }
  push({ kind: 'pointer', iteration: null, cycle: updateCycle, end: updateCycle, slot: memSlots + fpSlots, text: `DADDUI R1,R1,#-${8 * n}`, dest: 'R1' })
  push({ kind: 'branch', iteration: null, cycle: c, end: c, slot: memSlots + fpSlots, text: 'BNE R1,R2,Loop' })
  ops.sort((a, b) => a.cycle - b.cycle || a.slot - b.slot)
  return { n, profile, memSlots, fpSlots, intSlots, width, bundles: c, drain: Math.max(...ops.map(o => o.end)), lowerBound: Math.max(Math.ceil(2 * n / memSlots), Math.ceil(n / memSlots) + 5), ops }
}

export function initCourse(params: ParamValues, input?: { values: readonly number[]; increment: number }): CourseVliwState {
  const plan = buildCoursePlan(Number(params.courseN ?? 15), String(params.courseSlots ?? '3/3/2'))
  const mem = Object.fromEntries(Array.from({ length: plan.n }, (_, i) => [8 * (plan.n - i), input?.values[i] ?? i + 1]))
  return { ...plan, cycle: 0, regs: { F2: input?.increment ?? 3, R1: 8 * plan.n, R2: 0 }, mem, initialMem: { ...mem }, results: 0, semanticOk: null }
}

export function stepCourse(h: CourseVliwState): SimEvent[] {
  if (h.cycle >= h.drain) return []
  const c = ++h.cycle, events: SimEvent[] = []
  // All operands in a bundle read the old register state; writes occur at end.
  for (const o of h.ops.filter(o => o.cycle === c)) {
    o.issued = true
    if (o.kind === 'load' || o.kind === 'store') o.address = h.regs.R1 + o.offset!
    if (o.kind === 'load') o.value = h.mem[o.address!]
    if (o.kind === 'add') o.value = h.regs[o.source!] + h.regs.F2
    if (o.kind === 'store') o.value = h.regs[o.source!]
    if (o.kind === 'pointer') o.value = h.regs.R1 - 8 * h.n
    if (o.kind === 'branch') o.value = Number(h.regs.R1 !== h.regs.R2)
    events.push({ t: c, kind: 'bundle-issue', message: `槽 ${o.slot + 1}：${o.text}`, explanation: o.iteration === null ? '循环控制操作；同束读取拍初值。' : `展开迭代 ${o.iteration + 1}；第 ${o.end} 拍末完成。` })
  }
  for (const o of h.ops.filter(o => o.end === c)) {
    o.completed = true
    if (o.dest) h.regs[o.dest] = o.value!
    if (o.kind === 'store') { h.mem[o.address!] = o.value!; h.results++ }
  }
  if (c === h.drain) {
    h.semanticOk = h.regs.R1 === 0 && Object.entries(h.initialMem).every(([a, value]) => h.mem[Number(a)] === value + h.regs.F2)
    events.push({ t: c, kind: 'verified', message: `全部排空：${h.results} 个结果；与逐元素 M[a] + F2 对照${h.semanticOk ? '一致' : '不一致'}。` })
  }
  return events
}

export const courseUtilization = (p: CoursePlan) => p.ops.length / (p.width * p.bundles)
export function courseScan(profile: string) {
  return Array.from({ length: 60 }, (_, i) => {
    const p = buildCoursePlan(i + 1, profile)
    return { n: p.n, cycles: p.bundles, operations: p.ops.length, utilization: courseUtilization(p), registers: 2 * p.n + 1 }
  })
}

export function courseSummary(h: CourseVliwState): string[] {
  return [
    ` VLIW：n=${h.n}，${h.profile} 固定槽；${h.bundles} 个指令字（调度拍数），${h.drain} 拍排空。`,
    `${h.ops.length}=3×${h.n}+2 个有效操作，${h.n} 个向量结果；槽位利用率 ${h.ops.length}/(${h.bundles}×${h.width})=${(100 * courseUtilization(h)).toFixed(2)}%。`,
    `按每迭代两份临时寄存器且不复用：${2 * h.n + 1} 个浮点寄存器（含 F2），另有 R1/R2 两个整数寄存器。`,
    `实际已写回 ${h.results} 个结果；语义校验${h.semanticOk === null ? '尚未完成' : h.semanticOk ? '通过' : '失败'}。调度利用率不把尾部排空拍加入分母。`,
  ]
}

export function courseMetrics(h: CourseVliwState): MetricGroup[] {
  return [{ title: ' VLIW · 调度计划', metrics: [
    { key: 'bundles', label: '指令字 / 调度拍数', value: h.bundles },
    { key: 'operations', label: '有效操作数', value: h.ops.length },
    { key: 'utilization', label: '槽位利用率', value: `${(100 * courseUtilization(h)).toFixed(2)}%` },
    { key: 'fp-registers', label: '浮点寄存器（不复用）', value: 2 * h.n + 1 },
  ] }, { title: '实际执行', metrics: [
    { key: 'cycle', label: '当前周期', value: h.cycle },
    { key: 'drain', label: '完全排空周期', value: h.drain },
    { key: 'results', label: '已写回向量结果', value: h.results },
    { key: 'semantic', label: '顺序语义对照', value: h.semanticOk === null ? '待完成' : h.semanticOk ? '通过' : '失败' },
  ] }]
}
