import { t as tr } from '../../language'
import { useMemo, useState, type ReactNode } from 'react'
import type { ParamValues } from '../../core/types'
import { createRng } from '../../core/rng'
import { labSimulator, type LabState } from './engine'
import { committed, hostDone, initHost, stepHost, type Entry, type Host } from './host'
import { wrongPathFault, arrayTask, inputValues, scenes, threshold } from './programs'
import { EvidenceCard } from './evidence'

type Locate = (id:number, cycle:number)=>void
type Props = {
  host:Host; history:Host; p:ParamValues; selected:number|null; branchId?:number; secondBranchId?:number
  pinned:boolean; pin:()=>void; predict:()=>void; locate:Locate
  change:(patch:ParamValues)=>void; reservation:()=>void
  element:number; selectElement:(index:number)=>void
}

function finish(p:ParamValues) {
  let h=initHost(p)
  while(!hostDone(h)) h=stepHost(h,p).state
  return h
}

function Node({title,detail,onClick,active}:{title:string;detail:ReactNode;onClick?:()=>void;active?:boolean}) {
  return <li><button className="hm-node" disabled={!onClick} aria-pressed={!!active} onClick={onClick}>
    <strong>{title}</strong><span>{detail}</span>
  </button></li>
}

function producer(h:Host,row:Entry|undefined,n:number) {
  if(row?.issue==null)return
  const tag=row.sources[n]?.producer
  if(tag!=null)return h.rows[tag]
  const reg=n===0?h.program[row.pc].src1:h.program[row.pc].src2
  if(reg==null || reg===0)return
  return h.rows.findLast(r=>r.id<row.id && r.commit!==null && r.commit<=row.issue! && h.program[r.pc].dest===reg)
}

function pathStore(host: Host, branch: Entry | undefined) {
  if (!branch) return
  const next = host.rows[branch.id + 1]
  if (next?.pc === 5) return next
  if (branch.predicted && branch.actual === false) {
    return host.rows.find(r => r.pc === 5 && r.fetch > branch.end!)
  }
}

