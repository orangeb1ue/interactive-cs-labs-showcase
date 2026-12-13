import { t as tr } from '../../language'
import { createContext, useContext, useLayoutEffect, useEffect, useRef, useState, type ReactNode } from 'react'
import type { ParamValues, SimEvent } from '../../core/types'
import { committed, hostDone, type Entry, type Host } from './host'
import { custom, declarations } from './program-data'
import { inputValues } from './programs'
import { PanelLayout } from './panel-layout'
import { InstructionInspector, type InspectorMode } from './instruction-inspector'
import { explainCycle } from './cycle-explanation'
import './evidence.css'

const phases = {
  fetch: [tr("取", "F"), tr("取指", "Fetch")], issue: [tr("流", "I"), tr("分配与换名", "Issue & rename")], wait: [tr("等", "W"), tr("等待派发", "Wait")],
  exec: [tr("执", "EX"), tr("执行", "Execute")], finish: [tr("完", "E"), tr("执行结束", "Finish")], cdb: [tr("候", "Q"), tr("等待 CDB", "Wait for CDB")],
  write: [tr("播", "B"), tr("广播", "Broadcast")], branch: [tr("判", "BR"), tr("分支解析", "Resolve branch")], commit: [tr("提", "C"), tr("顺序提交", "Commit")],
  squash: [tr("撤", "X"), tr("作废", "Squash")], fault: [tr("错", "!"), tr("检测到异常", "Fault detected")], trap: [tr("陷", "T"), tr("处理器陷入异常", "Trap")],
  idle: ['·', tr("本拍无阶段变化", "No transition")], replay: ['↗', tr("跳转到已记录的拍", "Jump to recorded cycle")],
} as const
type Phase = keyof typeof phases
const phaseEvents = [
  ['fetch', 'fetch'], ['issue', 'issue'], ['start', 'exec'], ['end', 'finish'],
  ['ready', 'write'], ['commit', 'commit'], ['squash', 'squash'],
] as const
const legend = ['fetch', 'issue', 'wait', 'exec', 'finish', 'cdb', 'write', 'branch', 'commit', 'squash', 'replay'] as const

function phaseMarks(r: Entry, cycle: number, host: Host): Phase[] {
  const marks = phaseEvents.flatMap(([key, phase]): Phase[] => {
    if (r[key] !== cycle || (key === 'ready' && r.end === cycle)) return []
    if (key === 'end' && r.actual !== null) return ['branch']
    if (key === 'end' && r.fault) return ['fault']
    return [phase]
  })
  if (marks.length) return marks
  if (host.trap === r.id && cycle === host.cycle) return ['trap']
  if (cycle < r.fetch || cycle > (r.squash ?? r.commit ?? host.cycle)) return []
  if (r.start !== null && r.start < cycle && (r.end === null || cycle < r.end)) return ['exec']
  if (r.issue !== null && cycle > r.issue && (r.start === null || r.start > cycle)) return ['wait']
  if (r.end !== null && cycle > r.end && (r.ready === null || r.ready > cycle)) return ['cdb']
  return ['idle']
}

const rowRoles = { selected: tr("选中", "Selected"), producer: tr("生产者", "Producer"), consumer: tr("消费者", "Consumer"), squashed: tr("撤销", "Squashed") } as const
const HostFrame=createContext('')
export function EvidenceCard({ title, panelKey = title, wide, extra, showFrame = true, children }: {title: string; panelKey?: string; wide?: boolean; extra?: ReactNode; showFrame?: boolean; children: ReactNode}) {
  const frame=useContext(HostFrame)
  const card=useRef<HTMLElement>(null), trigger=useRef<HTMLButtonElement>(null)
  const slot = useRef<HTMLDivElement>(null)
  const [expanded, setExpanded] = useState(false)
  const offsets = useRef<{ el: HTMLElement; top: number; left: number }[]>([])
  useLayoutEffect(() => {
    const el = card.current
    const anchor = slot.current
    if (!el || !anchor) return
    function restore() {
      if (!el || !anchor || el.matches(':popover-open')) return
      el.removeAttribute('popover')
      anchor.style.removeProperty('height')
      for (const item of offsets.current) item.el.scrollTo(item.left, item.top)
      offsets.current = []
      setExpanded(false)
    }
    function onToggle(event: Event) {
      if ((event as ToggleEvent).newState === 'closed') restore()
    }
    el.addEventListener('toggle', onToggle)
    return () => {
      el.removeEventListener('toggle', onToggle)
      el.removeAttribute('popover')
      anchor.style.removeProperty('height')
    }
  }, [])
  function zoom() {
    const el = card.current, anchor = slot.current
    if (!el || !anchor || !el.showPopover) return
    if (el.matches(':popover-open')) { el.hidePopover(); return }
    anchor.style.height = anchor.getBoundingClientRect().height + 'px'
    offsets.current = Array.from(el.querySelectorAll<HTMLElement>('.hm-table-scroll,.hm-grid-scroll,.hm-branch-list,.hm-maps,details,textarea'), node => ({el: node, top: node.scrollTop, left: node.scrollLeft}))
    el.setAttribute('popover', 'auto')
    el.showPopover()
    setExpanded(true)
    trigger.current?.focus({preventScroll: true})
  }
  return <div className="hm-card-slot" ref={slot} data-panel-key={panelKey} data-wide={wide || undefined}><section ref={card} className="hm-card">
    <header><h3>{title}</h3>{showFrame && frame && <span>{frame}</span>}{extra}<button ref={trigger} className="hm-zoom" aria-expanded={expanded} aria-label={(expanded?tr("还原", "Restore "):tr("放大", "Expand "))+title} title={expanded?tr("还原面板", "Restore panel"):tr("放大面板", "Expand panel")} onClick={zoom}>{expanded?tr("还原", "Restore "):'⤢'}</button></header>{children}
  </section></div>
}
const tag = (id: number | null) => id === null ? '—' : '#' + id

