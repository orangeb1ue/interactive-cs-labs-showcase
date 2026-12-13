import { t as tr } from '../../language'
import { useState } from 'react'
import { SmallTable } from './course-band'
import { EvidenceCard } from './evidence'

const profiles=[
  {name:tr("五段", "Five stages"),stages:['IF','ID','EX','MEM','WB'],delays:[2,2,2,3,1],loadGap:1,redirect:2},
  {name:tr("R4000 八段", "R4000 · eight stages"),stages:['IF','IS','RF','EX','DF','DS','TC','WB'],delays:[1,1,2,2,1,1,1,1],loadGap:2,redirect:3},
]
function depthTrace(deep:boolean, taken:boolean){
  const p=profiles[Number(deep)]
  // Full forwarding, cache hit. Freeze consumer before EX until the load arrives.
  const ex=p.stages.indexOf('EX'), control=2+p.loadGap+1
  const starts=[1,2,control,control+(taken?p.redirect+1:1)]
  return {profile:p,rows:starts.map((start,i)=>p.stages.map((_,j)=>start+j+(i===1 && j>=ex?p.loadGap:0)))}
}
function Deep(){
  const [deep,setDeep]=useState(true),[taken,setTaken]=useState(true),[overhead,setOverhead]=useState(0.25)
  const {profile,rows}=depthTrace(deep,taken)
  const [times,setTimes]=useState(profiles.map(p=>[...p.delays]))
  const delays=times[Number(deep)],period=Math.max(...delays)+overhead,last=rows.at(-1)!.at(-1)!
  return <EvidenceCard wide title={tr("流水深度与时钟", "Pipeline depth & clock")} extra={<span>{tr("独立例题 · ", "Example · ")}{last}{tr(" 拍排空", " cycles")}</span>}>
    <div className="hm-inline"><select aria-label={tr("段划分", "Pipeline")} value={Number(deep)} onChange={e=>setDeep(!!Number(e.target.value))}>{profiles.map((p,i)=><option key={p.name} value={i}>{p.name}</option>)}</select>
    <label><input type="checkbox" checked={taken} onChange={e=>setTaken(e.target.checked)}/>{tr("转移到目标", "Branch taken")}</label>
    <label>{tr("寄存器开销 ns ", "Register overhead (ns) ")}<input type="number" min={0} max={10} step={0.05} value={overhead} onChange={e=>setOverhead(Math.max(0,Math.min(10,Number(e.target.value))))}/></label></div>
    <SmallTable cols={[tr("指令 / 拍", "Instruction / cycle"),...profile.stages]} rows={[[ tr("段时延 ns", "Stage latency (ns)"),...delays.map((v,j)=><input key={j} aria-label={profile.stages[j]+tr(" 时延", " Latency")} type="number" min={0.1} step={0.1} value={v} onChange={e=>setTimes(times.map((row,i)=>i!==Number(deep)?row:row.map((old,k)=>k!==j?old:Math.max(.1,Number(e.target.value)))))}/>)],...rows.map((r,i)=>[['LW R1','ADD R2,R1,R1','BNE R4,R0',taken?tr("目标 ADD", "Target ADD"):tr("顺序 ADD", "Sequential ADD")][i],...r])]}/>
    <p>{tr("Load 后紧邻消费者冻结 ", "Load-use stall ")}{profile.loadGap}{tr(" 拍。缓存命中、全旁路，转移后等待目标，不填延迟槽。示例段时延可编辑。", " cycles. Cache hits and full forwarding. Wait for the target without a delay slot. Stage latencies are editable. ")}{last}{tr(" 拍 × ", " cycles × ")}{period.toFixed(2)} ns = {(last*period).toFixed(2)} ns.</p>
  </EvidenceCard>
}
function Multifunction(){
  const [mixed,setMixed]=useState(true),[distance,setDistance]=useState(1)
  const paths=[[1,2,3,1,3],[1,3,2]]
  const collision=paths[1].flatMap((stage,i)=>paths[0][i+distance]===stage?[{stage,t:i+distance+1}]:[])
  const blocked=collision.length>0||(!mixed && distance<paths[0].length)
  const allowed=[1,2,3,4,5,6].filter(d=>(mixed||d>=paths[0].length)&&!paths[1].some((stage,i)=>paths[0][i+d]===stage))
  return <EvidenceCard title={tr("多功能段预约", "Stage reservations")} extra={<span>{tr("独立试排 · A 后启动 B", "Start B after A")}</span>}>
    <div className="hm-inline"><label>{tr("方式", "Mode")}<select value={mixed?'dynamic':'static'} onChange={e=>setMixed(e.target.value==='dynamic')}><option value="dynamic">{tr("动态混流", "Dynamic")}</option><option value="static">{tr("静态，排空后切换", "Drain before switching")}</option></select></label>
    <label>{tr("启动间隔", "Start interval")}<select value={distance} onChange={e=>setDistance(Number(e.target.value))}>{[1,2,3,4,5,6].map(i=><option key={i}>{i}</option>)}</select></label></div>
    <SmallTable cols={[tr("段", "Stage"),...Array.from({length:Math.max(5,distance+3)},(_,i)=>String(i+1))]} rows={[1,2,3].map(s=>['S'+s,...Array.from({length:Math.max(5,distance+3)},(_,t)=>[paths[0][t]===s?'A':'',paths[1][t-distance]===s?'B':''].filter(Boolean).join('+')||'—')])}/>
    <p>{blocked?tr("禁止启动 · ", "Blocked · ")+(collision.map(c=>tr("第 ", "Cycle ")+c.t+tr(" 拍 S", " · S")+c.stage+tr(" 冲突", " conflict")).join(tr("、", ", "))||tr("A 尚未排空", "A still in flight")):tr("两项可以按此间隔启动", "Both starts permitted")}{tr("。可选间隔 ", ". Intervals ")}{allowed.join(tr("、", ", "))}{tr(" 拍。"," cycles.")}</p>
  </EvidenceCard>
}
function ChainSlot(){
  const [delay,setDelay]=useState(0),[vl,setVl]=useState(4),[length,setLength]=useState(8)
  const first=4,slot=first,consumer=delay===0?slot:Math.max(slot+delay,first+vl)
  return <EvidenceCard title={tr("Cray-1 链接窗口", "Cray-1 chaining")} extra={<span>{tr("独立例题 · 单通道", "Single lane")}</span>}>
    <div className="hm-inline"><label>{tr("消费者部件晚到", "Consumer delay")}<select value={delay} onChange={e=>setDelay(Number(e.target.value))}>{[0,1,2].map(n=><option key={n} value={n}>{n}{tr(" 拍", " ")}</option>)}</select></label><label>VL<select value={vl} onChange={e=>setVl(Number(e.target.value))}>{[3,4,8].map(n=><option key={n}>{n}</option>)}</select></label></div>
    <label>{tr("总元素数 ", "Elements ")}<select value={length} onChange={e=>setLength(Number(e.target.value))}>{[4,8,10,17].map(n=><option key={n}>{n}</option>)}</select></label>
    <SmallTable cols={[tr("元素", "Element"),tr("分段 / VL", "Segment / VL"),tr("生产者到达", "Arrival"),tr("消费者取值", "Consumer read"),tr("加法结果", "Sum")]} rows={Array.from({length},(_,i)=>{
      const segment=Math.floor(i/vl),local=i%vl,size=Math.min(vl,length-segment*vl)
      const offset=segment*(consumer+vl-1+3),start=delay===0?first:Math.max(first+delay,first+size)
      return [i,(segment+1)+' / '+size,offset+first+local,offset+start+local,offset+start+local+3]
    })}/>
    <p>{tr("各段排空后启动下一段，尾段缩短 VL。教学设定首元素第 4 拍可用，加法延迟 3 拍。", "Segments run in sequence. The last VL may be shorter. First element at cycle 4, add latency 3.")}{delay?tr("错过链接窗口，等整条向量释放。", "Missed window. Wait for vector release."):tr("首元素到达时发射，随后逐元素交接。", "Issue on first arrival and forward each element.")}</p>
  </EvidenceCard>
}
export function TimingStudies(){return <div className="hm-timing"><Deep/><Multifunction/><ChainSlot/></div>}
