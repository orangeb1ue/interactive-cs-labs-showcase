import { t as tr } from '../../language'
import { useState } from 'react'
import type { ParamValues } from '../../core/types'
import { cycleOf, labSimulator, type LabState } from './engine'
import { committed, type Host } from './host'
import { arrayTask, elementMapping, inputValues, specs, programImage } from './programs'
import { correct, machineLabel, output } from './observations'
import { TraceGrid } from './timeline'
import type { Anchor } from './task'
import { VECTOR_PROGRAM } from './trace'
import { EvidenceCard } from './evidence'

export type Baseline = { state: LabState; params: ParamValues; frames?:()=>readonly LabState[] }
function arbitration(frame:LabState|undefined){
  if(frame?.kind!=='host')return []
  const h=frame.host
  return [...h.cdb.map(d=>'CDB #'+d.id+(d.granted?tr(" 获准", " Granted"):tr(" 延后", " Delayed"))+' → '+d.wakes.map(w=>'#'+w.id+tr(".源", ".src")+(w.source+1)).join(tr("、", ", "))),
    ...h.dispatches.map(d=>tr("派发 #", "Dispatch #")+d.id+' '+(d.unit||d.reason))]
}
function hostEvents(h: Host) {
  const byCycle: string[][] = Array.from({length:h.cycle+1},()=>[])
  for (const r of h.rows) {
    for (const [time,label] of [[r.fetch,tr('取 ','Fetch ')+r.pc+' '+h.program[r.pc].text+(r.predicted === null ? '' : r.predicted?' T':' N')],[r.issue,tr("流出", "Issue")],
      [r.start,tr("启动 ", "Start ")+r.unit],[r.end,tr("执行完 ", "Finish ")+(r.fault ?? r.actual ?? r.value)],[r.ready,r.ready!==r.end?tr("广播 ", "Broadcast ")+r.value:tr('就绪','Ready')],[r.commit,tr("提交 ", "Commit ")+(r.addr===null?'':'M['+r.addr+'] ')+(r.value??'')],[r.squash,tr("撤销", "Squash")]] as const) {
      if (time !== null) byCycle[time].push('#'+r.id+' '+label)
    }
  }
  return byCycle
}
function elementCycle(s: LabState, p:ParamValues, element: number) {
  const address=elementMapping(p).addresses[element]
  if (s.kind==='representation') return s.run.points.find(e=>e.element===element && e.action==='store' && e.cycle<=s.cycle)?.cycle
  if (s.kind==='host') return committed(s.host).find(e=>s.host.program[e.pc].op==='sw' && e.addr===address)?.commit
  if (s.kind==='pipeline') {
    // 支持的数组程序均按元素次序写入，每项恰好一次。已冲刷的 Store 不会进入 MEM。
    return s.pipe.rows.filter(r=>s.pipe.program[r.index].op==='sw').flatMap(r=>r.marks.filter(m=>m.k==='MEM'))[element]?.c
  }
}
type LocalOp = {pc:number; text:string; id:number; stages:[string,number][]}
function localOps(state:LabState):LocalOp[] {
  if(state.kind==='pipeline')return state.pipe.rows.filter(r=>!r.marks.some(m=>m.k==='flush')).map(r=>({
    pc:r.index, text:r.text, id:r.seq, stages:r.marks.map(m=>[m.k,m.c]),
  }))
  if(state.kind!=='host')return []
  return state.host.rows.filter(r=>r.squash===null).map(r=>({
    pc:r.pc, text:state.host.program[r.pc].text, id:r.id,
    stages:([['取',r.fetch],['流',r.issue],['执',r.start],['完',r.end],['播',r.ready!==r.end?r.ready:null],['提',r.commit]] as [string,number|null][])
      .filter((v):v is [string,number]=>v[1]!==null),
  }))
}
function AlignedOps({base,state,threshold,seek}:{base:LabState;state:LabState;threshold:boolean;seek:(t:number)=>void}) {
  const [pc,setPC]=useState(threshold?4:0), [visit,setVisit]=useState(threshold?1:0)
  const runs=[localOps(base),localOps(state)]
  const options=new Map(runs.flat().map(r=>[r.pc,r.text]))
  const matching=runs.map(rows=>rows.filter(r=>r.pc===pc))
  const count=Math.max(visit+1,...matching.map(rows=>rows.length))
  return <div className="hm-alignment">
    <div className="hm-inline"><label>{tr("对齐源操作 ", "Align source ")}<select value={pc} onChange={e=>{setPC(Number(e.target.value));setVisit(0)}}>
      {!options.has(pc) && <option value={pc}>PC {pc}{tr(" · 尚未取指", " · not fetched")}</option>}
      {[...options].sort(([a],[b])=>a-b).map(([i,text])=><option value={i} key={i}>PC {i} · {text}</option>)}</select></label>
      <label>{tr("动态访问 ", "Dynamic visit ")}<select value={visit} onChange={e=>setVisit(Number(e.target.value))}>{Array.from({length:count},(_,i)=><option key={i} value={i}>{tr("第 ", "Cycle ")}{i+1}{tr(" 次", " ")}</option>)}</select></label></div>
    <div className="hm-classic">{matching.map((rows,i)=>{
      const r=rows[visit], machine=i?state:base
      return <div className="hm-lane" key={i}><strong>{i?tr("当前", "Active"):tr("参照", "Reference")} · {machineLabel(machine)} {r && '#'+r.id}</strong>
        <div className="hm-inline">{r?r.stages.map(([label,t])=>i?<button key={t+label} className="hm-link" onClick={()=>seek(t)}>{label} {t}</button>:<span key={t+label}>{label} {t}</span>):tr("截至观察拍没有对应项", "No matching operation by this cycle")}</div>
        {threshold && pc===4 && visit===1 && (machine.kind==='host' || machine.kind==='pipeline') && <span>{tr("当前 M[17] = ", "Current M[17] = ")}{(machine.kind==='host'?machine.host:machine.pipe).mem[17]}{tr("　计数 $6 = ", "　Count $6 = ")}{(machine.kind==='host'?machine.host:machine.pipe).regs[6]}</span>}
      </div>
    })}</div>
    <p>{tr("按同一 PC 的访问顺序匹配，已撤销项排除。在途访问仍可能被撤销。", "Match visits by PC, excluding squashed instructions. In-flight operations remain speculative.")}</p>
  </div>
}
export function Comparison({ base, s, p, restore, seek, saved, frames }: { base: Baseline; s: LabState; p: ParamValues; restore:()=>void; seek:(n:number)=>void; saved:boolean; frames?:()=>readonly LabState[] }) {
  const bp=base.params, bs=base.state, current=cycleOf(s), end=labSimulator.isDone(s)
  const sameInput = (s.kind==='host'||s.kind==='pipeline') && (bs.kind==='host'||bs.kind==='pipeline') ? JSON.stringify(programImage(p))===JSON.stringify(programImage(bp)) : JSON.stringify(inputValues(String(p.input))) === JSON.stringify(inputValues(String(bp.input)))
  const representation = (v: LabState) => v.kind==='representation' ? v.run.machine : 'scalar'
  const codeChanged = bp.programText!==p.programText || representation(s)!==representation(bs)
  const different = specs.filter(v=>!v.key.startsWith('course_') && v.key!=='scene' && v.key!=='programText' && !['input','initialState','watchList','dataMode','firstMistake','trialNote','programVersion','selectedInstance'].includes(v.key) && bp[v.key]!==p[v.key])
  const ma=elementMapping(bp),mb=elementMapping(p)
  const sameElements=!!ma.task && !!mb.task && JSON.stringify([ma.task,ma.addresses,ma.sources])===JSON.stringify([mb.task,mb.addresses,mb.sources])
  const comparable = sameInput && (p.programText===bp.programText || sameElements)
  const a=cycleOf(bs)*Number(bp.clock), b=current*Number(p.clock)
  const [element,setElement]=useState(0)
  const [basePC,setBasePC]=useState(0),[peerPC,setPeerPC]=useState(0)
  const [baseVisit,setBaseVisit]=useState(0),[peerVisit,setPeerVisit]=useState(0)
  const manualRuns=codeChanged?[localOps(bs),localOps(s)]:[]
  const manualPC=[basePC,peerPC],manualVisit=[baseVisit,peerVisit]
  const mapped=elementMapping(p).task?.values??[]
  const ea=Math.max(0,Math.min(element,mapped.length-1))
  let divergence: React.ReactNode = null
  if(s.kind==='host' && bs.kind==='host') {
    const old=hostEvents(bs.host), next=hostEvents(s.host)
    if(base.frames && frames){
      const af=base.frames(), bf=frames()
      for(let i=0;i<Math.min(af.length,bf.length);i++){
        old[i].push(...arbitration(af[i]))
        next[i].push(...arbitration(bf[i]))
      }
    }
    const oldImage=programImage(bp),newImage=programImage(p)
    for(const bank of ['regs','mem'] as const)for(const [i,value] of newImage[bank].entries())if(oldImage[bank][i]!==value){
      const label=bank==='regs'?'$'+i:'M['+i+']'
      old[0].push(label+'='+oldImage[bank][i]);next[0].push(label+'='+value)
    }
    const t=next.findIndex((events,i)=>i<old.length && JSON.stringify(events)!==JSON.stringify(old[i]))
    if(t>=0) {
      const before=old[t] ?? [], after=next[t]
      divergence=<p><button className="hm-link" onClick={()=>seek(t)}>{tr("首个事件分歧 · 第 ", "First difference · cycle ")}{t}{tr(" 拍", " ")}</button>{tr("　基线 ", "　Baseline ")}{before.filter(v=>!after.includes(v)).join(tr("、", ", ")) || tr("无额外事件", "No additional events")}{tr("　当前 ", "　Active ")}{after.filter(v=>!before.includes(v)).join(tr("、", ", ")) || tr("无额外事件", "No additional events")}</p>
    } else divergence=<p>{tr("截至第 ", "Through cycle ")}{Math.min(current,cycleOf(bs))}{tr(" 拍，两次运行的阶段事件一致。", " the stage events match.")}</p>
  }
  return <EvidenceCard title={saved?tr("基线对照", "Baseline comparison"):tr("A/B 对照", "A/B comparison")} extra={<button className="btn small" onClick={restore}>{saved?tr("恢复基线", "Restore baseline"):tr("切换到参照运行", "Switch to reference")}</button>}>
    <p>{[codeChanged?tr("代码已变", "Code changed"):tr("相同代码", "Same code"),sameInput?tr("相同输入", "Same inputs"):tr("输入已变", "Inputs changed"),different.length ? different.map(k=>k.label+' '+bp[k.key]+' → '+p[k.key]).join(tr("、", ", ")) : tr("相同机器配置", "Same machine")].join('　·　')}</p>
    <table><thead><tr><th>{tr("运行","Run")}</th><th>{tr("处理器","CPU")}</th><th>{tr("观察拍", "Cycle")}</th><th>{tr("可见结果", "Output")}</th><th>{tr("用时", "Time")}</th></tr></thead><tbody>
      {([[bs,bp,tr("基线", "Baseline")],[s,p,tr("当前", "Active")]] as const).map(([v,config,label])=><tr key={label}><td>{label}</td><td>{machineLabel(v)}</td><td>{cycleOf(v)}</td><td>[{output(v,config).join(', ')}]</td><td>{cycleOf(v)*Number(config.clock)} ns</td></tr>)}</tbody></table>
    {end && comparable && correct(bs,bp) && correct(s,p) && b>0 && <p>{tr("相同工作量加速比　", "Speedup for equal work　")}{a} / {b} = <strong>{(a/b).toFixed(2)}×</strong></p>}
    {divergence}
    {!sameInput && <p>{tr("输入　", "Input　")}{['host','pipeline'].includes(s.kind) && ['host','pipeline'].includes(bs.kind)?(['regs','mem'] as const).flatMap(bank=>{
      const prev=programImage(bp)[bank]
      return programImage(p)[bank].flatMap((v,i)=>v===prev[i]?[]:[(bank==='regs'?'$'+i:'M['+i+']')+' '+prev[i]+' → '+v])
    }).join(tr("，", ", ")):'['+String(bp.input)+'] → ['+String(p.input)+']'}</p>}
    {s.kind!==bs.kind && [s.kind,bs.kind].includes('pipeline') && <p>{tr("五段机按序单发射，乘法占一个 EX 拍，Store 在 MEM 写内存。主机每拍最多流出 ", "The five-stage CPU issues one instruction in order, multiplies in one EX cycle and stores in MEM. The speculative CPU issues up to ")}{String((s.kind==='host'?p:bp).issueWidth)}{tr(" 条，乘法延迟 ", " instructions per cycle, with multiply latency ")}{String((s.kind==='host'?p:bp).reservation==='repeat'?5:(s.kind==='host'?p:bp).mulLat)}{tr(" 拍，Store 到达 ROB 头才写内存。", " cycles. Stores update memory at the ROB head.")}</p>}
    {!codeChanged && [s.kind,bs.kind].every(k=>k==='host'||k==='pipeline') && <AlignedOps base={bs} state={s} threshold={p.scene==='threshold'} seek={seek}/>}
    {codeChanged && manualRuns.every(rows=>rows.length) && <div className="hm-alignment"><strong>{tr("手工对齐观察点", "Align manually")}</strong><div className="hm-classic">
      {manualRuns.map((rows,i)=>{
        const ops=new Map(rows.map(r=>[r.pc,r.text])),pc=ops.has(manualPC[i])?manualPC[i]:rows[0].pc
        const visits=rows.filter(r=>r.pc===pc),visit=Math.min(manualVisit[i],visits.length-1),row=visits[visit]
        return <div key={i}><label>{i?tr("当前操作", "Active operation"):tr("参照操作", "Reference operation")}<select value={pc} onChange={e=>{(i?setPeerPC:setBasePC)(Number(e.target.value));(i?setPeerVisit:setBaseVisit)(0)}}>{[...ops].map(([key,text])=><option value={key} key={key}>{text}</option>)}</select></label>
          <label>访问<select value={visit} onChange={e=>(i?setPeerVisit:setBaseVisit)(Number(e.target.value))}>{visits.map((r,n)=><option key={r.id} value={n}>{tr("第 ", "Cycle ")}{n+1}{tr(" 次 · #", " · #")}{r.id}</option>)}</select></label>
          <div className="hm-inline">{row.stages.map(([label,t])=>i?<button className="hm-link" key={label+t} onClick={()=>seek(t)}>{label} {t}</button>:<span key={label+t}>{label} {t}</span>)}</div></div>
      })}</div></div>}
    {arrayTask(p) && arrayTask(bp) && sameInput && <p><label>{tr("对齐元素 ", "Align element ")}<select value={ea} onChange={e=>setElement(Number(e.target.value))}>{mapped.map((_,i)=><option key={i} value={i}>A[{i}]</option>)}</select></label>{tr("　写入边界 · 基线 ", "　Store · baseline ")}{elementCycle(bs,bp,ea) ?? '—'}{tr(" 拍 / 当前 ", " / active ")}{elementCycle(s,p,ea) ?? '—'}{tr(" 拍", " ")}</p>}
  </EvidenceCard>
}