function BranchDirections({ entry, pending }: { entry: Entry; pending: string }) {
  return <div className="hm-branch-directions">
    <span className="hm-direction"><small>{tr("预测 · ", "Predicted · ")}{entry.fetch}{tr(" 拍", " ")}</small><b title={entry.predicted ? tr("跳转", "taken") : tr("顺序执行", "not taken")}>{entry.predicted ? 'T' : 'N'}</b></span>
    <span className="hm-branch-arrow" aria-hidden="true">→</span>
    <span className="hm-direction"><small>{entry.actual === null ? tr("实际", "Actual") : `${tr("解析 · ", "Resolved · ")}${entry.end}${tr(" 拍", " ")}`}</small>
      {entry.actual === null ? <strong>{pending}</strong> : <b title={entry.actual ? tr("跳转", "taken") : tr("顺序执行", "not taken")}>{entry.actual ? 'T' : 'N'}</b>}</span>
  </div>
}

function branchResult(entry: Entry) {
  if (entry.squash !== null) return 'squashed'
  if (entry.actual === null) return 'pending'
  return entry.actual === entry.predicted ? 'hit' : 'miss'
}

const branchResultLabels = { squashed:tr("已撤销", "Squashed"), pending:tr("待解析", "Pending"), hit:tr("预测命中", "Correct"), miss:tr("误预测", "Misprediction") } as const
function BranchResult({ entry }: { entry: Entry }) {
  const result = branchResult(entry)
  return <span className="hm-status" data-status={result}>{branchResultLabels[result]}</span>
}

