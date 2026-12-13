import { createRng } from './core/rng'
import type { ParamValues, SimEvent } from './core/types'
import { labSimulator, type LabState } from './arch/pipeline-ilp/engine'
import { defaults, presets } from './arch/pipeline-ilp/programs'

export type Run = {
  params: ParamValues
  frames: LabState[]
  events: SimEvent[][]
  cursor: number
}

// Keep the full recorded trace separate from the cursor. Future cells are links,
// never inputs to the inspector's explanation of the selected cycle.
export function record(params: ParamValues, at = 0): Run {
  const rng = createRng(42)
  let s = labSimulator.initState(params, rng)
  const frames = [s]
  const events: SimEvent[][] = [[]]
  while (!labSimulator.isDone(s) && frames.length <= 2000) {
    const step = labSimulator.step(s, params, rng)
    s = step.state
    frames.push(s)
    events.push(step.events)
  }
  return {params, frames, events, cursor: Math.min(at, frames.length - 1)}
}

export function firstRun() {
  return record({...defaults, ...presets[0].values, selectedInstance: '2'}, 5)
}

export function snapshot(run: Run) {
  return {state:run.frames[run.cursor], latestState:run.frames.at(-1)!, params:run.params, frames:()=>run.frames.slice(0, run.cursor + 1)}
}
