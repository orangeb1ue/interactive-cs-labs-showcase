import { markAt } from '../scoreboard/engine'
import type { SInstr } from '../scoreboard/isa'
import type { LabState } from './engine'

export type ClassicState = Extract<LabState,{kind:'classic'}>
export type ClassicMachine = 'score' | 'tom'

// Both assemblers accept this straight-line subset and issue in program order.
// Resolve the most recent earlier definition, even when a later writer reuses F6.
export function floatInputs(program: SInstr[], index: number) {
  const ins = program[index]
  const inputs = [ins.fj,ins.fk].flatMap(reg => reg === null ? [] : [{
    label:'F'+reg, initial:reg+1,
    producer:program.slice(0,index).findLast(i=>i.fi===reg)?.index,
  }])
  if (ins.base !== null) inputs.unshift({label:'R'+ins.base, initial:0, producer:undefined})
  if (ins.op === 'l.d') inputs.push({label:'M['+ins.imm+']', initial:ins.imm!+1,
    producer:program.slice(0,index).findLast(i=>i.op==='s.d' && i.imm===ins.imm)?.index})
  return inputs
}

const scoreMarks = {issue:'流',read:'读',wait:'等',exec:'执',defer:'缓',write:'写'}
export function floatMark(s:ClassicState, machine:ClassicMachine, index:number, c:number) {
  if (c<1 || c>s[machine].cycle) return ''
  if (machine==='score') {
    const r=s.score.rows[index]
    if (!r || r.issue===null || r.issue>c) return '·'
    if (r.execEnd===c) return '完'
    const mark=markAt(r,c)
    return mark ? scoreMarks[mark] : r.write===null || c<r.write ? '等' : ''
  }
  const r=s.tom.rows[index]
  if (!r || c<r.issue) return '·'
  if (r.memWrite===c) return '写'
  if (r.write===c) return '播'
  if (r.issue===c) return '流'
  if (r.capturedAt.includes(c)) return '收'
  if (r.execEnd===c) return '完'
  if (r.execStart!==null && c>=r.execStart && (r.execEnd===null || c<r.execEnd)) return '执'
  if (r.write===null && r.memWrite===null || c<(r.write??r.memWrite??0)) return r.execEnd!==null && c>r.execEnd?'候':'等'
  return ''
}

export function floatReason(s:ClassicState, machine:ClassicMachine, index:number) {
  const m=s[machine], t=m.cycle, ins=s.score.program[index], row=m.rows[index]
  if (!ins) return ''
  if (m.runtimeError) return m.runtimeError
  if (!t) return '尚未开始发射。可以先沿程序中的寄存器依赖追踪输入来源。'
  if (!row || row.issue===null) {
    if (machine==='score' && s.score.lastStallKey?.startsWith(index+':')) return s.score.lastStallKey.endsWith(':waw')?
      `F${ins.fi} 还有在途写者，WAW 冲突阻止本条发射。`:'所需功能部件在拍初均被占用，队首暂停发射。'
    if (machine==='tom' && s.tom.stallHead===index) return '队首需要的保留站或访存缓冲已满，等待释放标签。'
    return '本模型按程序序单发射，本拍还未发射这条指令。'
  }
  const done=row.write??('memWrite' in row ? row.memWrite : null)
  if (done!==null) return ins.op==='s.d' ? `第 ${done} 拍将 ${row.result} 写入 M[${ins.imm}]。` :
    machine==='score' ? `第 ${done} 拍通过 WAR 检查，将 ${row.result} 写回 F${ins.fi}。` :
    `第 ${done} 拍通过 CDB 广播 ${row.result}，等待这个标签的操作数在广播拍捕获。`
  if (row.execEnd===t) return ins.op==='s.d'?'访存执行结束，下一拍可写入内存。':'执行刚结束，最早下一拍才能写结果。'
  if (row.execEnd!==null) {
    if (machine==='tom') return '结果已算好，本拍 CDB 名额由其他就绪结果取得，继续等待广播。'
    const readers=s.score.rows.filter(r=>r.index<index && r.issue!==null && (r.read===null || r.read>=t) &&
      (s.score.program[r.index].fj===ins.fi || s.score.program[r.index].fk===ins.fi))
    return `WAR 写回暂缓。拍初${readers.map(r=>'I'+(r.index+1)).join('、')} 还没有读走旧 F${ins.fi}；写回会覆盖它需要的值。`
  }
  if (row.execStart!==null) return `第 ${row.execStart} 拍已启动，现在是执行的第 ${t-row.execStart+1} 拍。`
  if (row.issue===t) return machine==='score' ? `分配 ${s.score.rows[index].unitId}，登记源寄存器，随后检查能否同拍读取。` :
    `分配 ${s.tom.rows[index].tag}。${s.tom.rows[index].waitedTags.length?'等待生产者标签 '+s.tom.rows[index].waitedTags.join('、'):'本拍已经取得源值'}。`
  if (machine==='score') {
    const r=s.score.rows[index], u=s.score.units.find(u=>u.busy && u.seq===index)
    if (r.read===t) return '本拍两个源均已就绪，功能部件读取操作数；最早下一拍开始执行。'
    if (r.read!==null) return '源操作数已读取，正在等待较早访存通过次序检查。'
    const waiting=[u?.qj,u?.qk].filter(Boolean)
    return waiting.length?'尚未读操作数，等待 '+waiting.join('、')+' 写结果；两源就绪后同拍读取。':'生产者已经写回，下一拍可检查读操作数条件。'
  }
  const r=s.tom.rows[index], station=Object.values(s.tom.stations).flat().find(e=>e?.seq===r.seq)
  const waiting=[station?.qj,station?.qk].filter(Boolean)
  if (r.capturedAt.includes(t)) return '本拍从 CDB 捕获操作数。'+(waiting.length?'仍等待 '+waiting.join('、')+'。':'源值已齐，最早下一拍竞争执行部件。')
  if (waiting.length) return '保留站仍等待 '+waiting.join('、')+' 广播。'
  return ins.op==='l.d' || ins.op==='s.d'?'源已就绪，正在等待较早访存完成。':'源已就绪，本拍可用的执行部件已被占用。'
}
