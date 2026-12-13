import { describe, expect, it } from 'vitest'
import { firstRun, record, snapshot } from './session'
import { verify } from './arch/pipeline-ilp/engine'
import { explainCycle } from './arch/pipeline-ilp/cycle-explanation'
import { courseDefault, courseFrame } from './arch/pipeline-ilp/course-models'

describe('Default processor workspace', () => {
  const run = firstRun()
  function at(cycle: number) {
    const state = run.frames[cycle]
    if (state.kind !== 'host') throw Error('Expected the speculative CPU')
    return state.host
  }

  it('opens on the waiting ADDI while the load wakes the multiply', () => {
    expect(run.cursor).toBe(5)
    expect(run.params.selectedInstance).toBe('2')
    const cpu = at(run.cursor)
    expect(cpu.program[cpu.rows[2].pc].op).toBe('addi')
    expect(cpu.rows[2].sources[0]).toMatchObject({producer: 1, value: null})
    expect(cpu.cdb).toContainEqual(expect.objectContaining({id: 0, granted: true}))
    expect(cpu.rows[1].sources[0].value).toBe(2)
    expect(explainCycle(cpu, cpu.rows[2]).evidence).toMatchObject([{id: 1, cycle: 5}])
  })

  it('distinguishes operand capture from dispatch without changing earlier snapshots', () => {
    expect(at(10).cdb.some(g => g.id === 1 && g.granted)).toBe(true)
    expect(at(10).rows[2].sources[0].value).toBe(6)
    expect(at(10).rows[2].start).toBeNull()
    expect(at(11).rows[2]).toMatchObject({start: 11, value: 7})
    expect(at(12).cdb.some(g => g.id === 2 && g.granted)).toBe(true)
    expect(at(5).rows[2].start).toBeNull()
    expect(snapshot(run).state).toBe(run.frames[5])
    expect(snapshot(run).frames()).toHaveLength(6)
    expect(snapshot(run).latestState).toBe(run.frames.at(-1))
  })

  it('squashes the wrong-path store before it can change memory', () => {
    const cpu = at(run.frames.length - 1)
    expect(cpu.rows[14]).toMatchObject({squash: 34, commit: null})
    expect(cpu.program[cpu.rows[14].pc].op).toBe('sw')
    expect(cpu.mem.slice(16, 19)).toEqual([7, -1, 10])
    expect(cpu.regs[6]).toBe(3)
    expect(verify(cpu, run.params)).toBe(true)
  })

  it('keeps the original trace when making a narrower issue run', () => {
    const candidate = record({...run.params, issueWidth: 1}, run.cursor)
    const final = snapshot(candidate).latestState
    expect(final.kind === 'host' && verify(final.host, candidate.params)).toBe(true)
    expect(run.params.issueWidth).toBe(2)
    expect(candidate.cursor).toBe(5)
  })

  it('runs both schedules in the static scheduling panel', () => {
    const result = courseFrame('static', courseDefault('static'), 100)
    expect(result.error).toBeFalsy()
    expect(result.done).toBe(true)
    expect(result.tables.length).toBeGreaterThanOrEqual(2)
  })
})
