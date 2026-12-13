import {useState, useEffect, useRef} from 'react'
import {createRoot} from 'react-dom/client'
import type {ParamValues} from './core/types'
import './base.css'
import './arch/pipeline-ilp/view.css'
import {Workstation} from './arch/pipeline-ilp/workstation'
import {specs} from './arch/pipeline-ilp/programs'
import {labSimulator} from './arch/pipeline-ilp/engine'
import {record, firstRun, snapshot, type Run} from './session'
import {en, t} from './language'
import './shell.css'

function Settings({params, apply, close}:{params:ParamValues;apply:(p:ParamValues)=>void;close:()=>void}){
  const dialog = useRef<HTMLDialogElement>(null)
  const [draft,setDraft] = useState(params)
  useEffect(()=>{dialog.current?.showModal()},[])
  const set = (key:string,value:string|number|boolean)=>setDraft({...draft,[key]:value})
  return <dialog ref={dialog} className="settings" onCancel={close}>
    <form onSubmit={e=>{e.preventDefault();apply(draft);close()}}>
      <h2>{t('处理器参数','Machine settings')}</h2>
      <div className="parameters">{specs.filter(s=>s.visibleWhen?.(draft)!==false).map(s=>
        <label key={s.key}>{s.label}
          {s.type==='select'?<select value={String(draft[s.key])} onChange={e=>set(s.key,e.target.value)}>{s.options.map(o=><option key={o.value} value={o.value}>{o.label}</option>)}</select>
          :s.type==='boolean'?<input type="checkbox" checked={Boolean(draft[s.key])} onChange={e=>set(s.key,e.target.checked)}/>
          :s.type==='number'?<input required type="number" min={s.min} max={s.max} step={s.step??1} value={String(draft[s.key])} onChange={e=>set(s.key,e.target.value===''?'':Number(e.target.value))}/>
          :<input required value={String(draft[s.key])} onChange={e=>set(s.key,e.target.value)}/>}
        </label>)}</div>
      <footer><button type="button" className="btn" onClick={close}>{t('取消','Cancel')}</button>
      <button className="btn primary">{t('应用至运行 B','Apply to run B')}</button></footer>
    </form>
  </dialog>
}

function Lab(){
  const [a,setA]=useState(firstRun)
  const [b,setB]=useState<Run>()
  const [slot,setSlot]=useState<'A'|'B'>('A')
  const [base,setBase]=useState<Run>()
  const [playing,play]=useState(false)
  const [delay,speed]=useState(540)
  const [element,selectElement]=useState(0)
  const [settings,configure]=useState(false)
  const [generation,reset]=useState(0)
  const active=slot==='B' && b ? b : a
  const peer=slot==='B'?a:b
  const {cursor,frames,params}=active, last=frames.length-1
  const replace=(r:Run)=>slot==='A'?setA(r):setB(r)
  function seek(n:number){
    play(false)
    replace({...active,cursor:Math.max(0,Math.min(last,n))})
  }
  const restart=()=>{play(false);selectElement(0);reset(x=>x+1)}
  function install(run:Run,dest:'A'|'B'){
    restart()
    if(dest==='B')setB(run)
    else setA(run)
    setSlot(dest)
  }
  function load(p:ParamValues,dest:'A'|'B',at=cursor){
    const same=p.programText===params.programText && p.machine===params.machine
    install(record({...p,selectedInstance:same?p.selectedInstance:''},at),dest)
  }
  const switchSlot=()=>{if(peer){play(false);setSlot(slot==='A'?'B':'A')}}
  useEffect(()=>{
    if(!playing)return
    if(cursor>=last){play(false);return}
    const timer=setTimeout(()=>replace({...active,cursor:cursor+1}),delay)
    return ()=>clearTimeout(timer)
  },[playing,active,delay])
  const capped=!labSimulator.isDone(frames[last])
  return <main data-experiment="arch-pipeline-ilp">
    <div className="bar">
      <strong>ILP <span>{t('处理器工作台','Processor Lab')}</span></strong>
      <button className="btn small" disabled={!cursor} onClick={()=>seek(0)}>{t('复位','Reset')}</button>
      <button className="btn primary small" disabled={!last} onClick={()=>{if(cursor===last)seek(0);play(!playing)}}>{playing?t('暂停','Pause'):t('运行','Play')}</button>
      <button className="btn small" disabled={cursor>=last} onClick={()=>seek(cursor+1)}>{t('单步','Step')}</button>
      <input type="range" min={0} max={last} aria-label={t('周期','Cycle')} value={cursor} onChange={e=>seek(+e.target.value)}/>
      <output>{cursor} / {last}</output>
      <select value={delay} aria-label={t('播放速度','Speed')} onChange={e=>speed(+e.target.value)}>{[1080,540,270,135].map(ms=><option key={ms} value={ms}>{540/ms}×</option>)}</select>
      <button className="btn small" onClick={()=>{play(false);configure(true)}}>{t('处理器参数','Machine settings')}</button>
      <button className="btn small" onClick={()=>{install(firstRun(),'A');setB(undefined);setBase(undefined)}}>{t('初始场景','Original view')}</button>
      <a href={en?'?lang=zh':'?lang=en'} title={t('切换语言并重载','Reload in Chinese')}>{en?'中文':'English'}</a>
    </div>
    {settings && <Settings params={params} close={()=>configure(false)} apply={p=>load(p,'B')}/>}
    {capped && cursor===last && <p role="alert">{t('达到回放上限，程序未完成。','Trace limit reached before completion.')}</p>}
    <Workstation key={slot+generation} {...snapshot(active)}
      events={active.events[cursor]} stepIndex={cursor} animate={playing}
      onFinish={()=>seek(last)} onSeek={seek} onChangeParams={(p,_,n)=>load(p,slot,n??0)}
      study={{slot,element,selectElement,switchSlot,peer:peer&&snapshot(peer),baseline:base&&snapshot(base),
        frames:()=>frames.slice(0, cursor + 1),save:()=>setBase(active),restore:()=>{if(base)install(base,slot)},
        loadA:p=>load(p,'A',0),candidate:p=>load(p,'B'),
        annotate:patch=>replace({...active,params:{...params,...patch} as ParamValues})}}/>
  </main>
}
document.documentElement.lang=en?'en':'zh-CN'
createRoot(document.getElementById('root')!).render(<Lab/>)
