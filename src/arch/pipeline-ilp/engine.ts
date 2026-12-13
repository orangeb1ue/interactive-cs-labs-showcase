import { t as tr } from '../../language'
import { defaultParams, type ParamValues, type Simulator } from '../../core/types'
import { pipelineSimulator, type PipelineState } from '../pipeline/engine'
import { scoreboardSimulator, PARAM_SPECS as scoreSpecs, type ScoreboardState } from '../scoreboard/engine'
import { tomasuloSimulator, PARAM_SPECS as tomSpecs, type TomasuloState } from '../tomasulo/engine'
import type { Cell } from './program-data'
import { committed, hostDone, initHost, LIMIT, stepHost, type Host } from './host'
import { elementMapping, defaults, programImage, dataError, inputError, inputValues, reference, compile } from './programs'
import { DEFAULT_SETTINGS, runTask, type Run } from './trace'

export type LabState = { kind: 'host'; host: Host } | { kind: 'pipeline'; pipe: PipelineState; writes:Cell[] } |
  { kind: 'representation'; cycle: number; run: Run } |
  { kind: 'classic'; score: ScoreboardState; tom: TomasuloState }

export function verify(s: Host, p: ParamValues) {
  const ref = reference(s.program, programImage(p))
  return hostDone(s) && !s.error && ref.finished && ref.count === committed(s).length &&
    (s.trap === null ? null : s.rows[s.trap].pc) === ref.fault &&
    ref.regs.every((v, i) => v === s.regs[i]) && ref.mem.every((v, i) => v === s.mem[i])
}
export const cycleOf = (s: LabState) => s.kind === 'host' ? s.host.cycle : s.kind === 'pipeline' ? s.pipe.cycle : s.kind === 'representation' ? s.cycle : Math.max(s.score.cycle, s.tom.cycle)
function classicInputs(p: ParamValues) {
  const input = inputValues(String(p.input))
  if (inputError(String(p.input)) || input.length !== 2) return { error: tr("六指令对照需要两个整数，分别装入 M[34] 和 M[45]。", "The FP sequence requires two values for M[34] and M[45]."), memory: '' }
  return { error: null, memory: '34=' + input[0] + ',45=' + input[1] }
}