function Threshold({host:h,history,p,branchId,secondBranchId,selected,pinned,pin,predict,locate}:Props) {
  const branches=h.rows.filter(r=>r.pc===4)
  const row=(!pinned && branches.find(r=>r.id===selected)) || h.rows[branchId ?? -1] || branches.at(-1)
  const source=producer(h,row,0)
  const score=producer(h,source,1), product=producer(h,score,0), load=producer(h,product,0)
  const store=pathStore(h,row)
  const recordedBranch=row && history.rows[row.id]
  const branchCycle=recordedBranch?.end ?? row?.fetch
  const recordedStore=pathStore(history,recordedBranch)
  const storeCycle=recordedStore?.squash!=null ? Math.max(recordedStore.fetch,recordedStore.squash-1) : recordedStore?.commit ?? recordedStore?.fetch
  const address=load?.addr!=null ? 16+load.addr : !row || row.id===secondBranchId ? 17 : null
  function nextValue() {
    if (!row) {predict();return}
    if(source?.ready!=null){locate(source.id,source.ready);return}
    let frame=h
    while (!hostDone(frame)) {
      const branch=frame.rows[row.id], origin=producer(frame,branch,0)
      if(origin?.ready!=null){locate(origin.id,origin.ready);return}
      if(branch.squash!==null)return
      frame=stepHost(frame,p).state
    }
  }
  function followOperands() {
    if(!row){predict();return}
    let frame=h
    while(!hostDone(frame) && frame.rows[row.id].end===null && frame.rows[row.id].squash===null)frame=stepHost(frame,p).state
    const compare=producer(frame,frame.rows[row.id],0), add=producer(frame,compare,1)
    const mul=producer(frame,add,0), read=producer(frame,mul,0)
    const next=[read,mul,add,compare].find(r=>r?.ready!=null && r.ready>h.cycle)
    if(next)locate(next.id,next.ready!)
    else if(frame.rows[row.id].end!=null)locate(row.id,frame.rows[row.id].end!)
  }
  const actual=row?.actual
  let branchDetail = tr("定位取指时的预测", "Inspect fetch prediction")
  if (row) {
    branchDetail = `${row.fetch} 拍预测 ${row.predicted ? 'T' : 'N'}`
    if (actual == null) {
      branchDetail += tr(" · 等待解析", " · unresolved")
      if (recordedBranch?.end != null) branchDetail += `${tr(" · 定位第 ", " · cycle ")}${recordedBranch.end}${tr(" 拍", " ")}`
    } else {
      branchDetail += ` → ${row.end}${tr(" 拍实际 ", " actual ")}${actual ? 'T' : 'N'}`
    }
  }
  const storeDetail = store?.squash!=null ? `${tr("第 ", "Cycle ")}${store.squash}${tr(" 拍撤销 · 查看前一拍", " squashed · previous cycle")}`
    : store?.commit!=null ? `${tr("第 ", "Cycle ")}${store.commit}${tr(" 拍写入", " stored")}`
    : storeCycle!=null && storeCycle>h.cycle ? `${tr("定位第 ", "Go to cycle ")}${storeCycle}${tr(" 拍", " ")}`
    : store ? tr("已取指 · 尚未提交", "Fetched · not committed") : tr("尚无这次写入", "No store yet")
  return <EvidenceCard title={tr("条件值怎样决定写入", "Conditional store")} extra={<button className="hm-link" aria-pressed={pinned} onClick={pin}>{pinned?tr("解除固定", "Unpin"):tr("固定这个问题", "Pin scenario")}</button>}>
    <ol className="hm-flow">
      <Node title={source?'#'+source.id+tr(" · 比较值", " · comparison"):tr("比较值 · SLT", "Comparison · SLT")} detail={source?.ready!=null?tr("第 ", "Cycle ")+source.ready+tr(" 拍广播 ", " broadcast ")+source.value:tr("跟着条件值走", "Follow comparison")} active={!!source && selected===source.id} onClick={row?nextValue:undefined}/>
      <Node title={row?'#'+row.id+tr(" · 条件分支", " · branch"):tr("第二轮条件分支", "Second branch")} detail={branchDetail} active={!!row && selected===row.id} onClick={row && branchCycle!=null?()=>locate(row.id,branchCycle):predict}/>
      <Node title={store?'#'+store.id+' · Store':tr("路径上的 Store", "Store on this path")} detail={storeDetail} active={!!store && selected===store.id} onClick={recordedStore && storeCycle!=null?()=>locate(recordedStore.id,storeCycle):undefined}/>
      <Node title={address===null?tr("输出地址待定", "Address pending"):'M['+address+'] = '+h.mem[address]} detail={tr("第 ", "Cycle ")+h.cycle+tr(" 拍已提交内存", " memory updated")+(store?.squash!=null?tr(" · 撤销的 Store 未写入", " · squashed store has no effect"):'')} onClick={row?()=>locate(store?.id ?? row.id,store?.commit ?? store?.squash ?? row.end ?? row.fetch):undefined}/>
    </ol>
    {row && <div className="hm-inline"><button className="hm-link" onClick={followOperands}>{tr("沿算式追下一步", "Follow data flow")}</button><button className="hm-link" onClick={()=>locate(row.id,row.fetch)}>{tr("回到预测点 · ", "Prediction · ")}{row.fetch}{tr(" 拍", " ")}</button></div>}
  </EvidenceCard>
}

