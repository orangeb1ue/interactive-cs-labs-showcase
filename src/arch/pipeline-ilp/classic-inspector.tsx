import { useRef, useLayoutEffect, useState, type ReactNode } from 'react'
import { EvidenceCard } from './evidence'
import { floatInputs, floatMark, floatReason, type ClassicMachine, type ClassicState } from './classic-trace'
import { ClassicPanels } from './classic-panels'
import { ClassicSource } from './questions'
import { Classic } from './comparisons'
import type { ParamValues } from '../../core/types'
import { InputWires } from './instruction-inspector'

const tones: Record<string,string> = {'流':'issue','读':'fetch','收':'write','完':'finish','执':'exec','缓':'wait','等':'wait','候':'cdb','写':'commit','播':'write'}
const labels: Record<string,string> = {'流':'流出','读':'读取操作数','收':'捕获广播','完':'执行完成','执':'执行','缓':'WAR 暂缓','等':'等待','候':'等待广播','写':'写结果','播':'CDB 广播','·':'尚未发射'}

export function ClassicInspector({state,history,seek,initial,models,p}:{state:ClassicState;history:ClassicState;seek:(t:number)=>void;initial:number[];models:ReactNode;p:ParamValues}) {
  const [machine,setMachine]=useState<ClassicMachine>('score')
  const [focus,setFocus]=useState(0), [cycleMode,setCycleMode]=useState(false)
  const [page,setPage]=useState<number|null>(null)
  const program=state.score.program, id=program[focus]?focus:0, op=program[id]
  const m=state[machine], t=m.cycle, latest=history[machine].cycle, row=m.rows[id]
  const lastStart=Math.max(1,latest-11), start=Math.min(page??Math.max(1,t-7),lastStart)
  const cols=Array.from({length:12},(_,i)=>start+i)
  const name=machine==='score'?'记分牌':'Tomasulo'
  const sources=op?floatInputs(program,id):[]
  const sourceLabels=[...new Set(sources.map(s=>s.label))]
  const consumers=program.filter(i=>floatInputs(program,i.index).some(input=>input.producer===id))
  const sourceIds=new Set(sources.map(s=>s.producer))
  const grid=useRef<HTMLDivElement>(null)
  useLayoutEffect(()=>{
    const box=grid.current, cell=box?.querySelector<HTMLElement>('thead [aria-current]')
    if(!box || !cell || page!==null)return
    const bounds=box.getBoundingClientRect(), rect=cell.getBoundingClientRect()
    const left=bounds.left+(box.querySelector('thead th')?.getBoundingClientRect().width??0)
    if(rect.right>bounds.left+box.clientWidth)box.scrollLeft+=rect.right-bounds.left-box.clientWidth
    else if(rect.left<left)box.scrollLeft+=rect.left-left
  },[t,start,page,machine])
  function select(i:number){setFocus(i);setCycleMode(false)}
  function inspect(i:number,c:number){setFocus(i);setCycleMode(true);setPage(null);seek(c)}
  const stageTimes=row ? [
    ['流出',row.issue], ...('read' in row ? [['读取',row.read]] : [...new Set(row.capturedAt)].map(c=>['捕获',c])),
    ['启动',row.execStart],['完成',row.execEnd],['写结果',row.write??('memWrite' in row?row.memWrite:null)],
  ] : []
  return <>
    <div className="hm-classic-observe">
      <EvidenceCard title="浮点指令时空图" showFrame={false}>
        <div className="hm-timeline-tools"><div className="hm-inspect-controls"><div role="group" aria-label="浮点执行模型">
          {(['score','tom'] as const).map(key=><button key={key} aria-pressed={machine===key} onClick={()=>{setMachine(key);setPage(null)}}>{key==='score'?'记分牌':'Tomasulo'}</button>)}
        </div></div><div className="hm-window-controls">
          <button className="btn small" disabled={start===1} onClick={()=>setPage(Math.max(1,start-12))}>上一窗</button>
          <button className="btn small" disabled={start===lastStart} onClick={()=>setPage(Math.min(lastStart,start+12))}>下一窗</button>
        </div><small>{name} · 第 {t} 拍</small></div>
        <div className="hm-grid-scroll" ref={grid}><table className="hm-grid hm-float-grid" aria-label={name+'浮点指令时空图'}>
          <colgroup><col className="hm-source-column"/><col span={cols.length} className="hm-cycle-column"/></colgroup>
          <thead><tr><th scope="col">指令</th>{cols.map(c=><th scope="col" key={c} aria-current={t===c?'step':undefined}>{c}</th>)}</tr></thead>
          <tbody>{program.map(ins=><tr key={ins.index} data-role={ins.index===id?'selected':sourceIds.has(ins.index)?'producer':consumers.includes(ins)?'consumer':undefined}>
            <th scope="row"><button aria-pressed={id===ins.index} onClick={()=>select(ins.index)}><small>I{ins.index+1}</small><code>{ins.text}</code></button></th>
            {cols.map(c=>{
              const mark=floatMark(history,machine,ins.index,c)
              return <td key={c} className={c===t?'hm-now':undefined}>{mark && <button className="hm-stage"
                data-inspected={cycleMode && ins.index===id && c===t || undefined}
                data-evidence={cycleMode && sourceIds.has(ins.index) && c===t && ['播','写'].includes(mark) || undefined}
                aria-label={`I${ins.index+1} 第 ${c} 拍 ${c>t?'回看记录':labels[mark]}`} onClick={()=>inspect(ins.index,c)}>
                <span className={'hm-phase hm-phase-'+(c>t?'replay':tones[mark]??'idle')}>{c>t?'↗':mark}</span></button>}</td>
            })}
          </tr>)}</tbody></table></div>
        <div className="hm-key"><small>点行名看值的来源和去向 · 点已记录的周期格看该拍的执行依据</small></div>
      </EvidenceCard>
      <aside className="hm-question" data-study-entry="question"><EvidenceCard title="所选浮点指令的值与等待" showFrame={false}>
        {op && <div className="hm-inspect-body"><div className="hm-inspect-controls"><div role="group" aria-label="浮点指令解释">
          <button aria-pressed={!cycleMode} onClick={()=>setCycleMode(false)}>依赖图</button><button aria-pressed={cycleMode} onClick={()=>setCycleMode(true)}>逐拍解释</button>
        </div><small>{name} · 第 {t} 拍</small></div>
        {cycleMode ? <section className="hm-cycle-note"><small>所选指令 I{id+1}</small><code>{op.text}</code>
          <h4>{labels[floatMark(state,machine,id,t)]??(row?.write!=null?'已写结果':'指令状态')}</h4><p>{floatReason(state,machine,id)}</p></section> :
          <div className="hm-dataflow" aria-label="浮点程序依赖图"><h4>输入来源</h4>
            <ul className="hm-flow-in" style={{gridTemplateColumns:`repeat(${sourceLabels.length},minmax(0,1fr))`}}>{sourceLabels.map(label=>{
              const input=sources.find(s=>s.label===label)!, writer=input.producer
              const value=writer===undefined?(label==='M[34]'?initial[0]:label==='M[45]'?initial[1]:input.initial):m.rows[writer]?.result
              const available=writer===undefined?0:m.rows[writer]?.write
              const read=label.startsWith('M[')?(machine==='score'?row?.execStart:row?.execEnd):
                row && 'read' in row?row.read:row?.issue!=null && available!=null?Math.max(row.issue,available):null
              const edge=<><small>{writer===undefined?'初值':'I'+(writer+1)+' · '+program[writer].text}</small><strong>{label} · {value==null?'待写结果':value}</strong>
                <small>{read!=null?'第 '+read+' 拍取得':'尚未取得'}</small></>
              return <li key={label}>{writer===undefined?<div className="hm-flow-node">{edge}</div>:
                <button className="hm-flow-node" aria-label={'追踪生产者 I'+(writer+1)+' '+label} onClick={()=>select(writer)}>{edge}</button>}</li>
            })}</ul>
            <InputWires originCount={sourceLabels.length} ports={sources.map(source=>({label:source.label,waiting:source.producer!==undefined && m.rows[source.producer]?.result==null}))}/>
            <div className="hm-flow-focus"><small>所选指令 I{id+1}</small><strong><code>{op.text}</code></strong>
              {row?.result!=null && <span>{op.fi===null?'存入内存':'F'+op.fi} · {row.result}</span>}</div>
            <div className="hm-flow-joint" aria-hidden="true">↓</div><h4>使用这个值的指令</h4>
            {consumers.length?<ul className="hm-flow-edges hm-flow-out">{consumers.map(i=><li key={i.index}><button className="hm-flow-node" onClick={()=>select(i.index)}>I{i.index+1}　<code>{i.text}</code></button></li>)}</ul>:<small>这份程序中没有后续指令读取这个结果。</small>}
          </div>}
        <div className="hm-inspect-stages">{stageTimes.map(([label,c])=>typeof c==='number' && <button className="hm-dependency" key={String(label)+c} onClick={()=>inspect(id,c)}>{label} {c}</button>)}</div></div>}
      </EvidenceCard></aside>
    </div>
    <ClassicSource state={state} p={p} locate={(machine,i,t)=>{setMachine(machine);inspect(i,t)}}/>
    <Classic state={state}/>
    <ClassicPanels state={state} machine={machine} selected={id} select={select} models={models}/>
  </>
}