export const labSimulator: Simulator<LabState> = {
  initState(raw, rng) {
    const p = { ...defaults, ...raw }
    if (p.machine === 'vliw' || p.machine === 'vector') {
      const mapping=elementMapping(p),error=mapping.error
      const task = mapping.task ?? {values:[0],increment:0,recurrence:false}
      const unsupported=p.machine==='vliw' && task.values.length>60
      const run = runTask(p.machine, unsupported?{...task,values:task.values.slice(0,60)}:task, { ...DEFAULT_SETTINGS, slots: p.slots === '3/3/2' ? '3/3/2' : '2/2/1',
        lanes: Number(p.lanes), startup: Number(p.startup), chaining: Boolean(p.chaining) })
      if (error || unsupported) run.error = error ?? tr("固定槽最多支持 60 个元素", "At most 60 elements per bundle run")
      return { kind: 'representation', cycle: 0, run }
    }
    if (p.scene === 'classic') {
      const init = classicInputs(p)
      const common = { programText: p.programText, mulLat: p.fpMul, mulUnits: p.fpUnits }
      const score = scoreboardSimulator.initState({ ...defaultParams(scoreSpecs), ...common }, rng)
      const tom = tomasuloSimulator.initState({ ...defaultParams(tomSpecs), ...common, initialMem: init.memory, cdbWidth: p.fpCdb }, rng)
      if (init.error) score.parseError = init.error
      else [score.mem[34], score.mem[45]] = inputValues(String(p.input))
      return { kind: 'classic', score, tom }
    }
    if (p.machine === 'pipeline') {
      const pipe = pipelineSimulator.initState({ ...p, singleCycleMul: true }, rng)
      pipe.parseError ??= dataError(p) ?? compile(String(p.programText)).error
      if (!pipe.parseError) {
        const data = programImage(p)
        pipe.regs = data.regs.slice(0, pipe.regs.length)
        pipe.mem.splice(0, data.mem.length, ...data.mem)
      }
      return { kind: 'pipeline', pipe, writes:[] }
    }
    return { kind: 'host', host: initHost(p) }
  },
  step(s, p, rng) {
    if (s.kind === 'representation') {
      const cycle = s.cycle + 1, events = s.run.events[cycle] ?? []
      return { state: { ...s, cycle }, events: events.length ? events : [{ t: cycle, kind: 'cycle', message: tr("第 ", "Cycle ") + cycle + tr(" 拍", " ") }] }
    }
    if (s.kind === 'host') {
      const next = stepHost(s.host, p)
      return { state: { kind: 'host', host: next.state }, events: next.events }
    }
    if (s.kind === 'pipeline') {
      const next = pipelineSimulator.step(s.pipe, p, rng)
      if (next.state.cycle >= LIMIT && !pipelineSimulator.isDone(next.state)) next.state.runtimeError = tr("达到周期上限", "Cycle limit reached")
      const writes:Cell[]=[], wb=s.pipe.memWb, mem=s.pipe.exMem
      if(mem?.op==='sw' && next.events.some(e=>e.kind==='mem-write'))writes.push({bank:'mem',index:mem.aluResult!,label:'M['+mem.aluResult+']'})
      if(wb?.writesReg && wb.dest)writes.push({bank:'regs',index:wb.dest,label:'$'+wb.dest})
      return { state: { kind:'pipeline',pipe:next.state,writes:writes.length?[...writes,...s.writes.filter(old=>!writes.some(w=>w.label===old.label))]:s.writes }, events:next.events }
    }
    const score = scoreboardSimulator.isDone(s.score) ? { state: s.score, events: [] } : scoreboardSimulator.step(s.score, p, rng)
    const tom = tomasuloSimulator.isDone(s.tom) ? { state: s.tom, events: [] } : tomasuloSimulator.step(s.tom, p, rng)
    return { state: { kind: 'classic', score: score.state, tom: tom.state }, events: [
      ...score.events.map(e => ({ ...e, actor: tr("记分牌 ", "Scoreboard ") + (e.actor ?? '') })),
      ...tom.events.map(e => ({ ...e, actor: 'Tomasulo ' + (e.actor ?? '') })),
    ] }
  },
  isDone(s) {
    if (s.kind === 'representation') return !!s.run.error || s.cycle >= s.run.cycles
    if (s.kind === 'classic') return !!(s.score.parseError || s.tom.parseError || s.score.runtimeError || s.tom.runtimeError) ||
      (scoreboardSimulator.isDone(s.score) && tomasuloSimulator.isDone(s.tom))
    return s.kind === 'host' ? hostDone(s.host) : pipelineSimulator.isDone(s.pipe)
  },
  metrics(s) {
    if (s.kind === 'representation') return [{ title: tr("同任务表示", "Representation"), metrics: [{ key: 'cycle', label: tr("周期", "Cycle"), value: s.cycle },
      { key: 'elements', label: tr("已写回元素", "Elements written"), value: s.run.points.filter(e=>e.action==='store' && e.cycle<=s.cycle).length }] }]
    if (s.kind === 'pipeline') return pipelineSimulator.metrics(s.pipe)
    if (s.kind === 'classic') return [
      ...scoreboardSimulator.metrics(s.score).map(g => ({ ...g, title: tr("记分牌 · ", "Scoreboard · ") + g.title })),
      ...tomasuloSimulator.metrics(s.tom).map(g => ({ ...g, title: 'Tomasulo · ' + g.title })),
    ]
    const h = s.host, count = committed(h).length
    return [{ title: tr("推测执行主机", "Speculative CPU"), metrics: [
      { key: 'cycle', label: tr("当前周期", "Current cycle"), value: h.cycle }, { key: 'commit', label: tr("已提交", "Committed"), value: count, unit: tr("条", "instructions") },
      { key: 'ipc', label: tr("提交 IPC", "Commit IPC"), value: h.cycle ? (count / h.cycle).toFixed(2) : '—' },
      { key: 'squash', label: tr("作废（含取指队列）", "Squashed including fetch queue"), value: h.rows.filter(r => r.squash !== null).length },
      { key: 'miss', label: tr("方向误预测", "Mispredictions"), value: h.rows.filter(r => r.actual !== null && r.actual !== r.predicted).length },
    ] }]
  },
  describeStep(s) {
    if (s.kind === 'representation') return s.run.note
    if (s.kind !== 'host') return tr("第 ", "Cycle ") + cycleOf(s) + tr(" 拍 · ", " · ") + (s.kind === 'classic' ? tr("六指令对照", "FP sequence") : tr("五段顺序机", "Five-stage CPU"))
    const h = s.host
    return h.error ?? (tr("第 ", "Cycle ") + h.cycle + tr(" 拍 · 取指 PC ", " · Fetch PC ") + h.pc + tr(" · ROB 在途 ", " · ROB occupancy ") + h.rob.length + tr(" 条", " instructions") + (h.frontWait ? ' · ' + h.frontWait : ''))
  },
}