export function Classic({ state }: {state: Extract<LabState,{kind:'classic'}>}) {
  const { score, tom }=state
  return <div className="hm-classic">{(['score','tom'] as const).map(mode=>{
    const board=mode==='score', rows=board?score.rows:tom.rows, cycle=board?score.cycle:tom.cycle
    return <EvidenceCard key={mode} title={board?tr("经典记分牌", "Scoreboard"):tr("经典 Tomasulo", "Tomasulo")} extra={<span>{tr("第 ", "Cycle ")}{cycle}{tr(" 拍", " ")}</span>}>
      <p>{board?tr("写回前检查旧值是否已读。", "Check for unread values before writeback."):tr("加法站 3、乘除站 2。源值捕获后保留在站内。", "Three add and two multiply/divide stations retain captured values.")}{tr("　乘法部件 ", "　Multipliers ")}{score.cfg.mulUnits}{tr(" 个 · 乘 ", " · multiply ")}{score.cfg.mulLat}{tr(" 拍 · 除 40 拍 · Load ", " cycles · divide 40 cycles · load ")}{board?'1':'2'}{tr(" 拍", " ")}</p>
      <div className="hm-table-scroll"><table><thead><tr><th>{tr("指令", "Instruction")}</th><th>{tr("流出", "Issue")}</th><th>{board?tr("读操作数", "Read"):tr("捕获广播", "Capture")}</th><th>{tr("启动", "Start")}</th><th>结束</th><th>{tr("写回", "Writeback")}</th></tr></thead><tbody>
      {rows.map(r=><tr key={r.index}><td>{r.text}</td><td>{r.issue??'—'}</td><td>{'read' in r ? r.read??'—' : r.capturedAt.join(tr("、", ", "))||'—'}</td><td>{r.execStart??'—'}</td><td>{r.execEnd??'—'}</td><td>{r.write??('memWrite' in r?r.memWrite:null)??'—'}</td></tr>)}</tbody></table></div>
      <p>F6 = {board?score.regsF[6]:tom.regsF[6]}　{board?tr("WAR 暂缓 ", "WAR delay ")+score.warDeferralCycles+tr(" 拍", " "):tr("当前生产者 ", "Producer ")+(tom.regStatusF[6]??'—')}</p>
      <div className="hm-maps">{board?score.units.filter(u=>u.busy).map(u=><span key={u.id}>{u.id}　{u.qj??u.vj??'—'} / {u.qk??u.vk??'—'}　{u.rk && u.fk!==null && 'F'+u.fk+tr(" 尚待读取", " Unread")}</span>):
        Object.values(tom.stations).flat().filter(e=>!!e).map(e=><span key={e.tag}>{e.tag}　{e.qj??e.vj??'—'} / {e.qk??e.vk??'—'}　{e.sk && tr("第二源 ", "Second operand ")+e.sk}</span>)}</div>
      {board ? score.rows.filter(r=>r.warDeferred>0).map(r=><p key={r.index}>{r.text}{tr("　WAR 推迟写回 ", "　WAR blocks writeback ")}{r.warDeferred}{tr(" 拍", " ")}</p>) :
        tom.rows.filter(r=>r.op==='div.d' && r.write!==null).map(r=><p key={r.seq}>{r.text}　{tom.recentEvents.find(e=>e.t===r.write && e.actor===r.tag && e.kind==='write')?.message}</p>)}
    </EvidenceCard>
  })}</div>
}
export function Representation({state,latestCycle,seek,element,selectElement}:{state:Extract<LabState,{kind:'representation'}>;latestCycle:number;seek:(n:number)=>void;element:number;selectElement:(i:number)=>void}) {
  const {run,cycle}=state
  const [action,setAction]=useState<Anchor['action']>('load')
  const anchor={element,action}
  function setAnchor(next:Anchor){selectElement(next.element);setAction(next.action)}
  const [detail,setDetail]=useState<{cycle:number; text:string}|null>(null)
  return <div className="ilp-lab hm-alt"><EvidenceCard title={run.machine==='vliw'?tr("静态指令束与资源槽", "VLIW bundles"):tr("向量指令与元素交接", "Vector handoff")}>
    <p>{run.note}</p>{run.machine==='vector' && <pre>{VECTOR_PROGRAM}</pre>}
    <p><label>{tr("追踪元素 ", "Trace element ")}<select value={anchor.element} onChange={e=>setAnchor({...anchor,element:Number(e.target.value)})}>{run.task.values.map((_,i)=><option key={i} value={i}>A[{i}{tr("] · 第 ", "] · element ")}{i+1}{tr(" 个", " ")}</option>)}</select></label>{tr("　标量 A[0] 对应图中第 1 个元素。", "　Element 1 corresponds to A[0].")}</p>
    <div className="hm-inline">{run.points.filter(point=>point.element===element).map(point=><button className="hm-link" key={point.action} onClick={()=>{setAction(point.action);seek(point.cycle)}}>{point.boundary} · {point.cycle<=cycle?point.cycle+tr(" 拍", " "):tr("定位", "Go to")}</button>)}</div>
    <TraceGrid run={run} cycle={cycle} latestCycle={latestCycle} anchor={anchor} focus={false} focusedRow={null} onCycle={seek} onCell={e=>{
      seek(e.cycle);setDetail({cycle:e.cycle,text:e.cell?.detail??e.row.text})
      const a=e.cell?.anchors?.find(a=>a.element===anchor.element)??e.cell?.anchors?.[0]??e.row.anchor; if(a)setAnchor(a)
    }}/>
    {detail?.cycle===cycle && <p>{detail.text}</p>}
    <p>{run.points.filter(e=>e.element===anchor.element && e.cycle<=cycle).map(e=>e.boundary+' '+e.cycle+tr(" 拍 = ", " cycles = ")+e.value).join('　')}</p>
    {cycle===run.cycles && <p>{run.summary}</p>}
  </EvidenceCard></div>
}

