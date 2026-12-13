import { t as tr } from '../../language'
import { useMemo, useRef, useState } from 'react'
import type { ParamValues, StateViewProps } from '../../core/types'
import { parseProgram as fiveParse } from '../pipeline/engine'
import { PipelineView } from '../pipeline/view'
import { parseSProgram } from '../scoreboard/engine'
import { parseTProgram } from '../tomasulo/engine'
import { cycleOf, labSimulator, type LabState } from './engine'
import { Comparison, Representation } from './comparisons'
import { correct, machineLabel, output, outputLabel } from './observations'
import { EvidenceCard, ProcessorEvidence, Interval } from './evidence'
import { committed, hostDone, stepHost, type Host, type Entry } from './host'
import { ISA_HELP as integerHelp } from '../rob/isa'
import { ISA_HELP as floatHelp } from '../scoreboard/isa'
import { custom, declarations, imageText } from './program-data'
import { ObservationTable } from './observation-table'
import { defaults, presets, elementMapping, programImage, reference, arrayTask, compile, elementLoop, inputValues, prefixLoop, scenes, threshold, unfolded, wrongPathFault } from './programs'
import { ActualReservation, Reservation } from './reservation'
import { renderSceneQuestion } from './questions'
import { ClassicInspector } from './classic-inspector'
import type { InspectorMode } from './instruction-inspector'
import './workstation.css'