export function ProcessorEvidence({ observation, models, slot, events, s, history, p, selected, select, seek, question, targetVersion, inspectorMode, changeMode, locate }: {
  observation:ReactNode; models:ReactNode; slot:string; events:readonly SimEvent[]; question: ReactNode; targetVersion:number; s: Host; history: Host; p: ParamValues; selected: number | null; select: (id: number, mode?: InspectorMode) => void; seek: (n: number) => void
  inspectorMode:InspectorMode; changeMode:(mode:InspectorMode)=>void; locate:(id:number,cycle:number)=>void
}) {
  const r = selected === null ? undefined : s.rows[selected]
  const showScene = !!question && inspectorMode === 'scene'
  const explanation = inspectorMode === 'cycle' && r ? explainCycle(s, r) : undefined
  const recorded = r && history.rows[r.id]
  const rowRole = (other: Entry) => {
    if (!r) return undefined
    if (other.id === r.id) return 'selected'
    if (r.sources.some(src => src.producer === other.id)) return 'producer'
    if (other.squashReason === 'branch' && r.actual !== null && r.actual !== r.predicted && r.end === other.squash) return 'squashed'
    if (other.sources.some(src => src.producer === r.id)) return 'consumer'
  }
  const related = (other: Entry) => rowRole(other) !== undefined
  const [page, setPage] = useState<number | null>(null)
  const [wide,setWide]=useState(false)
  const [count,setCount]=useState(20)
  const [all,setAll]=useState(true)
  const [watch,setWatch]=useState<number|null>(null)
  const watched=s.rows[watch ?? -1]
  const windowSize=count
  const latestStart = Math.max(1, history.cycle - windowSize + 1)
  const priorColumns = s.cycle < history.cycle ? Math.floor(windowSize * 0.6) : windowSize - 1
  const currentStart = Math.max(1, s.cycle - priorColumns)
  const start = Math.min(page ?? currentStart, latestStart)
  const columns = Array.from({ length: windowSize }, (_, i) => i + start)
  const visible = history.rows.filter(e => e.fetch < start + windowSize && (e.squash ?? e.commit ?? history.cycle) >= start)
  const scroll = useRef<HTMLDivElement>(null)
  useEffect(()=>{
    const box=scroll.current
    if(!box || typeof ResizeObserver==='undefined')return
    const observer = new ResizeObserver(() => {
      if (!box.clientWidth) return
      const style = getComputedStyle(box)
      const sourceWidth = parseFloat(style.getPropertyValue('--hm-source-width'))
      const cycleWidth = parseFloat(style.getPropertyValue('--hm-cycle-width'))
      if (cycleWidth > 0) setCount(Math.max(3, Math.min(64, Math.floor((box.clientWidth - sourceWidth) / cycleWidth))))
    })
    observer.observe(box)
    return ()=>observer.disconnect()
  },[])
  const selectedRow = useRef<HTMLTableRowElement>(null)
  const lastFocus=useRef('')
  const [following,setFollowing]=useState(true)
  const handledTarget=useRef(targetVersion)
  useLayoutEffect(() => {
    const targeting=handledTarget.current!==targetVersion
    if (targeting && (page!==null || !following)) {setPage(null);setFollowing(true);return}
    handledTarget.current=targetVersion
    const signature=[s.cycle,selected,start,count,following,targetVersion,page].join('/')
    if(lastFocus.current===signature)return
    lastFocus.current=signature
    const box = scroll.current
    if (!box || page!==null || !following) return
    const cell = box.querySelector('th[aria-current="step"]')
    if (cell) {
      const rect = cell.getBoundingClientRect(), bounds = box.getBoundingClientRect()
      const first = cell.parentElement?.firstElementChild
      const pinnedWidth = first?.getBoundingClientRect().width ?? 0
      if (rect.right > bounds.left + box.clientWidth) box.scrollLeft += rect.right - bounds.left - box.clientWidth
      else if (rect.left < bounds.left + pinnedWidth) box.scrollLeft += rect.left - bounds.left - pinnedWidth
    }
    if (selectedRow.current) {
      if(targeting) selectedRow.current.querySelector<HTMLButtonElement>('.hm-now button')?.focus({preventScroll:true})
      const rect = selectedRow.current.getBoundingClientRect(), bounds = box.getBoundingClientRect()
      const headerHeight = box.querySelector('thead')?.getBoundingClientRect().height ?? 0
      if (rect.bottom > bounds.top + box.clientHeight) box.scrollTop += rect.bottom - bounds.top - box.clientHeight
      else if (rect.top < bounds.top + headerHeight) box.scrollTop += rect.top - bounds.top - headerHeight
    } else if (s.cycle && selected === null) box.scrollTop = box.scrollHeight
  }, [s.cycle, selected, start,count,page,following,targetVersion])
  function pick(row: Entry, c: number, keepPage = false, mode:InspectorMode='cycle') {
    select(row.id, mode)
    setFollowing(true)
    setPage(keepPage ? page : null)
    seek(c)
  }
  function pauseFollowing() {
    setFollowing(false)
    setPage(start)
  }
  const inflight = s.rob.map(id => s.rows[id])
  const recent = s.rows.filter(e => e.squash === s.cycle || e.commit === s.cycle)
  const branch = (r?.predicted !== null && r?.predicted !== undefined ? r : undefined) ??
    s.rows.filter(e => e.actual !== null).sort((a,b) => b.end! - a.end!)[0] ?? s.rows.findLast(e => e.predicted !== null)
  const values = inputValues(String(p.input))
  const base = p.scene === 'elements' || p.scene === 'prefix' ? 0 : 16
  const outputAddresses = custom(p)?declarations(String(p.watchList ?? ''),false).cells.filter(c=>c.bank==='mem').map(c=>c.index):values.map((_,i) => base+i)
  const addresses = [...new Set([...outputAddresses, ...s.rows.filter(e => s.program[e.pc].op === 'sw' && e.addr !== null && e.addr >= 0 && e.addr < 64).map(e => e.addr!)])]
  const src = (e: Entry, n: number) => {
    const operand = e.sources[n]
    if (!operand) return '—'
    if (operand.producer === null) return 'V ' + operand.value
    return <button className="hm-link" onClick={() => select(operand.producer!)}>{operand.value === null ? 'Q ' : 'V ' + operand.value + ' ← '}{tag(operand.producer)}</button>
  }
  function stageText(e: Entry) {
    if (e.squash !== null) return tr("已撤销", "Squashed")
    if (e.commit !== null) return tr("已提交", "Committed")
    if (e.fault) return e.fault
    if (e.ready !== null) return tr("等待提交", "Await commit")
    if (e.end !== null) return tr("等待广播", "Await CDB")
    if (e.start !== null) return e.unit + tr(" 执行", " Execute")
    if (e.issue === null) return tr("取指队列", "Fetch queue")
    const waiting = e.sources.filter(src => src.value === null).map(src => tag(src.producer))
    if (waiting.length) return tr("等待 ", "Waiting for ") + waiting.join(tr("、", ", "))
    if (e.wait.startsWith(tr("等待 #", "Waiting for #"))) return tr("已唤醒", "Woken")
    return e.wait || tr("源就绪", "Ready")
  }
  const canRetire = new Set<number>()
  for (const e of inflight.slice(0,Number(p.commitWidth))) {
    if (e.ready === null || e.fault) break
    canRetire.add(e.id)
  }
  const resolved = s.rows.filter(e => s.program[e.pc].unit === 'branch' && e.actual !== null)
  const hits = resolved.filter(e => e.predicted === e.actual).length
  const branches = s.rows.filter(e => e.predicted !== null).reverse()
  const rowButton = (e: Entry) => <button className="hm-link" key={e.id} onClick={() => select(e.id)}>#{e.id}</button>
  return <HostFrame.Provider value={slot+' · '+s.cycle+tr(" 拍", " ")}>
    {watch!==null && <div className="hm-guide"><strong>{tr("固定观察 #", "Pinned #")}{watch}</strong>{watched?<button className="hm-link" onClick={()=>pick(watched,watched.squash ?? watched.commit ?? watched.ready ?? watched.start ?? watched.fetch)}>{s.program[watched.pc].text} · {stageText(watched)}</button>:tr("本拍尚未取指", "Not fetched yet")}<button className="hm-link" onClick={()=>setWatch(null)}>{tr("取消固定", "Unpin")}</button></div>}
    <div className={'hm-observe'+(wide?' hm-full':'')} data-inspector={!showScene || undefined}>
    <EvidenceCard title={tr("动态指令时空图", "Instruction timeline")} showFrame={false}>
      <div className="hm-timeline-tools">
        <div className="hm-timeline-range"><strong>{tr("第 ", "Cycle ")}{s.cycle}{tr(" 拍", " ")}</strong>{history.rows.length > 0 && <span>{tr("窗口 ", "Window ")}{start}–{columns.at(-1)}{tr(" 拍", " ")}</span>}</div>
        <div className="hm-timeline-actions">
          <div className="hm-window-controls" role="group" aria-label={tr("切换周期窗口", "Cycle window")}>
            <button className="btn small" disabled={start === 1} onClick={() => setPage(Math.max(1,start-count))}>{tr("上一窗", "Prev")}</button>
            <button className="btn small" disabled={start === latestStart} onClick={() => setPage(Math.min(latestStart,start+count))}>{tr("下一窗", "Next")}</button>
          </div>
          <button className="btn small hm-view-toggle" aria-pressed={following && page===null} onClick={()=>{setPage(null);setFollowing(true);lastFocus.current=''}}>{tr("跟随当前拍", "Follow cycle")}</button>
          <button className="btn small hm-view-toggle" aria-pressed={wide} onClick={()=>setWide(!wide)}>{wide?tr("并排读图", "Split view"):tr("全宽读图", "Full width")}</button>
        </div>
      </div>
      <div className="hm-grid-scroll" ref={scroll} onWheel={e=>{
        const box = e.currentTarget
        if ((e.deltaY < 0 && box.scrollTop > 0) || (e.deltaY > 0 && box.scrollTop + box.clientHeight < box.scrollHeight) ||
            (e.deltaX !== 0 && box.scrollWidth > box.clientWidth)) pauseFollowing()
      }} onPointerDown={e=>{if(e.target===scroll.current) pauseFollowing()}} tabIndex={0} aria-label={tr("动态指令与周期", "Dynamic instructions by cycle")} onKeyDown={event=>{
          const button=event.target as HTMLButtonElement
          if(!button.matches('.hm-stage') || !['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(event.key))return
          event.preventDefault()
          const cell=button.closest('td')!, row=cell.parentElement as HTMLTableRowElement
          let next:Element|null=null
          if(event.key==='ArrowLeft' || event.key==='ArrowRight')next=(event.key==='ArrowLeft'?cell.previousElementSibling:cell.nextElementSibling)?.querySelector('button') ?? null
          else {
            let target=event.key==='ArrowUp'?row.previousElementSibling:row.nextElementSibling
            while(target && !next){next=target.children[cell.cellIndex]?.querySelector('button');target=event.key==='ArrowUp'?target.previousElementSibling:target.nextElementSibling}
          }
          if(next instanceof HTMLButtonElement)next.focus()
        }}>
        {history.rows.length>0 && <table className="hm-grid" aria-label={tr("动态指令时空图", "Instruction timeline")} style={{width:`calc(var(--hm-source-width) + ${columns.length} * var(--hm-cycle-width))`}}>
        <colgroup><col className="hm-source-column"/><col className="hm-cycle-column" span={columns.length}/></colgroup>
        <thead><tr><th scope="col">{tr("动态指令 ", "Instruction ")}<span>{tr("周期 →", "Cycle →")}</span></th>{columns.map(c => <th key={c} scope="col" className={c > s.cycle && c <= history.cycle ? 'hm-recorded' : undefined} aria-current={c === s.cycle ? 'step' : undefined}>{c}</th>)}</tr></thead>
        <tbody>{visible.map(e => {
          const atView = s.rows[e.id]
          const role = atView && rowRole(atView)
          const instruction = s.program[e.pc]
          return <tr key={e.id} data-role={role} ref={e.id === selected ? selectedRow : undefined}>
          <th scope="row"><button aria-pressed={e.id === selected} title={instruction.text} onClick={() => atView ? select(e.id) : pick(e,e.fetch,true,'graph')}>
            <small><b>#{e.id}</b> L{instruction.line ?? e.pc+1}{tr(" · 第", " · visit ")}{e.visit}{tr("次 ", " ")}{role && <span className="hm-row-role">{rowRoles[role]}</span>}</small><code>{instruction.text}</code>
          </button></th>
          {columns.map(c => {
            const recordedCycle = c > s.cycle && c <= history.cycle
            const marks: Phase[] = c <= s.cycle && atView ? phaseMarks(atView,c,s) : recordedCycle && phaseMarks(e,c,history).length ? ['replay'] : []
            return <td key={c} className={c === s.cycle ? 'hm-now' : recordedCycle ? 'hm-recorded' : undefined}>{marks.length > 0 &&
              <button className="hm-stage" data-phase={marks[0]} data-multiple={marks.length > 1 || undefined}
                data-inspected={!!explanation && e.id===selected && c===s.cycle || undefined}
                data-evidence={explanation?.evidence.some(mark=>mark.id===e.id && mark.cycle===c) || undefined}
                aria-label={`#${e.id}${tr(" 第 ", " Cycle ")}${c}${tr(" 拍 ", "  ")}${marks.map(phase=>phases[phase][0]).join('')}`}
                title={marks.map(phase=>phases[phase][1]).join(' · ')} onClick={() => pick(e,c,true)}>
                {marks.map(phase => <span className={`hm-phase hm-phase-${phase}`} key={phase} aria-hidden="true">{phases[phase][0]}</span>)}
              </button>}
            </td>
          })}
        </tr>})}</tbody></table>}
        {!history.rows.length && <div className="hm-initial"><strong>{tr("PC 0 · 等待取指", "PC 0 · Ready to fetch")}</strong>{s.program.slice(0,4).map((i,n)=><code key={n}>L{i.line ?? n+1}　{i.text}</code>)}<span>{tr("单步观察第一批取指，或定位到下次广播。", "Step to fetch the first instructions or jump to a broadcast.")}</span></div>}
      </div>
      {history.rows.length > 0 && <div className="hm-key">
        <ul aria-label={tr("时空图图例", "Timeline key")}>{(s.rows.some(entry=>entry.fault !== null) ? [...legend, 'fault', 'trap'] as const : legend).map(phase =>
          <li key={phase}><b className={`hm-phase hm-phase-${phase}`}>{phases[phase][0]}</b>{phases[phase][1]}</li>)}</ul>
        <small>{tr("点行名看依赖 · 点周期格看逐拍解释 · 方向键移格，Enter 选中", "Select a row for dependencies or a cell for cycle details. Use arrow keys to move and Enter to select.")}</small>
      </div>}
    </EvidenceCard>
    <aside className="hm-question" tabIndex={-1} data-study-entry="question">
      {question && <div hidden={!showScene}>{question}</div>}
      {!showScene && <EvidenceCard title={tr("所选指令的值与等待", "Instruction details")} showFrame={false} extra={!!question &&
        <button className="hm-link" onClick={()=>changeMode('scene')}>{tr("返回场景问题", "Scenario")}</button>}>
        <InstructionInspector host={s} row={r} mode={inspectorMode} explanation={explanation}
          changeMode={changeMode} select={id=>{select(id);setFollowing(true);setPage(null)}}
          focusCycle={(id,c)=>{changeMode('cycle');locate(id,c)}}/>
      </EvidenceCard>}
    </aside></div>
    {r && <div className="hm-selection"><strong>#{r.id} <code>{s.program[r.pc].text}</code></strong><span className="hm-selection-facts"><b>{stageText(r)}</b>{r.unit && <span>{r.unit}</span>}{r.addr !== null && <code>M[{r.addr}]</code>}{r.value !== null && <span>{tr("值 ", "Value ")}{r.value}</span>}</span><span className="hm-selection-sources">{tr("源 1 ", "Src 1 ")}{src(r,0)} <span>·</span>{tr(" 源 2 ", " Src 2 ")}{src(r,1)}</span>
      <button className="hm-link" onClick={()=>setWatch(r.id)}>{tr("固定这条指令", "Pin instruction")}</button>
      {recorded && recorded.ready !== null && recorded.end !== recorded.ready && <button className="hm-link" onClick={()=>pick(r,recorded.ready!)}>{recorded.ready <= s.cycle ? tr("回看广播", "Replay broadcast") : tr("定位广播", "Go to broadcast")} · {recorded.ready}{tr(" 拍", " ")}</button>}
      {r.squash !== null && <button className="hm-link" onClick={()=>pick(r,r.squash!-1)}>{tr("撤销前一拍", "Before squash")}</button>}
    </div>}
    <PanelLayout filter={<label className="hm-all"><input type="checkbox" checked={all} onChange={e=>setAll(e.target.checked)}/>{tr(" 展开全机状态", " Show full state")}</label>}>
    <div className="hm-evidence">
      <EvidenceCard title={tr("保留站与部件", "Reservation stations")} extra={<span>{tr("V 值 / Q 标签", "V / Q")}</span>}>
        <p>{s.frontWait || (tr("取指队列　", "Fetch queue　") + (s.queue.map(tag).join('　') || tr("空", "Empty")))}</p>
        <div className="hm-table-scroll"><table><thead><tr><th>{tr("指令", "ID")}</th><th>{tr("部件 / 状态", "Unit / status")}</th><th>Vj / Qj</th><th>Vk / Qk</th></tr></thead><tbody>
          {inflight.filter(e => (all || !r || related(e)) && (e.ready === null || e.ready === s.cycle)).map(e => <tr key={e.id} className={related(e) ? 'hm-related' : ''}><td>{rowButton(e)}</td><td>{stageText(e)}</td><td>{src(e,0)}</td><td>{src(e,1)}</td></tr>)}
        </tbody></table></div>
        {!inflight.length && <p>{tr("当前没有在途指令。", "No instructions in flight.")}</p>}
      </EvidenceCard>
      <EvidenceCard title={tr("ROB 与寄存器映射", "ROB & rename map")} extra={<span>{s.rob.length} / {String(p.robSize)}</span>}>
        <p>{tr("头 ", "Head ")}{tag(s.rob[0] ?? null)}{tr("　尾 ", "　Tail ")}{tag(s.rob.at(-1) ?? null)}{tr("　下拍可提交 ", "　Next to commit ")}{[...canRetire].map(tag).join(tr("、", ", ")) || '—'}</p>
        <div className="hm-table-scroll"><table><thead><tr><th>{tr("条目", "Entry")}</th><th>{tr("目的 / 结果", "Dest / result")}</th><th>{tr("状态", "Status")}</th></tr></thead><tbody>
          {[...inflight,...recent.filter(e => e.commit !== null)].filter(e=>all || !r || related(e)).map(e => <tr key={e.id} className={related(e) ? 'hm-related' : ''}><td>{rowButton(e)}</td><td>{s.program[e.pc].dest !== null ? '$'+s.program[e.pc].dest : s.program[e.pc].op}　{e.ready !== null ? e.value ?? '—' : '…'}</td><td>{stageText(e)}</td></tr>)}
        </tbody></table></div>
        <div className="hm-maps">{s.rat.flatMap((id,i) => id === null ? [] : [<button key={i} className={'hm-link '+(related(s.rows[id]) ? 'hm-related' : '')} onClick={() => select(id)}>${i} → #{id}</button>])}</div>
        <details><summary>{tr("全部已提交寄存器", "Committed registers")}</summary><p>{s.regs.map((v,i) => '$'+i+'='+v).join('　')}</p></details>
      </EvidenceCard>
      <StateTable panelKey={tr("CDB 仲裁", "CDB arbitration")} title={tr("CDB 仲裁 · 宽度 ", "CDB · width ")+p.cdbWidth} slot={slot} t={s.cycle} cols={[tr("候选", "ID"),tr("仲裁", "Grant"),tr("广播值", "Value"),tr("唤醒源 / 最早派发", "Wake / earliest start")]} rows={s.cdb.map(e=>[rowButton(s.rows[e.id]),e.granted?tr("获准", "Yes"):tr("带宽已满", "Bus full"),e.granted?s.rows[e.id].value:'—',e.wakes.map(w=><span key={w.id+'/'+w.source}>{rowButton(s.rows[w.id])}{tr(" 源 ", " Src ")}{w.source+1} · ≥{s.cycle+1}{tr(" 拍 ", "  ")}</span>)])} empty={tr("本拍无已完成的广播候选", "No results competing for the bus.")}/>
      <EvidenceCard panelKey={tr("分支与已提交内存", "Branches & memory")} title={s.program.some(i=>i.unit==='branch')?tr("分支与已提交内存", "Branches & memory"):tr("已提交内存", "Committed memory")} extra={<span>{tr("字地址", "Word")}</span>}>
        {branch && <div className="hm-branch-current">
          <div className="hm-branch-heading">{rowButton(branch)}<span>PC {branch.pc}</span><BranchResult entry={branch}/></div>
          <BranchDirections entry={branch} pending={branch.squash === null ? tr("待解析", "Pending") : tr("已撤销", "Squashed")}/>
          <small className="hm-branch-target">{tr("目标 PC ", "Target PC ")}{s.program[branch.pc].target} · {branch.targetSource}{branch.targetAt!==null && ` · ${branch.targetAt}${tr(" 拍可用", " available")}`}</small>
        </div>}
        {addresses.length > 0 && <div className="hm-memory">
          {branches.length > 0 && <h4>{tr("已提交内存", "Committed memory")}</h4>}
          <dl className="hm-mem">{addresses.map(a => <div key={a} data-written={recent.some(e=>e.commit===s.cycle && s.program[e.pc].op === 'sw' && e.addr===a) || undefined}><dt>M[{a}]</dt><dd>{s.mem[a]}</dd></div>)}</dl>
        </div>}
        {!custom(p) && p.scene === 'threshold' && <p>{tr("已提交计数　$6 = ", "Count $6 = ")}{s.regs[6]}</p>}
        {recent.filter(e => s.program[e.pc].op === 'sw').map(e => <div className="hm-store-event" key={e.id} data-status={e.squash !== null ? 'squashed' : 'hit'}>{rowButton(e)} <span>{e.squash !== null ? (e.squashReason==='branch'?tr("错误路径", "Wrong path"):tr("异常后的年轻", "Younger"))+tr(" Store 已撤销，未写内存", " store squashed before write") : `M[${e.addr}] ${e.oldMem} → ${e.value}`}</span></div>)}
        {s.program.some(i=>i.unit==='branch') && <details className="hm-branch-log">
          <summary><span>{tr("动态分支记录", "Branch history")}</span><b>{tr("命中 ", "Hit ")}{hits} / {resolved.length}</b></summary>
          {branches.length > 0 ? <ol className="hm-branch-list" aria-label={tr("动态分支记录", "Branch history")} tabIndex={0}>{branches.map(e => {
            const squashed = branchResult(e) === 'miss' ? s.rows.filter(v=>v.squashReason==='branch' && v.squash===e.end) : []
            return <li key={e.id} data-selected={e.id===selected || undefined}>
              <div className="hm-branch-heading">{rowButton(e)}<span>PC {e.pc}</span><BranchResult entry={e}/></div>
              <BranchDirections entry={e} pending={e.squash === null ? stageText(e) : tr("已撤销", "Squashed")}/>
              {squashed.length > 0 && <div className="hm-rollback"><small>{tr("撤销", "Squashed")}</small>{squashed.map(rowButton)}</div>}
            </li>
          })}</ol> : <p className="hm-evidence-empty">{tr("至本拍尚无分支记录。", "No branches fetched.")}</p>}
        </details>}
      </EvidenceCard>
    </div>
    <div className="hm-system">
      <StateTable title={tr("前端与流出槽", "Front end & issue")} slot={slot} t={s.cycle} cols={['PC',tr("拍末队列", "Queue"),tr("流出槽", "Slot"),tr("分配 / 空槽原因", "Issue / blocker")]} rows={s.issueSlots.map((v,i)=>[s.pc,s.queue.map(tag).join(' ')||tr("空", "Empty"),i+1,v.id===null?v.reason:rowButton(s.rows[v.id])])} empty={'PC '+s.pc+tr(" · 等待取指", " · Await fetch")}/>
      <StateTable title={tr("就绪派发与部件", "Dispatch")} slot={slot} t={s.cycle} cols={[tr("候选", "ID"),tr("获准部件", "Unit"),tr("延后原因", "Delay")]} rows={s.dispatches.map(e=>[rowButton(s.rows[e.id]),e.unit||'—',e.reason||tr("已启动", "Started")])} empty={tr("本拍没有源值齐备的派发候选", "No ready instructions at dispatch.")}/>
      <StateTable title={tr("功能段占用", "Pipeline occupancy")} slot={slot} t={s.cycle} cols={[tr("部件", "Unit"),tr("动态号", "ID"),tr("执行拍 / 段", "Cycle / stage")]} rows={s.rows.filter(e=>e.start!==null && (e.end??s.cycle) >= s.cycle && (e.squash??s.cycle)>=s.cycle).map(e=>[e.unit,rowButton(e),p.reservation==='repeat' && e.unit.startsWith('MUL')?['S1','S2','S3','S1','S3'][s.cycle-e.start!]:s.cycle-e.start!+1])} empty={tr("所有执行段空闲", "All stages idle.")}/>
      <StateTable title={tr("已提交寄存器与 RAT", "Registers & RAT")} slot={slot} t={s.cycle} cols={[tr("寄存器", "Register"),tr("值", "Value"),tr("最近提交", "Last commit"),'RAT']} rows={s.regs.map((v,i)=>['$'+i,v,s.committedBy[i]===null?tr("初值", "Initial"):rowButton(s.rows[s.committedBy[i]!]),s.rat[i]===null?'—':rowButton(s.rows[s.rat[i]!])])}/>
      <StateTable title={tr("在途访存", "Memory operations")} slot={slot} t={s.cycle} cols={[tr("指令", "ID"),tr("基址源", "Base"),tr("字地址", "Words"),tr("数据源", "Data"),tr("状态", "Status")]} rows={inflight.filter(e=>['lw','sw'].includes(s.program[e.pc].op)).map(e=>[rowButton(e),src(e,0),e.addr??tr("待算", "Pending"),src(e,1),stageText(e)])} empty={tr("ROB 中没有 Load / Store", "No loads or stores in the ROB.")}/>
      <StateTable title={tr("方向预测与目标", "Branch predictor")} slot={slot} t={s.cycle} cols={[tr("访问", "Visit"),tr("拍初 / 取指计数", "Start / fetch"),tr("预测 / 实际", "Predicted / actual"),tr("更新", "Update"),tr("目标来源", "Target source")]} rows={s.rows.filter(e=>e.predicted!==null).slice().reverse().map(e=>[rowButton(e),e.counterAtStart+' / '+e.counterAtFetch,(e.predicted?'T':'N')+' / '+(e.actual===null?tr("待解析", "Pending"):e.actual?'T':'N'),e.counterUpdate?.join(' → ')??'—',e.targetSource+(e.targetAt!==null?' · '+e.targetAt+tr(" 拍", " "):'')])} empty={s.program.some(i=>i.unit==='branch'||i.unit==='jump')?tr("至本拍尚无记录", "No records yet."):tr("本程序没有分支", "No branches.")}/>
      <StateTable title={tr("本拍事件", "Cycle events")} slot={slot} t={s.cycle} cols={[tr("指令", "ID"),tr("事件", "Event")]} rows={events.map(e=>[e.actor?.startsWith('#')?rowButton(s.rows[Number(e.actor.slice(1))]):'—',e.message])} empty={tr("尚未取指", "Nothing fetched yet.")}/>
    </div>{observation}<HostFrame.Provider value="">{models}</HostFrame.Provider></PanelLayout>
  </HostFrame.Provider>
}
export function StateTable({title,panelKey,slot,t,cols,rows,empty=tr("至本拍尚无记录", "No records yet.")}:{title:string;panelKey?:string;slot:string;t:number;cols:string[];rows:ReactNode[][];empty?:string}) {
  return <EvidenceCard title={title} panelKey={panelKey} extra={!useContext(HostFrame) && <span>{slot} · {t}{tr(" 拍", " ")}</span>}><div className="hm-table-scroll hm-state-table"><table><thead><tr>{cols.map(c=><th scope="col" key={c}>{c}</th>)}</tr></thead><tbody>
    {rows.length?rows.map((row,n)=><tr key={n}>{row.map((v,i)=><td key={i}>{v}</td>)}</tr>):<tr className="hm-state-empty"><td colSpan={cols.length}>{empty}</td></tr>}</tbody></table></div></EvidenceCard>
}

export function Interval({ s, p, locate }: { s: Host; p: ParamValues; locate:(id:number,t:number)=>void }) {
  const [from,setFrom] = useState(1)
  const [to,setTo]=useState<number|null>(null)
  const end=Math.min(s.cycle,to??s.cycle),first=Math.min(Math.max(1,end),from), n = end-first+1
  const commits=committed(s).filter(e=>e.commit!>=first && e.commit!<=end)
  const results = commits.filter(e => s.program[e.pc].op === 'sw')
  const last = results.at(-1)?.commit
  const starts = s.rows.filter(e => e.issue !== null && e.issue >= first && e.issue<=end).length
  let stageCells=0
  const busy=new Map<string,Set<number>>()
  const stageCount=p.reservation==='repeat'?3:Number(p.mulLat)
  for(const row of s.rows){
    if(!row.unit.startsWith('MUL') || row.start===null)continue
    const lo=Math.max(first,row.start),hi=Math.min(end,row.end??end,row.squash??end)
    if(lo>hi)continue
    stageCells+=hi-lo+1
    const cycles=busy.get(row.unit)??new Set<number>()
    for(let t=lo;t<=hi;t++)cycles.add(t)
    busy.set(row.unit,cycles)
  }
  const occupied=[...busy.values()].reduce((total,cycles)=>total+cycles.size,0)
  return <details className="hm-details hm-interval" open><summary>{tr("区间吞吐率与部件利用率", "Throughput & utilization")}</summary>
    <div className="hm-inline hm-interval-controls"><label>{tr("从第 ", "From ")}<input type="number" min="1" max={Math.max(1,s.cycle)} value={first} onChange={e=>setFrom(Math.max(1,Number(e.target.value)))}/>{tr(" 拍", " ")}</label> <label>{tr("至第 ", "To ")}<input type="number" min={first} max={s.cycle||1} value={end} onChange={e=>setTo(Math.max(first,Number(e.target.value)))}/>{tr(" 拍", " ")}</label> <button className="hm-link" onClick={()=>setTo(null)}>{tr("跟随游标", "Follow cursor")}</button></div>
    <dl className="hm-interval-readouts">
      <div><dt>{tr("Store 吞吐率", "Store rate")}</dt><dd>{n ? (results.length/n).toFixed(3) : '—'} <small>{tr("项/拍", "stores/cycle")}</small></dd><dd>{results.length}{tr(" 项 / ", " stores / ")}{Math.max(0,n)}{tr(" 拍", " ")}</dd></div>
      <div><dt>{tr("提交 IPC", "Commit IPC")}</dt><dd>{n ? (commits.length/n).toFixed(2) : '—'} <small>{tr("条/拍", "inst/cycle")}</small></dd><dd>CPI {commits.length?(n/commits.length).toFixed(2):'—'}{tr(" 拍/条", " cycles/inst")}</dd></div>
      <div><dt>{tr("区间用时", "Elapsed")}</dt><dd>{Math.max(0,n)*Number(p.clock)} <small>ns</small></dd><dd>{tr("时钟 ", "Clock ")}{p.clock} ns</dd></div>
    </dl>
    <p>{tr("首项写入", "First store ")}{results.length ? tr("在第 ", "at cycle ")+results[0].commit+tr(" 拍", " ") : tr("尚未出现", "Pending")}{tr("，相邻间隔 ", ", intervals ")}{results.slice(1).map((r,i)=>r.commit! - results[i].commit!).join(tr("、", ", ")) || '—'}{tr(" 拍。", " cycles.")}</p>
    {results.length>0 && <p>{tr("区间开始至首项写入耗时 ", "Time to first store ")}{results[0].commit! - first + 1}{tr(" 拍（含写入拍）。", " cycles inclusive. ")}{end===s.cycle && hostDone(s) && !s.error && last!==null && last!==undefined && tr("末项写入至停机又用 ", "Drain after last store ")+(s.cycle-last)+tr(" 拍。", " cycles.")}</p>}
    <p>{tr("有效写入吞吐 ", "Store rate ")}{n?(results.length/(n*Number(p.clock))).toFixed(3):'—'}{tr(" 项/ns　·　相邻写入的平均间隔 ", " stores/ns · Mean interval ")}{results.length>1?((last!-results[0].commit!)/(results.length-1)).toFixed(2)+tr(" 拍", " "):tr("需要至少两次写入", "Requires two stores")}{tr("　·　乘法段占用 ", "　· Multiply stages ")}{stageCells} / {Math.max(0,n)*Number(p.mulUnits)*stageCount}{tr(" 段·拍", " stage-cycles")}</p>
    <div className="hm-inline">{([[tr("首个提交", "First commit"),commits[0]],[tr("末次写入", "Last store"),results.at(-1)]] as const).map(([label,entry])=>{
      const row=entry
      return row && <button key={String(label)} className="hm-link" onClick={()=>locate(row.id,row.commit!)}>{String(label)} #{row.id} · {row.commit}{tr(" 拍", " ")}</button>
    })}</div>
    <p>{tr("流出槽 ", "Slot ")}{starts} / {Math.max(0,n)*Number(p.issueWidth)}{tr("，乘法器占用 ", ", multiplier occupancy ")}{occupied} / {Math.max(0,n)*Number(p.mulUnits)}{tr(" 部件·拍。同一部件同拍执行多项只计一次。", " unit-cycles. Each active unit counts once per cycle.")}</p></details>
}