function Chains({host,p,locate,reservation,change}:Props) {
  const otherII=Number(p.mulII)===1?4:1
  const [current,other]=useMemo(()=>[finish(p),finish({...p,mulII:otherII})],[p,otherII])
  const mul=current.rows.filter(r=>current.program[r.pc].op==='mul')
  const first=mul.find(r=>r.start!=null && other.rows[r.id]?.start!=null && r.start!==other.rows[r.id].start)
  const t=first?Math.min(first.start!,other.rows[first.id].start!):null
  const consumer=first && host.rows.find(r=>r.sources.some(v=>v.producer===first.id))
  return <EvidenceCard title={tr("第二条乘法何时能启动？", "When can the second multiply start?")}>
    {[current,other].map((trace,i)=>{
      const period=i?otherII:p.mulII
      const running=trace.rows.filter(r=>r.unit.startsWith('MUL') && r.start!<=host.cycle && (r.end ?? trace.cycle)>=host.cycle)
      return <div className="hm-lane" key={i}><strong>{i?tr("对照试算", "Alternative"):tr("当前运行", "Active run")}{tr(" · 间隔 ", " · interval ")}{String(period)}</strong>
        <div className="hm-band">{Array.from({length:Math.min(host.cycle,8)},(_,j)=>{
          const c=Math.max(1,host.cycle-7)+j
          const occupants=trace.rows.filter(r=>r.unit.startsWith('MUL') && r.start!<=c && r.end!>=c)
          return <div key={c} data-busy={!!occupants.length}><small>{c}{tr(" 拍", " ")}</small><b>{occupants.map(r=>'#'+r.id).join(' ' ) || '—'}</b></div>
        })}</div>
        <span>{tr("第 ", "Cycle ")}{host.cycle}{tr(" 拍　", " 　")}{running.map(r=>'#'+r.id+' '+r.unit+'（'+r.start+tr(" 拍启动）", " start)")).join(tr("、", ", ")) || tr("空闲", "Idle")}</span></div>
    })}
    <div className="hm-inline">{first && t!==null && <button className="hm-link" onClick={()=>locate(first.id,t)}>{tr("定位启动分歧 · 第 ", "First difference · cycle ")}{t}{tr(" 拍", " ")}</button>}
      <button className="hm-link" onClick={()=>change({mulII:otherII})}>{tr("用间隔 ", "Use interval ")}{otherII}{tr(" 运行 B", " in B")}</button>
      <button className="hm-link" onClick={reservation}>{tr("查看占用与试排", "Inspect reservations")}</button></div>
    {consumer && <p>#{first!.id} → <button className="hm-link" onClick={()=>locate(consumer.id,consumer.start ?? consumer.issue!)}>{tr("消费者 #", "Consumer #")}{consumer.id}</button></p>}
    {hostDone(host) && mul.length>0 && <p>{tr("末次乘法分别在 ", "Last multiplies start at ")}{mul.at(-1)?.start} / {other.rows[mul.at(-1)!.id]?.start}{tr(" 拍启动，随后仍需执行、广播并提交。当前程序用 ", " and still need to execute, broadcast and retire. Current run takes ")}{current.cycle}{tr(" 拍，对照试算用 ", " cycles. Alternative takes ")}{other.cycle} 拍。</p>}
  </EvidenceCard>
}

function ArrayQuestion({host:h,p,element,selectElement,locate}:Props) {
  const end=useMemo(()=>finish(p),[p])
  const values=inputValues(String(p.input)), prefix=p.scene==='prefix'
  const load=committed(end).find(r=>end.program[r.pc].op==='lw' && r.addr===element)
  const store=committed(end).find(r=>end.program[r.pc].op==='sw' && r.addr===element)
  const add=producer(end,store,1), prior=prefix && element>0?producer(end,add,0):undefined
  const ops=[[tr("读取输入", "Load input"),load,load?.end],[tr("产生加法结果", "Add"),add,add?.ready],[tr("提交写入", "Commit store"),store,store?.commit]] as const
  return <EvidenceCard title={prefix?tr("下一轮累加等谁？", "What blocks the next sum?"):tr("追踪同一元素的读、算、写", "Trace a load, add and store")}>
    <p><label>{tr("固定元素 ", "Pin element ")}<select value={element} onChange={e=>selectElement(Number(e.target.value))}>{values.map((v,i)=><option key={i} value={i}>A[{i}{tr("] · 输入 ", "] · input ")}{v}</option>)}</select></label></p>
    <ol className="hm-flow">{ops.map(([label,r,t])=><Node key={label} title={label} detail={r && t!=null && t<=h.cycle?'#'+r.id+tr(" · 第 ", " · cycle ")+t+tr(" 拍 · 值 ", " · value ")+r.value:tr("定位这次操作", "Locate operation")} onClick={r && t!=null?()=>locate(r.id,t):undefined}/>)}</ol>
    {prefix && (prior && add ? <p>{tr("上一轮累加 → 本轮累加　", "Previous sum → current sum　")}<button className="hm-link" onClick={()=>locate(add.id,add.start!)}>{tr("核对启动时的两个源", "Check both inputs at dispatch")}</button>
      {prior.ready!<=h.cycle && <button className="hm-link" onClick={()=>locate(prior.id,prior.ready!)}>{tr("追到 #", "Trace #")}{prior.id}{tr(" 的广播", " broadcast")}</button>}</p>:<p>{tr("选择相邻的下一项，检查它的 Load 和累加。", "Inspect the load and sum for the next element.")}</p>)}
  </EvidenceCard>
}

function Fault({host:h,p,locate}:Props) {
  const [guess,setGuess]=useState<boolean|null>(null)
  const end=useMemo(()=>finish(p),[p]), fault=end.rows.find(r=>r.fault), seen=h.rows[fault?.id ?? -1]
  const store=h.rows.find(r=>h.program[r.pc].op==='sw')
  return <EvidenceCard title={tr("发现除零后，处理器会停吗？", "Will division by zero halt execution?")}>
    <div className="hm-inline">{[true,false].map(v=><button className="btn small" key={String(v)} aria-pressed={guess===v} onClick={()=>setGuess(v)}>{v?tr("会停机", "Halt"):tr("继续执行", "Continue")}</button>)}</div>
    <ol className="hm-flow"><Node title={tr("执行部件检测", "Detection")} detail={seen?.fault?'#'+seen.id+' · '+seen.end+tr(" 拍发现", " detected")+seen.fault:tr("定位异常检测", "Locate detection")} onClick={fault?()=>locate(fault.id,fault.end!):undefined}/>
      <Node title={tr("ROB 处理", "ROB action")} detail={seen?.squash!=null?'#'+seen.id+' · '+seen.squash+tr(" 拍被分支撤销", " squashed by branch"):h.trap!=null?'#'+h.trap+' · '+h.cycle+tr(" 拍到达 ROB 头，精确停机", " precise halt at ROB head"):tr("查看提交或撤销边界", "Inspect commit or squash")} onClick={fault?()=>locate(fault.id,fault.squash ?? end.cycle):undefined}/></ol>
    <p>{tr("已提交前缀　", "Committed prefix　")}{committed(h).map(r=>'#'+r.id).join(tr("、", ", ")) || '空'}<br/>{tr("年轻 Store　", "Younger store　")}{store?'#'+store.id+(store.squash!=null?tr(" 已撤销", " Squashed"):store.commit!=null?tr(" 已提交", " Committed"):' 在途'):tr("尚未取指", "Not fetched")}　M[16] = {h.mem[16]}</p>
    {hostDone(h) && <p>{guess!==null && (guess===(h.trap!==null)?'预测正确。':tr("核对预测。", "Check prediction. "))}{h.trap!==null?tr("处理器因异常停机。", "Halted on exception."):tr("指令执行完毕，正常结束。", "Completed normally.")}</p>}
  </EvidenceCard>
}

export function renderSceneQuestion(props:Props) {
  if(props.p.scene==='threshold' && props.p.programText===threshold && inputValues(String(props.p.input)).length>=2)return <Threshold {...props}/>
  if(props.p.scene==='chains' && props.p.programText===scenes[2].source)return <Chains {...props}/>
  if(['elements','prefix'].includes(String(props.p.scene)) && props.p.dataMode!=='explicit' && arrayTask(props.p))return <ArrayQuestion {...props}/>
  if(props.p.scene==='fault' && [scenes[5].source,wrongPathFault].includes(String(props.p.programText)))return <Fault {...props}/>
  return null
}

export function ClassicSource({state,p,locate}:{state:Extract<LabState,{kind:'classic'}>;p:ParamValues;locate:(machine:'score'|'tom',id:number,t:number)=>void}) {
  const canonical=(text:string)=>text.replace(/#[^\n]*/g,'').replace(/\s+/g,'').toLowerCase()
  if(canonical(String(p.programText))!==canonical(scenes[1].source))return null
  function facts(s:typeof state,board:boolean) {
    if(board)return [s.score.rows[0]?.write,s.score.rows[4]?.read,s.score.rows[5]?.write]
    const [load,,,,div,add]=s.tom.rows
    const captured=div && load && (load.write!=null && load.write<=div.issue?div.issue:load.write)
    return [load?.write,captured,add?.write]
  }
  function go(board:boolean,i:number) {
    let frame=state
    const rng=createRng(42)
    while(facts(frame,board)[i]==null && !labSimulator.isDone(frame))frame=labSimulator.step(frame,p,rng).state as typeof state
    const at=facts(frame,board)[i]
    if(at!=null)locate(board?'score':'tom',[0,4,5][i],at)
  }
  return <EvidenceCard title={tr("老除法持有哪个 F6？", "Which F6 does the divide use?")}><div className="hm-classic">
    {[true,false].map(board=><div className="hm-lane" key={String(board)}><strong>{board?tr("记分牌 · 读操作数", "Scoreboard · operand read"):tr("Tomasulo · 捕获操作数", "Tomasulo · operand capture")}</strong>
      <span>{board?state.score.rows[0]?.unitId:state.tom.rows[0]?.tag}　M[34] → F6 → DIV.D</span><div className="hm-inline">
      {[tr("旧 Load 写回", "Older load writeback"),board?tr("除法读取 F6", "Divide reads F6"):tr("除法捕获 F6", "Divide captures F6"),tr("年轻 ADD 写回", "Younger ADD writeback")].map((label,i)=><button className="hm-link" key={label} onClick={()=>go(board,i)}>{label} · {facts(state,board)[i] ?? tr("定位", "Go to")}{facts(state,board)[i]!=null?tr(" 拍", " "):''}</button>)}</div>

    </div>)}</div></EvidenceCard>
}