function sourceError(text: string, p: ParamValues) {
  if(p.scene === 'classic') {
    for(const parsed of [parseSProgram(text),parseTProgram(text)]) {
      if(!parsed.ok) return parsed.errors.map(e=>tr("第 ", "Line ")+e.line+tr(" 行 · ", " · ")+e.message).join('\n')
      if(!parsed.program.length) return tr("至少需要一条指令。", "Enter at least one instruction.")
    }
  } else {
    const error=compile(text).error
    if(error) return error
    if(p.machine === 'pipeline') {
      const result=fiveParse(text,true)
      if(!result.ok)return result.errors.map(e=>tr("第 ", "Line ")+e.line+tr(" 行 · ", " · ")+e.message).join('\n')
    }
  }
  return null
}
function Editor({ p, host, selected, select, load }: {p:ParamValues;host:Host|null;selected:number|null;select:(id:number)=>void;load:(patch:ParamValues,slot:'A'|'B')=>void}) {
  const source=String(p.programText), [draft,setDraft]=useState(source)
  const floatDraft = p.scene === 'classic' || /^\s*(?:l|s|add|sub|mul|div)\.d\b/im.test(draft.replace(/#[^\n]*/g,''))
  const scalar = !floatDraft
  const importingFloat = floatDraft && p.scene !== 'classic'
  const code = floatDraft ? draft.split(/\r?\n/).map(line=>{
    const hash=line.indexOf('#'), src=hash<0?line:line.slice(0,hash)
    return src.replace(/\\[ \t]*(?=$|(?:l|s|add|sub|mul|div)\.d\b)/gi,'\n').trimEnd() + (hash<0?'':line.slice(hash))
  }).join('\n') : draft
  const original=custom(p)?String(p.initialState ?? ''):imageText(programImage(p))
  const [initial,setInitial]=useState(original), [watches,setWatches]=useState(String(p.watchList ?? ''))
  const [appliedWatches,setAppliedWatches]=useState(String(p.watchList ?? ''))
  if(appliedWatches!==String(p.watchList ?? '')){
    const current=String(p.watchList ?? '')
    const added=current.split('\n').filter(line=>line && !appliedWatches.split('\n').includes(line))
    setWatches([watches,...added].filter(Boolean).join('\n'))
    setAppliedWatches(current)
  }
  const five=scalar?fiveParse(draft,true):null
  const error=sourceError(code,importingFloat?{...p,scene:'classic'}:p) ?? (scalar ? declarations(initial,true).error ?? declarations(watches,false).error : null)
  const patch:ParamValues={programText:code,programVersion:String(Number(p.programVersion||1)+1),selectedInstance:'',firstMistake:'',
    ...(importingFloat?{scene:'classic',machine:'host',input:scenes[1].input,dataMode:'',initialState:'',watchList:''}:{}),
    ...(scalar?{initialState:initial,watchList:watches,dataMode:'explicit'}:{})}
  const changed=source!==draft || initial!==original || watches!==String(p.watchList ?? '')
  return <details className="hm-details hm-editor" open><summary data-study="source">{tr("汇编源码与初值　", "Assembly & initial state　")}<span>{source.trim().split('\n').length}{tr(" 行", " lines")}</span></summary>
    <p>{importingFloat?tr("已识别浮点汇编。载入后将在记分牌与 Tomasulo 上对照运行，默认 M[34] = 35、M[45] = 46。", "Floating-point program. Compare scoreboarding with Tomasulo. Defaults are M[34] = 35 and M[45] = 46."):floatDraft?tr("F[i] = i+1，基址寄存器为零。输入覆盖 M[34]、M[45]。", "F[i] = i+1. Base registers start at zero. Inputs set M[34] and M[45]."):tr("32 位整数 · PC 为指令索引 · 64 字内存 · $0 恒零。也可粘贴浮点汇编。", "32-bit integers · PC indexes instructions · 64 words · $0 is zero. FP assembly also accepted.")}</p>
    <div className="hm-source-pair">{host && <div><strong>{tr("已载入源码", "Loaded")}</strong><ol className="hm-source-lines">{source.split('\n').map((line,i)=>{
      const instances=host.rows.filter(r=>host.program[r.pc].line===i+1)
      const current=instances.find(r=>r.id===selected), target=current ?? instances.findLast(r=>r.squash===null) ?? instances.at(-1)
      return <li key={i}><button className="hm-link" disabled={!target} aria-current={current?'true':undefined} onClick={()=>target && select(target.id)}>{line || '　'}</button></li>
    })}</ol></div>}<label>{tr("源程序草稿", "Draft")}<textarea value={draft} rows={Math.min(12,Math.max(5,draft.split('\n').length))} spellCheck={false} onChange={e=>setDraft(e.target.value)}/></label></div>
    {scalar && <div className="hm-inputs"><label>{tr("寄存器与内存初值", "Registers & memory")}<textarea rows={2} value={initial} placeholder={'$1=5\nM[0..2]=1,2,3'} onChange={e=>setInitial(e.target.value)}/></label>
      <label>{tr("固定观察与终态断言", "Watches & checks")}<textarea rows={2} placeholder={'M[27]=10\n$3'} value={watches} onChange={e=>setWatches(e.target.value)}/></label></div>}
    <details><summary>{tr("指令与机型兼容性", "Instruction compatibility")}</summary><pre>{scalar?integerHelp:floatHelp}</pre>{scalar && <p>{tr("每行一个初值或观察项。M[0..2]=1,2,3 设置连续内存，M[27]=10 断言终值，L3@2 固定源行第 2 次访问，E0 追踪首个映射到的元素。", "Enter one item per line. M[0..2]=1,2,3 initializes memory. M[27]=10 checks a final value. L3@2 pins the second visit to line 3. E0 tracks the first mapped element.")}</p>}{five && <p>{tr("五段机 · ", "Five-stage · ")}{five.ok?tr("可译码", "Supported"):five.errors.map(e=>tr("第 ", "Cycle ")+e.line+tr(" 行 ", " lines ")+e.message).join(' / ')}</p>}</details>
    {error && <pre role="alert">{error}</pre>}
    <div className="hm-inline"><button className="hm-link" onClick={()=>{setDraft('');setInitial('');setWatches('')}}>{tr("清空草稿", "Clear")}</button>
    <button className="btn" disabled={!!error} onClick={()=>load(patch,'A')}>{tr("校验并载入 A", "Check & load A")}</button>
    <button className="btn" disabled={!!error || !changed} onClick={()=>load(patch,'B')}>{tr("用此源码运行 B", "Run in B")}</button></div>
  </details>
}
type SearchHit = { cycle: number; id: number }
function findHost(s:Host,p:ParamValues,test:(s:Host,e:ReturnType<typeof stepHost>['events'])=>Entry|undefined): SearchHit | null {
  let next=s
  while(!hostDone(next)) {
    const step=stepHost(next,p)
    next=step.state
    const match=test(next,step.events)
    if(match)return {cycle:next.cycle,id:match.id}
  }
  return null
}

export function Workstation(props:StateViewProps<LabState>) {
  const {state:s,latestState=s,params:p,onSeek,onFinish,onChangeParams}=props
  const {study}=props
  const baseline=study?.baseline
  const [compareOpen,setCompareOpen]=useState(true)

  const [pinnedBranch,setPinnedBranch]=useState<number|null>(null)
  const [chosenBranch,setChosenBranch]=useState<number|null>(null)
  const [targetVersion,setTargetVersion]=useState(0)
  const [inspectorMode,setInspectorMode]=useState<InspectorMode>(p.selectedInstance === '' ? 'scene' : 'cycle')
  const [compareSaved,setCompareSaved]=useState(true)
  const [previous,setPrevious]=useState<SearchHit|null>(null)


  const resources=useRef<HTMLDivElement>(null)
  const [selected,setSelected]=useState<number|null>(()=>p.selectedInstance!=='' && p.selectedInstance!=null && Number.isInteger(Number(p.selectedInstance))?Number(p.selectedInstance):null)
  function remember(id:number|null){
    setSelected(id)
    const selectedInstance=id===null?'':String(id)
    if(selectedInstance!==p.selectedInstance)study?.annotate?.({selectedInstance})
  }
  const [notice,setNotice]=useState('')
  const [dispatchAnswer,setDispatchAnswer]=useState<{cycle:number; text:string}|null>(null)

  const [reservation,setReservation]=useState(false)
  const [guide,setGuide]=useState<{id:number; answer?:boolean}|null>(null)


  const scene=scenes.find(v=>v.id===p.scene)??scenes[0], cycle=cycleOf(s), done=labSimulator.isDone(s)
  const ref=useMemo(()=>p.scene!=='classic' && p.machine==='host'?reference(compile(String(p.programText)).program,programImage(p)):null,[p])
  const isCustom=custom(p)
  const latestCycle=cycleOf(latestState)
  const host=s.kind==='host'?s.host:null, values=inputValues(String(p.input))
  const hostHistory=latestState.kind==='host'?latestState.host:host
  const pinned=pinnedBranch!==null
  const branchId=pinnedBranch ?? chosenBranch ?? guide?.id
  const compareBase=(compareSaved ? baseline : study?.peer) ?? study?.peer ?? baseline
  const saved=!!baseline && compareBase===baseline
  function select(id:number, mode:InspectorMode='graph') {
    setInspectorMode(mode)
    remember(id)
    if (!pinned && host?.rows[id]?.pc===4 && p.programText===threshold) {
      setChosenBranch(id)
      if(guide?.id!==id && secondCondition()?.id===id)setGuide({id})
    }
  }
  function pinQuestion(){
    if (pinned) {setChosenBranch(pinnedBranch);setPinnedBranch(null);return}
    const current=branchId ?? host?.rows.findLast(row=>row.pc===4)?.id
    if(current!==undefined)setPinnedBranch(current)
    else enterGuide()
  }
  const change=(patch:ParamValues)=>onChangeParams?.({...p,...patch})
  const candidate=(patch:ParamValues)=>(study?.candidate ?? onChangeParams)?.({...p,...patch})
  function seek(n:number){if(n!==cycle)setPrevious({cycle,id:selected ?? -1});setNotice('');onSeek?.(n)}
  function locate(id:number,n:number){remember(id);setTargetVersion(v=>v+1);seek(n)}
  function openReservation(){setReservation(true);requestAnimationFrame(()=>resources.current?.scrollIntoView({block:'nearest'}))}
  function jump(kind:string) {
    if(!host)return
    const found=findHost(host,p,(h,events)=>{
      const event=events.find(e=>e.kind===kind)
      return event ? h.rows[Number(event.actor?.slice(1))] : undefined
    })
    if(found)locate(found.id,found.cycle)
    else setNotice(tr("从当前拍到停机，没有下一次", "No further ")+({broadcast:tr("广播", "Broadcast"),miss:tr("误预测", "Misprediction"),commit:tr("提交", "Commit")}[kind]??kind)+tr("。", "."))
  }
  function secondCondition() {
    if(!host)return
    // 推测回跳可能取到后来被撤销的“第二次访问”。以正确路径上的第二个条件分支对齐。
    const second = (h: Host) => committed(h).filter(row => row.pc === 4)[1]
    let frame = host
    while (!second(frame) && !hostDone(frame)) frame = stepHost(frame, p).state
    return second(frame)
  }
  function enterGuide() {
    const branch=secondCondition()
    if(!branch){setNotice(tr("该输入没有完成第二轮条件判断。", "This input did not reach a second condition."));return}
    setInspectorMode('scene')
    setGuide({id:branch.id,answer:guide?.id===branch.id?guide.answer:undefined});setPinnedBranch(branch.id);locate(branch.id,branch.fetch)
  }
  function reveal(answer:boolean) {
    if(!host || !guide)return
    const match=findHost(host,p,h=>h.rows[guide.id]?.end===h.cycle ? h.rows[guide.id] : undefined)
    if(!match)return
    setGuide({...guide,answer});locate(guide.id,match.cycle)
  }
  function followCount() {
    if (!host || !guide) return
    const count = (h: Host) => committed(h).find(row => row.pc === 6 && row.id > guide.id)
    const known = count(host)
    const hit = known ? { id: known.id, cycle: known.commit! } : findHost(host, p, count)
    if (hit) locate(hit.id,hit.cycle)
  }
  function predictDispatch(id: number | null) {
    if (!host || hostDone(host)) return
    const next = stepHost(host,p)
    const dispatched = next.state.rows.filter(r => r.start === next.state.cycle)
    const right = id === null ? dispatched.length === 0 : dispatched.some(r => r.id === id)
    const evidence = dispatched.map(r => '#' + r.id + ' → ' + r.unit + tr("（源值 ", "(inputs ") +
      (r.sources.map(v=>v.value).join(tr("、", ", ")) || tr("无", "none")) + tr("）", ")")).join(tr("，", ", "))
    const waiting = next.state.rob.map(tag=>next.state.rows[tag]).find(r=>r.wait)
    const reason = evidence || (waiting ? '#' + waiting.id + tr("：", " · ") + waiting.wait : tr("派发时没有就绪的在途指令", "No ready instruction at dispatch"))
    if(!right && !p.firstMistake)study?.annotate?.({firstMistake:tr("第 ", "Cycle ")+next.state.cycle+tr(" 拍，预测 ", " , predicted ")+(id===null?tr("无派发", "no dispatch"):'#'+id)+tr("；实际 ", ", actual ")+reason})
    setDispatchAnswer({cycle:next.state.cycle,text:(right?tr("预测正确。", "Correct. "):tr("核对派发结果。", "Check dispatch. ")) + reason})
    setSelected(dispatched[0]?.id ?? waiting?.id ?? null)
    seek(next.state.cycle)
  }
  const guided=guide && host?.rows[guide.id], valid=done && correct(s,p)
  const error=s.kind==='host'?s.host.error:s.kind==='classic'?s.score.parseError??s.tom.parseError??s.score.runtimeError??s.tom.runtimeError:s.kind==='pipeline'?s.pipe.parseError??s.pipe.runtimeError:s.run.error
  const mapping=elementMapping(p), array=arrayTask(p), repr=s.kind==='representation'
  const summary=host?committed(host):[]
  const canCompareFive = s.kind==='host' && fiveParse(String(p.programText),true).ok
  const firstComparison = !baseline && !study?.peer
  const expectedThreshold=p.scene==='threshold' && p.programText===threshold
  let question=scene.question
  if(s.kind==='representation')question=s.run.machine==='vector'?tr("首个与末个元素何时交接、何时写入？", "When are the first and last elements forwarded and stored?"):tr("哪一束发出最后一个操作，结果何时写回？", "Which bundle issues the last operation and when does it write back?")
  else if(expectedThreshold && values.length>=2)question=tr("每个输入先算 3x + 1，超过 4 才写入。中间的输出格 M[17] 会被第二轮改写吗？", "Store 3x + 1 only if it exceeds 4. Does the second iteration overwrite M[17]?")
  else if(p.scene==='fault' && p.programText===wrongPathFault)question=tr("分支解析前，年轻除法已经发现除零。处理器会在这里停机吗？", "A younger divide reports a fault before the branch resolves. Will it trap?")
  else if(p.programText!==scene.source && !array)question=tr("根据已载入的汇编，预测第一处等待和最后一次架构状态更新。", "Find the first stall and the final architectural update.")
  return <div className="hm-workstation">
    <div className="hm-controls"><section className="hm-head" tabIndex={-1} data-study="question"><div><span className="hm-machine">{tr("运行 ", "Run ")}{study?.slot ?? 'A'} · {machineLabel(s)}{tr(" · 程序 v", " · v")}{String(p.programVersion||1)}</span><h2>{isCustom?tr("自定义程序工作台", "Custom program"):scene.name}{!isCustom && p.programText!==scene.source && tr(" · 已改编", " · modified")}</h2>
      <p>{isCustom?tr("选择一条指令，追踪两个源的生产者、广播拍和提交拍。", "Select an instruction to trace producers, broadcasts and commits."):(tr("输入 [", "Input [")+values.join(', ')+']　·　'+question)}</p></div>
      <div className="hm-readouts"><div><small>{tr("周期", "Cycle")}</small><b>{cycle}</b></div>{host && <><div><small>{tr("提交 / 作废", "Commit / squash")}</small><b>{summary.length} / {host.rows.filter(r=>r.squash!==null).length}</b></div><div><small>{tr("提交 IPC", "Commit IPC")}</small><b>{cycle?(summary.length/cycle).toFixed(2):'—'}</b></div></>}</div>
    </section>
    <div className="hm-tools" data-study="compare" tabIndex={-1}>
      <button className="btn primary" disabled={done} onClick={onFinish}>{tr("运行到底", "Finish")}</button>
      <button className="btn" disabled={!cycle} onClick={()=>seek(cycle-1)}>{tr("上一拍", "Back")}</button>
      {cycle < latestCycle && <button className="btn" onClick={()=>seek(latestCycle)}>{tr("回到最新 · ", "Latest · ")}{latestCycle}{tr(" 拍", " ")}</button>}
      {host && <>{[['broadcast',tr("下次广播", "Next broadcast")],['miss',tr("下次误预测", "Next misprediction")],['commit',tr("下次提交", "Next commit")]].filter(([key])=>key!=='miss' || host.program.some(i=>i.unit==='branch')).map(([key,label])=><button className="btn" key={key} disabled={done} onClick={()=>jump(key)}>{label}</button>)}</>}
      {host && <><label>CDB <select aria-label={tr("主机广播宽度", "CDB width")} value={Number(p.cdbWidth)} onChange={e=>candidate({cdbWidth:Number(e.target.value)})}>{[1,2,3,4].map(v=><option key={v}>{v}</option>)}</select></label>
        <label>{tr("流出 ", "Issue ")}<select aria-label={tr("主机流出宽度", "Issue width")} value={Number(p.issueWidth)} onChange={e=>candidate({issueWidth:Number(e.target.value)})}><option>1</option><option>2</option></select></label></>}
      {previous && <button className="hm-link" onClick={()=>{remember(previous.id<0?null:previous.id);seek(previous.cycle)}}>{tr("上一观察点 · ", "Previous point · ")}{previous.cycle}{tr(" 拍", " ")}</button>}
      <button className="btn" data-study-entry={firstComparison && !canCompareFive?'compare':undefined} onClick={()=>{study?.save();setCompareSaved(true);setCompareOpen(true)}}>{baseline?tr("替换基线", "Replace baseline"):tr("保存基线", "Save baseline")}</button>
      {study?.peer && <button className="btn" onClick={study.switchSlot}>{tr("返回运行 ", "Run ")}{study.slot==='B'?'A':'B'} · {machineLabel(study.peer.state)} · {cycleOf(study.peer.state)}{tr(" 拍", " ")}</button>}
      {(baseline || study?.peer) && <button className="hm-link" data-study-entry="compare" aria-expanded={compareOpen} onClick={()=>setCompareOpen(!compareOpen)}>{tr("查看对照", "Compare")}</button>}
    </div>
    <div className="hm-tools hm-alternatives">
      <label>{tr("载入实验样本 ", "Sample ")}<select aria-label={tr("程序与实验样本", "Program samples")} value={String(p.scene)} onChange={e=>{
        const sample=scenes.find(v=>v.id===e.target.value)
        onChangeParams?.(sample?{...defaults,...presets[scenes.indexOf(sample)].values}:{...defaults})
      }}><option value="custom">{tr("自定义程序", "Custom program")}</option>{scenes.map(v=><option key={v.id} value={v.id}>{v.name}</option>)}</select></label>
      {p.scene!=='classic' && <><button className="btn small" disabled={s.kind==='host'} onClick={()=>change({machine:'host'})}>{tr("推测执行主机", "Speculative CPU")}</button>
        <button className="btn small" data-study-entry={firstComparison && canCompareFive?'compare':undefined} disabled={s.kind==='pipeline' || !fiveParse(String(p.programText),true).ok} title={tr("五段机支持 $0–$9、单拍整数乘法、ALU、访存及分支", "Registers $0–$9, single-cycle multiply, ALU, memory and branches")} onClick={()=>change({machine:'pipeline'})}>{tr("同源码五段机", "Five-stage CPU")}</button></>}
      {array && !isCustom && ['prefix','elements'].includes(String(p.scene)) && <>{[[false,tr("展开原序", "Unroll")],[true,tr("展开重排", "Unroll & reorder")]].map(([reorder,label])=><button key={String(label)} className="btn small" onClick={()=>change({programText:unfolded(values,p.scene==='prefix',Boolean(reorder)),machine:repr?'host':String(p.machine)})}>{label}</button>)}
        <button className="btn small" onClick={()=>change({programText:p.scene==='prefix'?prefixLoop:elementLoop,machine:repr?'host':String(p.machine)})}>{tr("载入标量循环", "Scalar loop")}</button>
        </>}
        {mapping.task && !mapping.task.recurrence && ['vliw','vector'].map(m=><button className="btn small" key={m} disabled={p.machine===m} onClick={()=>change({machine:m})}>{m==='vliw'?tr("同任务 VLIW", "VLIW"):tr("同任务向量机", "Vector")}</button>)}
      {p.scene==='fault' && <button className="btn small" onClick={()=>change({programText:p.programText===wrongPathFault?scene.source:wrongPathFault})}>{p.programText===wrongPathFault?tr("载入正确路径异常", "Fault on correct path"):tr("把除零放入错误路径", "Move fault to wrong path")}</button>}
      {host?.program.some(i=>i.op==='mul') && <button className="btn small" aria-expanded={reservation} onClick={()=>setReservation(!reservation)}>{tr("乘法部件预约表", "Multiplier reservations")}</button>}

    </div>
    </div><div hidden={!reservation} ref={resources} className="ilp-lab hm-resource">{reservation && host && <ActualReservation host={host} p={p} locate={locate}/>}<Reservation onApply={pattern=>candidate({reservation:pattern===0?'repeat':'linear',...(pattern===1?{mulLat:3}:{}),mulII:1})}/></div>


    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert" className="notice">{error}{ref && !ref.finished && tr("　顺序解释器达到 1024 条指令预算。", "　Reference limit of 1,024 instructions reached.")}</p>}
    {expectedThreshold && !isCustom && host && values.length>=2 && <div className="hm-guide">
      <button className="hm-link" data-study-entry="question" onClick={enterGuide}>{tr("定位第二轮预测", "Find second prediction")}</button>
      {guided && guide && guided.squash===null ? guided.actual===null ? <><span>#{guide.id}{tr(" 等待判定。M[17] 最终会被本轮覆盖吗？", " pending. Will this iteration overwrite M[17]?")}</span>
        <button className="btn small" onClick={()=>reveal(true)}>{tr("会写入", "Write")}</button><button className="btn small" onClick={()=>reveal(false)}>{tr("保留原值", "Keep value")}</button></> :
        <><span>{guide.answer!==undefined && (guide.answer===!guided.actual?tr("预测正确。", "Correct. "):tr("对照本拍方向。", "Check actual direction."))}#{guide.id}{tr(" 实际", " Actual")}{guided.actual?tr("跳过写入", "skips store"):tr("执行写入", "executes store")}{tr("。当前 M[17] = ", ". M[17] = ")}{host.mem[17]}{tr("。", ".")}</span>
          <button className="hm-link" onClick={followCount}>{tr("追踪本轮计数提交", "Follow counter commit")}</button></> :
        <span>{tr("跟踪中间输出格 M[17] 与独立计数 $6。", "Track the middle output word M[17] and the independent counter $6.")}</span>}
    </div>}
    <div className={host?'hm-main':'hm-program'}>
    {!repr && <Editor key={JSON.stringify([p.scene,p.programText,p.machine])} p={p} host={host} selected={selected} select={select} load={(patch,slot)=>slot==='A' && study?.loadA?study.loadA({...p,...patch}):candidate(patch)}/>}
    {host && <ProcessorEvidence models={null} observation={<ObservationTable host={host} p={p} reference={ref} locate={locate} pin={label=>{
      if(!declarations(String(p.watchList ?? ''),false).cells.some(c=>c.label===label))study?.annotate?.({watchList:[p.watchList,label].filter(Boolean).join('\n')})
    }}/>} slot={(study?.slot ?? 'A')+tr(" · 主机", " · CPU")} events={props.events} s={host} history={hostHistory ?? host} p={p} selected={selected} select={select} targetVersion={targetVersion} seek={seek}
      inspectorMode={inspectorMode} changeMode={setInspectorMode} locate={locate}
      question={renderSceneQuestion({host, history:hostHistory ?? host, p, selected, branchId, secondBranchId:guide?.id, pinned, pin:pinQuestion, locate, predict:enterGuide, reservation:openReservation, change:candidate, element:Math.min(study?.element ?? 0,values.length-1), selectElement:i=>study?.selectElement(i)})} />}
    </div>
    {s.kind==='pipeline' && <><p className="hm-guide">{tr("五段机沿用 IF / ID / EX / MEM / WB。整数乘法在一个 EX 拍内完成，Store 在 MEM 写内存。时钟周期 ", "IF / ID / EX / MEM / WB. Multiply takes one EX cycle. Stores write in MEM. Clock ")}{String(p.clock)} ns。</p><PipelineView {...props} study={undefined} state={s.pipe} latestState={latestState.kind==='pipeline'?latestState.pipe:undefined} params={undefined as never}/></>}
    {s.kind==='classic' && <ClassicInspector state={s} history={latestState.kind==='classic'?latestState:s} seek={seek} p={p} initial={values}
      models={null}/>}
    {s.kind==='representation' && <Representation state={s} latestCycle={latestCycle} seek={seek} element={Math.min(study?.element ?? 0,s.run.task.values.length-1)} selectElement={i=>study?.selectElement(i)}/>}

    {done && !error && <EvidenceCard title={ref && !ref.finished?tr("顺序解释器达到 1024 条指令预算 · 验证未完成", "Reference limit reached after 1,024 instructions. Verification incomplete."):valid?tr("终态校验通过", "Final state verified"):tr("终态校验失败", "Final state mismatch")} extra={<span>{tr("第 ", "Cycle ")}{cycle}{tr(" 拍 · ", " · ")}{cycle*Number(p.clock)} ns</span>}>
      <p>{outputLabel(p)}　<strong>[{output(s,p).join(', ')}]</strong>{host && <>{tr("　提交 ", "　Commit ")}{summary.length}{tr(" 条 · ", " instructions · ")}{host.trap!==null?tr("精确异常，核对故障前缀", "Precise exception. Check the committed prefix."):tr("寄存器与内存已对照顺序解释器", "Registers and memory checked against the sequential interpreter")}{expectedThreshold && !isCustom && tr(" · 计数 ", " · Count ")+host.regs[6]}</>}</p>
      {host && <div className="hm-inline">{[
        {name:tr("首次广播", "First broadcast"),row:host.rows.filter(r=>r.ready!==null && r.ready!==r.end).sort((a,b)=>a.ready!-b.ready!)[0],field:'ready' as const},
        {name:tr("首次内存提交", "First store commit"),row:summary.find(r=>host.program[r.pc].op==='sw'),field:'commit' as const},
        {name:tr("错误路径 Store", "Wrong-path store"),row:host.rows.find(r=>host.program[r.pc].op==='sw' && r.squashReason==='branch'),field:'squash' as const},
      ].map(({name,row,field})=>row && <button className="hm-link" key={name} onClick={()=>locate(row.id,row[field]!)}>{name} · #{row.id} / {row[field]}{tr(" 拍", " ")}</button>)}</div>}
    </EvidenceCard>}
    {host && <>
    <div className="hm-metrics"><Interval s={host} p={p} locate={locate}/><details className="hm-details"><summary>{tr("预测下一拍 · 哪条指令能派发？", "Which instruction can start next cycle?")}</summary>
      {dispatchAnswer?.cycle===cycle && <p role="status">{dispatchAnswer.text}</p>}
      {p.firstMistake && <p>{tr("首次误判 · ", "First miss · ")}{p.firstMistake}</p>}
      <button className="hm-link" onClick={()=>candidate({...defaults,scene:'custom',programText:'loop: lw $1,0($2)\naddi $3,$1,2\nslt $4,$3,$8\nbeq $4,$0,skip\nsw $3,27($0)\nskip: addi $2,$2,1\nbne $2,$9,loop',initialState:'M[0..2]=5,-2,8\nM[27]=-1\n$8=0\n$9=3',watchList:'M[27]=-1'})}>{tr("载入陌生循环到 B · 保护 M[27]", "Load another loop in B and watch M[27]")}</button>

      {!done && <><p>{tr("选择一条能启动的指令，再核对部件与源值。", "Pick an instruction and check its unit and operands.")}</p><div className="hm-inline">
        {host.rob.map(id=>host.rows[id]).filter(r=>r.start===null).map(r=><button className="btn small" key={r.id} onClick={()=>predictDispatch(r.id)}>#{r.id}　{host.program[r.pc].text}</button>)}
        <button className="btn small" onClick={()=>predictDispatch(null)}>{tr("没有指令能启动", "None")}</button></div></>}
    </details></div></>}
    {compareOpen && compareBase && <>{baseline && study?.peer && <label>{tr("参照运行 ", "Reference run ")}<select value={saved?'saved':'peer'} onChange={e=>setCompareSaved(e.target.value==='saved')}><option value="saved">{tr("固定的基线", "Saved baseline")}</option><option value="peer">{tr("另一个运行的当前拍", "Other run")}</option></select></label>}<Comparison frames={study?.frames} saved={saved} base={compareBase} s={s} p={p} seek={seek} restore={saved?study!.restore:study!.switchSlot}/></>}
    {host && <details className="hm-details"><summary>{tr("每拍时序与访存规则", "Cycle and memory ordering")}</summary><p>{tr("先从 ROB 头提交，再派发拍初已就绪的指令，执行末拍解析分支。恢复清除年轻指令，本拍停止取指。随后最老的已完成结果竞争 CDB，消费者下一拍可派发。最后按序流出、取指，取指队列容量为 4。", "The ROB retires first. Dispatch uses operands ready at cycle start. Branches resolve at execution end. Recovery flushes younger instructions and stops fetch for the cycle. Oldest completed results win the CDB. Consumers can dispatch next cycle. In-order issue and fetch follow. The fetch queue holds four instructions.")}</p><p>{tr("流出指分配保留站与 ROB，同拍第二条可见第一条建立的映射。访存指令须等更老的 Store 提交。独立 Load 可在不同端口重叠执行，各自在末执行拍读内存。Store 还须等更老的 Load 完成，提交时才写内存。直接目标模式在取指时给出目标，冷启动 BTB 模式在首次预测跳转未命中时等待分支解析。32 位补码运算，整数除法向零截断。分支按序解析。", "Issue allocates reservation stations and ROB entries. The second instruction sees the first rename in the same cycle. Memory operations wait for older stores to commit. Independent loads can overlap across ports and read at execution end. Stores also wait for older loads to finish and write at commit. A cold BTB miss on a predicted taken branch delays fetch until resolution. Arithmetic uses signed 32-bit integers and division truncates toward zero. Branches resolve in order.")}</p></details>}
  </div>
}
