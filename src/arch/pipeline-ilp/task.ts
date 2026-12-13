export const LAB_ID = 'arch-pipeline-ilp'
export const LAB_TITLE = '程序怎样执行，又为何等待？'

export const MODES = [
  { id: 'pipeline', label: '五段流水线', topic: 'arch-pipeline' },
  { id: 'static', label: '静态调度', topic: 'arch-static-scheduling' },
  { id: 'scoreboard', label: '记分牌', topic: 'arch-scoreboard' },
  { id: 'tomasulo', label: 'Tomasulo', topic: 'arch-tomasulo' },
  { id: 'predictor', label: '分支预测', topic: 'arch-branch-pred' },
  { id: 'rob', label: 'ROB', topic: 'arch-rob' },
  { id: 'wide', label: '超标量 / VLIW', topic: 'arch-superscalar' },
  { id: 'vector', label: '向量处理', topic: 'arch-vector' },
] as const

export type Mode = typeof MODES[number]['id']
export type Machine = Exclude<Mode, 'predictor' | 'wide'> | 'superscalar' | 'vliw'
export type Task = { values: number[]; increment: number; recurrence: boolean }
export type Action = 'load' | 'add' | 'store'
export type Anchor = { element: number; action: Action }
export const ACTIONS = [
  { id: 'load', label: '读值', short: '读' },
  { id: 'add', label: '计算', short: '算' },
  { id: 'store', label: '写回', short: '写' },
] as const

export const DEFAULT_TASK: Task = { values: [2, 5, 8, 11], increment: 3, recurrence: false }

export function expectedOutput(task: Task): number[] {
  let sum = 0
  return task.values.map(value => task.recurrence ? (sum += value) : value + task.increment)
}

export type PlanOp = Anchor & { text: string }

function advanceLoads(plan: PlanOp[], advance: number, pairs: boolean): PlanOp[] {
  for (let at = 3; at < plan.length; at += 6) {
    const distance = at === 3 ? advance : pairs ? 2 : 0
    if (!distance) continue
    const [load] = plan.splice(at, 1)
    plan.splice(at - distance, 0, load)
  }
  return plan
}

export function scalarPlan(task: Task, advance = 0, pairs = false): PlanOp[] {
  const plan = task.values.flatMap((_, i): PlanOp[] => {
    const reg = '$' + (i + 1)
    return [
      { element: i, action: 'load', text: `lw ${reg},${i}($0)` },
      { element: i, action: 'add', text: task.recurrence ? `add $8,$8,${reg}` : `addi ${reg},${reg},${task.increment}` },
      { element: i, action: 'store', text: `sw ${task.recurrence ? '$8' : reg},${i}($0)` },
    ]
  })
  return advanceLoads(plan, advance, pairs)
}

export function floatPlan(task: Task, rename: boolean, base: 'F0' | 'R0', pairs = false): PlanOp[] {
  const plan = task.values.flatMap((_, i): PlanOp[] => {
    const reg = 'F' + (rename ? i + 1 : 6)
    const dest = task.recurrence ? 'F10' : reg
    return [
      { element: i, action: 'load', text: `l.d ${reg},${i}(${base})` },
      { element: i, action: 'add', text: `add.d ${dest},${reg},F10` },
      { element: i, action: 'store', text: `s.d ${dest},${i}(${base})` },
    ]
  })
  return pairs ? advanceLoads(plan, 2, true) : plan
}

export function anchorLabel(anchor: Anchor): string {
  return `A[${anchor.element + 1}] ${ACTIONS.find(action => action.id === anchor.action)?.label}`
}

export function sameAnchor(a: Anchor, b: Anchor): boolean {
  return a.element === b.element && a.action === b.action
}
