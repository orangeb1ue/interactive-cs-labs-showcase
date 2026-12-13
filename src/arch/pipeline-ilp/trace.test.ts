import { describe, expect, it } from 'vitest'
import { DEFAULT_TASK, expectedOutput, type Machine } from './task'
import { DEFAULT_SETTINGS, runTask, simulateRob } from './trace'

describe('同一循环的跨机器证据', () => {
  const machines: Machine[] = ['pipeline', 'static', 'scoreboard', 'tomasulo', 'rob', 'superscalar', 'vliw', 'vector']

  it.each(machines)('%s 用自定义输入验证每个读、算、写锚点', machine => {
    const task = { ...DEFAULT_TASK, values: [8, 0, 13, -2, 1, 7], increment: -4 }
    const run = runTask(machine, task, DEFAULT_SETTINGS)
    expect(run.error).toBeNull()
    expect(run.output).toEqual(expectedOutput(task))
    expect(run.points).toHaveLength(3 * task.values.length)
    for (const point of run.points) {
      expect(point.value).toBe(point.action === 'load' ? task.values[point.element] : run.output[point.element])
    }
  })

  it('重排让后一元素提前，递推仍保留循环携带依赖', () => {
    const original = runTask('pipeline', DEFAULT_TASK, DEFAULT_SETTINGS)
    const rewritten = runTask('static', DEFAULT_TASK, { ...DEFAULT_SETTINGS, advance: 2, pairs: true })
    const load = (run: typeof original) => run.points.find(p => p.element === 1 && p.action === 'load')?.cycle
    expect(load(rewritten)).toBeLessThan(load(original)!)
    expect(rewritten.cycles).toBeLessThan(original.cycles)
    const task = { ...DEFAULT_TASK, recurrence: true }
    for (const machine of machines.filter(m => m !== 'vector' && m !== 'vliw')) {
      const run = runTask(machine, task, { ...DEFAULT_SETTINGS, advance: 2, pairs: true })
      expect(run.output, machine).toEqual([2, 7, 15, 26])
      const adds = run.points.filter(p => p.action === 'add').sort((a, b) => a.element - b.element)
      expect(adds.slice(1).every((p, i) => p.cycle > adds[i].cycle), machine).toBe(true)
    }
  })

  it('加宽发射需要队首同时出现就绪指令', () => {
    const single = runTask('superscalar', DEFAULT_TASK, { ...DEFAULT_SETTINGS, width: 1 })
    const dual = runTask('superscalar', DEFAULT_TASK, { ...DEFAULT_SETTINGS, width: 2 })
    const original = runTask('superscalar', DEFAULT_TASK, { ...DEFAULT_SETTINGS, width: 2, widePairs: false })
    expect(dual.cycles).toBeLessThan(single.cycles)
    expect(dual.cycles).toBeLessThan(original.cycles)
    expect(dual.rows.filter(row => row.cells[1]?.label === '发')).toHaveLength(2)
    expect(single.rows.filter(row => row.cells[1]?.label === '发')).toHaveLength(1)
  })

  it('链接改变向量写回时机，循环退出撤销已执行的 Store', () => {
    const linked = runTask('vector', DEFAULT_TASK, DEFAULT_SETTINGS)
    const separated = runTask('vector', DEFAULT_TASK, { ...DEFAULT_SETTINGS, chaining: false })
    expect(linked.cycles).toBeLessThan(separated.cycles)
    const { state, branches, frames, events } = simulateRob(DEFAULT_TASK, DEFAULT_SETTINGS)
    expect(branches.map(branch => branch.actualTaken)).toEqual([true, true, true, false])
    const exit = branches.at(-1)!
    const exitCycle = exit.resolvedCycle!
    const recovery = events[exitCycle].find(event => event.kind === 'mispredict' && event.data?.seq === exit.seq)
    const victims = (recovery!.data!.victimSeqs as number[]).map(seq => state.entries[seq])
    const store = victims.find(entry => entry.op === 'sw' && entry.addr === 63)!
    expect(store.completeCycle).not.toBeNull()
    expect(store.commitCycle).toBeNull()
    expect(store.value).toBe(DEFAULT_TASK.values.length)
    expect(frames[exitCycle].mem[63]).toBe(DEFAULT_TASK.values.length - 1)
  })
})
