import { t as tr } from '../../language'
import type { ParamValues } from '../../core/types'
import { labSimulator, verify, type LabState } from './engine'
import { custom, declarations, type Cell } from './program-data'
import { committed, type Host, type Entry } from './host'
import { compile, inputValues, reference, programImage } from './programs'

export const machineLabel = (s: LabState) => s.kind === 'pipeline' ? tr("五段顺序机", "Five-stage CPU") : s.kind === 'classic' ? tr("经典浮点对照", "FP comparison") : s.kind === 'host' ? tr("推测执行主机", "Speculative CPU") : s.run.machine === 'vliw' ? 'VLIW' : tr("向量机", "Vector")
export function observed(host: Host, p: ParamValues) {
  const fixed=declarations(String(p.watchList ?? ''),false).cells
  const items=new Map<string,{cell:Cell; writer?:Entry}>()
  for (const cell of fixed) items.set(cell.label,{cell})
  const writes=new Map<string,Entry>()
  for(const row of committed(host).reverse()) {
    const op=host.program[row.pc], bank=op.op==='sw'?'mem':'regs'
    const index=bank==='mem'?row.addr:op.dest
    if(index===null || (bank==='regs' && !index))continue
    const label=bank==='regs'?'$'+index:'M['+index+']'
    if(!writes.has(label))writes.set(label,row)
    if(!items.has(label))items.set(label,{cell:{label,bank,index}})
  }
  if(!items.size) {
    for(const op of host.program) {
      if(op.dest)items.set('$'+op.dest,{cell:{bank:'regs',index:op.dest,label:'$'+op.dest}})
      if(op.op==='sw' && op.src1===0 && op.imm!>=0 && op.imm!<64){
        const label='M['+op.imm+']'
        items.set(label,{cell:{bank:'mem',index:op.imm!,label}})
      }
    }
  }
  return [...items.values()].map(({cell})=>({cell,value:host[cell.bank][cell.index],writer:writes.get(cell.label)}))
}
export function output(s: LabState, p: ParamValues) {
  const n = inputValues(String(p.input)).length, base = p.scene === 'elements' || p.scene === 'prefix' ? 0 : 16
  if (s.kind==='host' && custom(p)) return observed(s.host,p).map(o=>o.value)
  if (s.kind==='pipeline' && custom(p)) {
    const cells=declarations(String(p.watchList ?? ''),false).cells
    for(const cell of s.writes)if(!cells.some(c=>c.label===cell.label))cells.push(cell)
    if(cells.length)return cells.map(cell=>s.pipe[cell.bank][cell.index])
    return [...new Set(compile(String(p.programText)).program.flatMap(op=>op.dest?[op.dest]:[]))].map(i=>s.pipe.regs[i])
  }
  if (s.kind === 'classic') return [s.score.regsF[6], s.tom.regsF[6]]
  if ((s.kind === 'host' || s.kind === 'pipeline') && p.scene === 'chains') {
    const regs = s.kind === 'host' ? s.host.regs : s.pipe.regs
    return regs.slice(1,5)
  }
  if ((s.kind === 'host' || s.kind==='pipeline') && p.scene === 'fault') {
    const machine=s.kind==='host'?s.host:s.pipe
    return [machine.regs[1],machine.regs[3],machine.mem[16]]
  }
  if (s.kind === 'representation') {
    const values = [...s.run.task.values]
    s.run.points.filter(e=>e.action==='store' && e.cycle<=s.cycle).forEach(e=>{values[e.element]=e.value!})
    return values
  }
  return (s.kind === 'host' ? s.host : s.pipe).mem.slice(base, base+n)
}
export function outputLabel(p: ParamValues) {
  if(custom(p))return tr("程序观察值", "Watches")
  if (p.scene === 'classic') return tr("F6（记分牌 / Tomasulo）", "F6 (Scoreboard / Tomasulo)")
  if (p.scene === 'chains') return tr("已提交 $1、$2、$3、$4", "Committed $1, $2, $3, $4")
  if (p.scene === 'fault') return '$1、$3、M[16]'
  return tr("输出数组", "Output array")
}
export function correct(s: LabState, p: ParamValues) {
  if (!labSimulator.isDone(s)) return false
  if (s.kind === 'host') return verify(s.host,p)
  if (s.kind === 'representation') return !s.run.error && s.run.ok
  if (s.kind === 'classic') {
    if (s.score.parseError || s.tom.parseError || s.score.runtimeError || s.tom.runtimeError) return false
    const regs = s.score.regsF.map((_,i)=>i+1), mem = s.score.mem.map((_,i)=>i+1)
    ;[mem[34],mem[45]]=inputValues(String(p.input))
    for (const i of s.score.program) {
      const a=regs[i.fj ?? 0], b=regs[i.fk ?? 0]
      switch (i.op) {
        case 'l.d': regs[i.fi!]=mem[i.imm!]; break
        case 's.d': mem[i.imm!]=a; break
        case 'add.d': regs[i.fi!]=a+b; break
        case 'sub.d': regs[i.fi!]=a-b; break
        case 'mul.d': regs[i.fi!]=a*b; break
        case 'div.d': regs[i.fi!]=a/b; break
      }
    }
    return regs.every((v,i)=>v===s.score.regsF[i] && v===s.tom.regsF[i]) && mem.every((v,i)=>v===s.score.mem[i] && v===s.tom.mem[i])
  }
  const ref = reference(compile(String(p.programText)).program,programImage(p))
  return !s.pipe.parseError && !s.pipe.runtimeError && ref.finished && ref.fault === null &&
    s.pipe.regs.every((v,i)=>v===ref.regs[i]) && ref.mem.every((v,i)=>v===s.pipe.mem[i])
}
