import { t as tr } from '../../language'
import { createRng } from '../../core/rng'
import { defaultParams, type ParamValues, type Simulator } from '../../core/types'
import { vectorSimulator, ISA_HELP as vectorHelp } from '../vector/engine'
import { scoreboardSimulator, PARAM_SPECS as scoreSpecs } from '../scoreboard/engine'
import { tomasuloSimulator, PARAM_SPECS as tomSpecs, DEFAULT_PROGRAM } from '../tomasulo/engine'
import { ISA_HELP as classicHelp } from '../scoreboard/isa'
import { assemble, simulate, compareRuns, dependencies, DEFAULT_MIPS_CONFIG } from '../static-scheduling/mips'
import { buildCoursePlan } from '../superscalar/course-vliw'
import { elementMapping } from './programs'
import { bundleExample, bundleHelp, executeBundles } from './bundles'

export type Dialect='classic'|'static'|'bundle'|'vector'
export type CourseConfig={src:string; initial:string; alt:string; enabled:boolean; size:number; lanes:number; banks:number; profile:string; mapping:string}
export type CourseTable={name:string; cols:string[]; rows:(string|number|null)[][]}
export type CourseFrame={cycle:number; done:boolean; tables:CourseTable[]; note:string; values:Record<string,number>;error?:string}
export const courseNames={classic:tr("记分牌 / Tomasulo", "Scoreboard / Tomasulo"),static:tr("静态调度与延迟槽", "Static scheduling & delay slots"),bundle:tr("固定槽 VLIW", "VLIW bundles"),vector:tr("向量元素与链接", "Vector chaining")}
export const courseHelp={classic:classicHelp,bundle:bundleHelp,vector:vectorHelp.replace('恒 0','缺省为 0'),static:tr("整数 MIPS，R0..R31，字节寻址，LW/SW 地址须为 4 的倍数。支持 ADD/ADDU/SUB/SUBU/MUL/ADDI/ADDIU/LW/SW/BGTZ/BEQ/BNE/J/NOP/TEQ 和 .word。", "MIPS integers, R0..R31. Byte addresses aligned to 4 for LW/SW. ADD/ADDU/SUB/SUBU/MUL/ADDI/ADDIU/LW/SW/BGTZ/BEQ/BNE/J/NOP/TEQ and .word.")}
export function courseDefault(kind:Dialect):CourseConfig {
  const example={source:'ADDI R1,R0,6\nADD R2,R1,R1\nADDI R3,R0,9\nSUB R4,R2,R1',candidate:'ADDI R1,R0,6\nADDI R3,R0,9\nADD R2,R1,R1\nSUB R4,R2,R1'}
  return {src:{classic:DEFAULT_PROGRAM,static:example.source,bundle:bundleExample,vector:'LV V1,(R0)\nADDV V2,V1,V0\nSV (16),V2'}[kind],
    initial:kind==='vector'?'V0=3,3,3,3':'', alt:example.candidate,enabled:true,size:4,lanes:1,banks:8,profile:'2/2/1',mapping:''}
}
export function mappedDraft(kind:'vector'|'bundle',p:ParamValues,c:CourseConfig):CourseConfig {
  const map=elementMapping(p)
  if(!map.task || map.task.recurrence)throw Error(map.error??tr("相邻轮次读取上一轮累加结果，无法独立映射", "Recurrence prevents independent mapping"))
  const {values,increment}=map.task,n=values.length
  if(kind==='bundle'){
    const plan=buildCoursePlan(n,c.profile)
    const lines=Array.from({length:plan.bundles},()=>Array<string>(plan.width).fill('-'))
    for(const op of plan.ops)lines[op.cycle-1][op.slot]=op.text
    return {...c,src:'Loop: '+lines.map(slots=>slots.join(' | ')).join('\n'),
      initial:['R1='+8*n,'F2='+increment,...values.map((v,i)=>'M['+8*(n-i)+']='+v)].join('\n'),
      mapping:map.addresses.map((addr,i)=>'M['+addr+']=M['+8*(n-i)+']').join('\n')}
  }
  return {...c,size:n,src:'LV V1,(R1)\nADDV V2,V1,V0\nSV (R2),V2',
    initial:['R1=0','R2='+n,'V0='+Array(n).fill(increment).join(','),...values.map((v,i)=>'M['+i+']='+v)].join('\n'),
    mapping:map.addresses.map((addr,i)=>'M['+addr+']=M['+(n+i)+']').join('\n')}
}
function scalar(value:string){
  if(!value.trim() || !Number.isFinite(Number(value)))throw Error(tr("需要有限数值", "Use finite numbers"))
  return Number(value)
}
function initialValues(kind:Dialect,c:CourseConfig){
  const values:Record<string,number>={}
  for(const [line,raw] of c.initial.split('\n').entries()){
    if(!raw.trim())continue
    try{
      const m=/^\s*(?:([FRV])(\d+)|M\[(\d+)\])\s*=\s*(.+)$/i.exec(raw)
      if(!m)throw Error(tr("使用 F2=3、R1=0、M[16]=4 或 V0=1,2,3,4", "Use F2=3, R1=0, M[16]=4 or V0=1,2,3,4"))
      const bank=m[1]?.toUpperCase()??'M', index=Number(m[2]??m[3])
      const limits:Record<string,number>=kind==='classic'?{F:12,M:64}:kind==='vector'?{V:8,R:8,M:1024}:kind==='static'?{R:32,M:65536}:{F:256,R:32,M:1024}
      if(!(bank in limits)||index>=limits[bank])throw Error(tr("位置超出本方言范围", "Location out of range"))
      const parts=m[4].split(/[,，]/).map(scalar)
      if(parts.length!==(bank==='V'?c.size:1))throw Error(tr("数值数量与位置或 VL 不匹配", "Value count does not match VL"))
      if(bank==='R' && !Number.isInteger(parts[0]))throw Error(tr("基址需要整数", "Integer address required"))
      const key=bank==='M'?'M['+index+']':bank+index
      parts.forEach((v,i)=>{const name=bank==='V'?key+'['+i+']':key;if(name in values)throw Error(tr("重复初值 ", "Duplicate initial value ")+name);values[name]=v})
    }catch(e){throw Error(tr("初值第 ", "Initial state line ")+(line+1)+' 行 · '+(e as Error).message)}
  }
  return values
}
function advance<S extends {cycle:number}>(sim:Simulator<S>, initial:S, p:ParamValues,t:number){
  let s=initial
  const rng=createRng(42)
  for(let i=0;i<t && !sim.isDone(s);i++)s=sim.step(s,p,rng).state
  return s
}
function image(regs:number[],mem:number[],prefix:string){
  return Object.fromEntries([...regs.map((v,i)=>[prefix+i,v]),...mem.map((v,i)=>['M['+i+']',v])])
}
export function courseFrame(kind:Dialect,c:CourseConfig,t:number):CourseFrame {
  try {
    if(!Number.isInteger(c.size)||c.size<1||c.size>64)throw Error(tr("VL 应为 1..64 的整数", "VL must be 1..64"))
    const values=initialValues(kind,c),rng=createRng(42)
    if(kind==='classic'){
      const p={programText:c.src,mulLat:10,mulUnits:1,cdbWidth:1}
      const a=scoreboardSimulator.initState({...defaultParams(scoreSpecs),...p},rng), b=tomasuloSimulator.initState({...defaultParams(tomSpecs),...p},rng)
      if(a.parseError||b.parseError||!a.program.length)throw Error(a.parseError??b.parseError??tr("至少需要一条指令", "Enter one or more instructions"))
      for(const [k,v] of Object.entries(values)){
        if(k[0]==='F')a.regsF[+k.slice(1)]=b.regsF[+k.slice(1)]=v
        else a.mem[+k.slice(2,-1)]=b.mem[+k.slice(2,-1)]=v
      }
      const score=advance(scoreboardSimulator,a,p,t),tom=advance(tomasuloSimulator,b,p,t)
      const done=scoreboardSimulator.isDone(score)&&tomasuloSimulator.isDone(tom)
      const dest=score.program.filter(i=>i.fi!==null).at(-1)?.fi??0
      return {cycle:Math.max(score.cycle,tom.cycle),done,error:score.runtimeError??tom.runtimeError??undefined,values:image(score.regsF,score.mem,'F'),
        note:'F'+dest+' = '+score.regsF[dest]+' / '+tom.regsF[dest]+tr(" · WAR 写回推迟 ", " · WAR delay ")+score.warDeferralCycles+tr(" 拍 · WAW 流出停顿 ", " cycles · WAW stalls ")+score.issueStallWaw+tr(" 拍", " "),
        tables:[{name:tr("记分牌 · ", "Scoreboard · ")+score.cycle+tr(" 拍", " "),cols:[tr("操作", "Operation"),tr("流出", "Issue"),tr("读", "Read"),tr("写", "Write")],rows:score.program.map((i,n)=>[i.text,score.rows[n]?.issue??null,score.rows[n]?.read??null,score.rows[n]?.write??null])},
        {name:'Tomasulo · '+tom.cycle+tr(" 拍", " "),cols:[tr("操作", "Operation"),tr("站标签", "Tag"),tr("源捕获", "Capture"),tr("广播", "Broadcast")],rows:tom.program.map((i,n)=>[i.text,tom.rows[n]?.tag??null,tom.rows[n]?.capturedAt.join('/')??null,tom.rows[n]?.write??null])},
        {name:tr("部件与源状态", "Units and sources"),cols:[tr("部件", "Unit"),'Fi/Fj/Fk','Qj/Qk','Rj/Rk'],rows:score.units.filter(u=>u.busy).map(u=>[u.id,[u.fi,u.fj,u.fk].map(v=>v===null?'—':'F'+v).join('/'),[u.qj,u.qk].map(v=>v??'—').join('/'),Number(u.rj)+'/'+Number(u.rk)])},
        {name:tr("保留站与版本", "Stations & versions"),cols:[tr("站", "RS"),'Vj / Qj','Vk / Qk',tr("结果映射", "Result map")],rows:Object.values(tom.stations).flat().filter(e=>!!e).map(e=>[e.tag,e.qj??((e.sj??'')+' '+(e.vj??'—')),e.qk??((e.sk??'')+' '+(e.vk??'—')),tom.regStatusF.flatMap((tag,i)=>tag===e.tag?['F'+i]:[]).join(',')])}]}
    }
    if(kind==='bundle'){
      const b=executeBundles(c.src,c.profile,values,t)
      const cols=Array.from({length:b.width},(_,i)=>tr("槽 ", "Slot ")+(i+1))
      return {cycle:b.cycle,done:b.done,error:b.error||undefined,values:b.values,
        tables:[{name:tr("固定槽束", "Bundles"),cols:[tr("束", "Bundle"),...cols],rows:b.bundles.map((bundle,n)=>[n+1,...bundle.map(op=>op?.text??tr("空","Empty"))])},
          {name:tr("执行", "Execute"),cols:[tr("操作", "Operation"),tr("发束", "Issue"),tr("生效", "Effective"),tr("目的 / 值", "Dest / value")],rows:b.log.map(r=>[r.op.text,r.issue,r.end<=b.cycle?r.end:null,r.end<=b.cycle?r.dest+'='+r.value:tr("在途","In flight")])}],
        note:tr("有效操作 ", "Operations ")+b.log.length+' / ('+b.issued+tr(" 束 × ", " bundles × ")+b.width+tr(" 槽) · ", " slots) · ")+(b.done?tr("排空 ", "Drain ")+b.cycle+tr(" 拍", " "):tr("同束读拍初值", "Read at cycle start"))}
    }
    if(kind==='static'){
      const regs=Object.entries(values).filter(([k])=>k[0]==='R').map(([k,v])=>k+'='+v).join('\n')
      const mem=Object.entries(values).filter(([k])=>k[0]==='M').map(([k,v])=>k.slice(2,-1)+'='+v).join('\n')
      const orig=assemble(c.src), runs=[orig,assemble(c.alt)].map((p,i)=>simulate(p,{...DEFAULT_MIPS_CONFIG,maxSteps:320,delaySlot:!!i&&c.enabled},regs,mem))
      const cycle=Math.min(t,Math.max(...runs.map(r=>r.cycles))),done=runs.every(r=>r.cycles<=cycle)
      const tables=runs.map((r,i)=>({name:i?tr("候选", "Candidate"):tr("原序", "Original"),cols:[tr("源行", "Line"),tr("操作", "Operation"),tr("本拍", "Now"),tr("延迟槽", "Delay slot")],rows:r.rows.filter(row=>row.fetch<=cycle && row.wb>=cycle).map(row=>[row.instruction.line,row.instruction.text,row.marks.find(m=>m.cycle===cycle)?.stage??tr("等待", "Wait"),row.slot?tr("是", "Yes"):'—'])}))
      const edges=dependencies(orig.instructions)
      const out=Object.fromEntries(Object.entries(runs[1].execution.memory).map(([k,v])=>['M['+k+']',v]))
      runs[1].execution.regs.forEach((v,i)=>{out['R'+i]=v})
      return {cycle,done,values:done?out:{},tables,error:runs.find(r=>r.execution.error)?.execution.error??undefined,
        note:done?compareRuns(runs[0],runs[1]).message:edges.slice(0,3).map(e=>'L'+orig.instructions[e.from].line+' → L'+orig.instructions[e.to].line+' '+e.kind+' '+e.detail).join(' · ')||tr("无静态寄存器依赖", "No static register dependencies")}
    }
    const p={programText:c.src.replace(/\(\s*R([0-7])\s*\)/gi,(_,i)=>'('+(values['R'+i]??0)+')'),vlr:c.size,lanes:c.lanes,banks:c.banks,chaining:c.enabled,loadStart:3,addStart:3,storeStart:3,mulStart:4}
    const initial=vectorSimulator.initState(p,rng)
    if(initial.parseError)throw Error(initial.parseError)
    for(const [k,v] of Object.entries(values)){
      if(k[0]==='M')initial.mem[+k.slice(2,-1)]=v
      if(k[0]==='V'){const [reg,element]=k.match(/\d+/g)!.map(Number);initial.vregs[reg].values[element]=v}
    }
    const s=advance(vectorSimulator,initial,p,t)
    const result=image([],s.mem,'')
    s.vregs.forEach((reg,i)=>reg.values.forEach((v,n)=>{result['V'+i+'['+n+']']=v}))
    return {cycle:s.cycle,done:vectorSimulator.isDone(s),error:s.limitError??undefined,values:result,note:(s.rows.length?(()=>{const i=s.program[s.rows.at(-1)!.seq];return i.op==='SV'?'M['+i.base+'] = '+s.mem[i.base]+' · ':'V'+i.dest+'[0] = '+s.vregs[i.dest!].values[0]+' · '})():'')+'VL '+s.cfg.vlr+' · '+s.cfg.lanes+tr(" 通道 · 存储体冲突 ", " lanes · bank conflicts ")+s.conflictCycles+tr(" 拍", " "),
      tables:[{name:tr("元素完成拍", "Completion"),cols:[tr("操作", "Operation"),tr("启动", "Start"),tr("交接", "Handoff"),...Array.from({length:c.size},(_,i)=>'e'+i)],rows:s.program.map((op,i)=>[op.text,s.rows[i]?.start??null,s.rows[i]?.chainedStart?tr("链接", "Chaining"):'—',...Array.from({length:c.size},(_,n)=>{const t=s.rows[i]?.completionAt[n];return t!=null && t<=s.cycle?t:null})])}]}
  }catch(e){return {cycle:0,done:false,error:(e as Error).message,tables:[],note:'',values:{}}}
}
