import { t as tr } from '../../language'
import { useMemo, useState, type ReactNode } from 'react'
import type { ParamValues } from '../../core/types'
import type { Host } from './host'
import { hostDone } from './host'
import { defaults, elementMapping } from './programs'
import { mappedDraft, courseDefault, courseFrame, courseHelp, courseNames, type CourseConfig, type Dialect } from './course-models'
import { EvidenceCard } from './evidence'
import { labSimulator } from './engine'
import { createRng } from '../../core/rng'
import { pipelineSimulator } from '../pipeline/engine'

export function SmallTable({cols,rows,empty}:{cols:string[];rows:ReactNode[][];empty?:string}){
  return <div className="hm-table-scroll"><table><thead><tr>{cols.map(c=><th key={c}>{c}</th>)}</tr></thead><tbody>
    {rows.length?rows.map((r,n)=><tr key={n}>{r.map((v,i)=><td key={i}>{v??'—'}</td>)}</tr>):<tr><td colSpan={cols.length}>{empty??tr("至本拍尚无记录", "No records yet")}</td></tr>}</tbody></table></div>
}
type Saved={config:CourseConfig;cycle:number}
function restore(raw:unknown,kind:Dialect):Saved {
  const initial={config:courseDefault(kind),cycle:kind==='classic'?10:kind==='bundle'?3:6}
  try{
    const value=JSON.parse(String(raw))
    if(!value || !value.config || typeof value.config!=='object')return initial
    return {config:{...initial.config,...value.config},cycle:Math.min(10000,Math.max(0,Number(value.cycle)||0))}
  }catch{return initial}
}
function OutputMapping({map,values,host,finished}:{map:string;values:Record<string,number>;host:Host;finished:boolean}){
  const rows=map.trim().split('\n').filter(Boolean).map(line=>{
    const match=/^\s*(?:M\[(\d+)\]|\$(\d+))\s*=\s*(M\[\d+\]|[FR]\d+|V\d+\[\d+\])\s*$/i.exec(line)
    if(!match)return [line,tr("格式错误", "Invalid format"),'—','—']
    const a=match[1]===undefined?host.regs[Number(match[2])]:host.mem[Number(match[1])]
    const b=values[match[3].toUpperCase()]
    return [line,a,b,!(finished&&hostDone(host)&&!host.error)?tr("待两侧完成", "Pending"):a===undefined||b===undefined?tr("位置不存在", "Unknown location"):a===b?'通过':'失败']
  })
  return rows.length?<SmallTable cols={[tr("声明的对应位置", "Mapped outputs"),tr("主机", "CPU"),tr("本机", "Model"),tr("本组输入", "Inputs")]} rows={rows}/>:null
}
function CoursePanel({kind,p,save,host}:{kind:Dialect;p:ParamValues;save:(p:ParamValues)=>void;host:Host|null}){
  const key='course_'+kind
  const raw=p[key]
  const loaded=useMemo(()=>restore(raw,kind),[raw,kind])
  const [draft,setDraft]=useState(loaded.config), [error,setError]=useState('')
  const [expanded,setExpanded]=useState(false)
  const mapping=useMemo(()=>elementMapping(p),[p])
  const frame=useMemo(()=>courseFrame(kind,loaded.config,loaded.cycle),[kind,loaded])
  const field=<K extends keyof CourseConfig>(k:K,v:CourseConfig[K])=>setDraft({...draft,[k]:v})
  const write=(config:CourseConfig,cycle:number)=>save({[key]:JSON.stringify({config,cycle})})
  function apply(){
    const initial=courseFrame(kind,draft,0)
    if(initial.error){setError(initial.error);return}
    setError('')
    write(draft,0)
    setExpanded(false)
  }
  return <EvidenceCard wide={kind==='classic' || kind==='static' || kind==='vector'} title={courseNames[kind]} extra={<span>{loaded.config.mapping?tr("手工对齐", "Manual alignment"):tr("独立例题", "Independent example")} · {frame.cycle}{tr(" 拍", " ")}</span>}>
    <div className="hm-inline"><button className="hm-link" onClick={()=>setExpanded(!expanded)} aria-expanded={expanded}>{tr("编辑", "Edit")}{courseNames[kind]}{tr("程序", "program")}</button>
    <button className="hm-link" disabled={!frame.cycle} onClick={()=>write(loaded.config,frame.cycle-1)}>{tr("退一拍", "Back")}</button>
    <button className="hm-link" disabled={frame.done||!!frame.error} onClick={()=>write(loaded.config,frame.cycle+1)}>{tr("进一拍", "Step")}</button>
    <button className="hm-link" disabled={frame.done||!!frame.error} onClick={()=>write(loaded.config,10000)}>{tr("至排空", "Finish")}</button></div>
    {host && (kind==='bundle'||kind==='vector') && <div className="hm-inline">{mapping.task && !mapping.task.recurrence?<button className="hm-link" onClick={()=>{
      try{setDraft(mappedDraft(kind,p,draft));setError('')}catch(e){setError((e as Error).message)}
      setExpanded(true)
    }}>{tr("从本程序的 ", "Map ")}{mapping.addresses.length}{tr(" 次写入生成草稿", " stores into a draft")}</button>:<small>{mapping.error??tr("跨轮累加读取上一轮结果，无法映射为独立元素", "A recurrence cannot map to independent elements.")}</small>}</div>}
    {expanded && <div className="hm-native-edit">
      <div className="hm-inputs"><label>{kind==='static'?tr("原序源码", "Original source"):tr("原生源码", "Assembly")}<textarea rows={6} value={draft.src} onChange={e=>field('src',e.target.value)}/></label>
      {kind==='static' && <label>{tr("候选源码", "Candidate")}<textarea rows={6} value={draft.alt} onChange={e=>field('alt',e.target.value)}/></label>}</div>
      <div className="hm-inputs"><label>{tr("本机初值", "Initial state")}<textarea rows={2} value={draft.initial} onChange={e=>field('initial',e.target.value)}/></label>
      {host && <label>{tr("输出对应（主机 = 本机）", "Output map (CPU = model)")}<textarea rows={2} placeholder="M[27]=M[16]" value={draft.mapping} onChange={e=>field('mapping',e.target.value)}/></label>}</div>
      {kind==='vector' && <div className="hm-inline">{([['size',tr("向量长度", "Vector length"),64],['lanes',tr("通道", "Lanes"),8],['banks',tr("存储体", "Banks"),16]] as const).map(([k,label,max])=><label key={k}>{label}<input type="number" min={1} max={max} value={draft[k]} onChange={e=>field(k,Number(e.target.value))}/></label>)}</div>}
      {(kind==='static'||kind==='vector') && <label><input type="checkbox" checked={draft.enabled} onChange={e=>field('enabled',e.target.checked)}/>{kind==='static'?tr("候选启用分支延迟槽", "Enable branch delay slot"):tr("首组可用时链接", "Chain on first group")}</label>}
      {kind==='bundle' && <label>{tr("访存 / 运算 / 整数槽", "Memory / compute / integer slots")}<select value={draft.profile} onChange={e=>field('profile',e.target.value)}><option>2/2/1</option><option>3/3/2</option></select></label>}
      <details><summary>{tr("方言与初值", "Syntax & initial values")}</summary><pre>{courseHelp[kind]}</pre><p>{kind==='bundle'?tr("缺省 F2=3、M[a]=a+1，其余寄存器为零。", "Defaults are F2=3, M[a]=a+1 and zero elsewhere."):kind==='vector'?tr("R0..R7 可在本机初值中设定，未赋值为零。", "Set R0..R7 in the initial state. Defaults are zero."):kind==='classic'?tr("F[i]=i+1，M[a]=a+1，基址寄存器为零。", "F[i]=i+1, M[a]=a+1. Base registers start at zero."):tr("初值可写 R1=4 或 M[1024]=2，按字节寻址。", "Byte addresses. Use R1=4 or M[1024]=2.")}</p></details>
      <button className="btn" onClick={apply}>{tr("载入这份", "Load")}{courseNames[kind]}{tr("程序", "program")}</button>{error && <p role="alert">{error}</p>}
    </div>}
    {frame.error && <p role="alert">{frame.error}</p>}
    <div className={kind==='classic'||kind==='static'?'hm-paired':''}>{frame.tables.map(table=><section key={table.name}><h4>{table.name}</h4><SmallTable {...table}/></section>)}</div>
    <p>{frame.note}</p>
    {host && <OutputMapping map={loaded.config.mapping} values={frame.values} host={host} finished={frame.done && !frame.error}/>}
  </EvidenceCard>
}
function Five({p,host}:{p:ParamValues;host:Host}){
  const [n,setN]=useState<number|null>(null)
  const [forward,setForward]=useState(true)
  const {programText,scene,initialState,input,dataMode,watchList}=p
  const history=useMemo(()=>{
    const config={...defaults,programText,scene,initialState,input,dataMode,watchList,machine:'pipeline',forwarding:forward},rng=createRng(42)
    const state=labSimulator.initState(config,rng)
    if(state.kind!=='pipeline')return null
    const frames=[state.pipe]
    return (t:number)=>{
      let s=frames.at(-1)!
      while(s.cycle<t && s.cycle<320 && !pipelineSimulator.isDone(s)){
        s=pipelineSimulator.step(s,config,rng).state
        frames.push(s)
      }
      return frames[Math.min(t,frames.length-1)]
    }
  },[programText,scene,initialState,input,dataMode,watchList,forward])
  const pipe=history?.(n??host.cycle)
  if(!pipe)return null
  return <EvidenceCard title={tr("五段流水线", "Five-stage pipeline")} extra={<span>{tr("同源码 · ", "Same source · ")}{pipe.cycle}{tr(" 拍", " ")}</span>}>
    <div className="hm-inline"><label><input type="checkbox" checked={forward} onChange={e=>{setForward(e.target.checked);setN(0)}}/>{tr("旁路", "Forwarding")}</label>
    <button className="hm-link" onClick={()=>setN(Math.max(0,pipe.cycle-1))}>{tr("退一拍", "Back")}</button><button className="hm-link" disabled={pipelineSimulator.isDone(pipe)||pipe.cycle>=320} onClick={()=>setN(pipe.cycle+1)}>{tr("进一拍", "Step")}</button>
    <button className="hm-link" onClick={()=>setN(null)}>{tr("对齐主机拍号", "Sync to CPU cycle")}</button></div>
    <SmallTable cols={[tr("操作", "Operation"),'IF','ID','EX','MEM','WB']} rows={pipe.rows.map(r=>[r.text,...['IF','ID','EX','MEM','WB'].map(k=>r.marks.filter(m=>m.k===k).map(m=>m.c).join('/')||'—')])} empty={pipe.parseError??tr("等待首批取指", "Waiting for fetch")}/>
    <p>{pipe.runtimeError??pipe.recentEvents.filter(e=>e.t===pipe.cycle && ['stall','forward','flush'].includes(e.kind)).map(e=>e.message).join(' · ')}{tr("　冻结 ", "　Stalls ")}{pipe.stallCycles}{tr(" 拍 · 转发 ", " cycles · forwards ")}{pipe.forwardCount}{tr(" 次", " ")}</p>
  </EvidenceCard>
}
export function CourseBand({p,save,host}:{p:ParamValues;save:(patch:ParamValues)=>void;host:Host|null}){
  return <div className="hm-course">{host?<Five host={host} p={p}/>:<EvidenceCard title={tr("五段流水线", "Five-stage pipeline")}><p>{tr("五段机支持整数指令。当前浮点程序的执行时序见上方记分牌与 Tomasulo 对照。", "The five-stage model accepts integers. See the scoreboard and Tomasulo comparison for floating point.")}</p></EvidenceCard>}{(['classic','static','bundle','vector'] as const).map(kind=><CoursePanel key={kind} kind={kind} p={p} save={save} host={host}/>)}</div>
}
