import { useState } from 'react'
import type { Host } from './host'
import type { ParamValues } from '../../core/types'

const patterns = [
  { label: '非线性流水线', rows: [[0, 3], [1], [2, 4]] },
  { label: '线性流水线', rows: [[0], [1], [2]] },
  { label: '两个段会被重复访问', rows: [[0, 2], [1, 4], [3]] },
]
const labels = ['A', 'B', 'C', 'D']

export function ActualReservation({host,p,locate}:{host:Host;p:ParamValues;locate:(id:number,t:number)=>void}) {
  const cycles=Array.from({length:Math.min(host.cycle,12)},(_,i)=>Math.max(1,host.cycle-11)+i)
  const stages=p.reservation==='repeat'?[1,2,3,1,3]:Array.from({length:Number(p.mulLat)},(_,i)=>i+1)
  const rows=host.rows.filter(r=>r.unit.startsWith('MUL') && r.start!==null)
  return <section className="hm-card"><header><h3>当前运行 · 乘法段占用</h3><span>启动间隔 {String(p.mulII)} · 延迟 {stages.length} 拍</span></header>
    {rows.length ? <div className="hm-table-scroll"><table><thead><tr><th>实际启动</th>{cycles.map(c=><th key={c}>{c}</th>)}</tr></thead>
      <tbody>{rows.map(r=><tr key={r.id}><th><button className="hm-link" onClick={()=>locate(r.id,r.start!)}>#{r.id} · {r.unit} · {r.start} 拍</button></th>{cycles.map(c=>{
        const stage=stages[c-r.start!]
        return <td key={c}>{stage && (r.squash===null || c<r.squash)?'S'+stage:'—'}</td>
      })}</tr>)}</tbody></table></div>:<p>截至第 {host.cycle} 拍，尚无乘法启动。</p>}
  </section>
}

export function Reservation({ onApply }: { onApply?: (pattern: number) => void } = {}) {
  const [pattern, setPattern] = useState(0)
  const [starts, setStarts] = useState([0])
  const [interval, setInterval] = useState(3)
  const rows = patterns[pattern].rows
  const start = starts.at(-1)! + interval
  const preview = [...starts, start]
  const forbidden = [...new Set(rows.flatMap(row => row.flatMap((a, i) => row.slice(i + 1).map(b => b - a))))].sort((a, b) => a - b)
  const collisions = rows.flatMap((row, i) => row.filter(offset =>
    starts.some(previous => row.includes(start + offset - previous))).map(offset => ({ stage: i + 1, cycle: start + offset + 1 })))
  const width = (starts.length < labels.length ? start : starts.at(-1)!) + Math.max(...rows.flat()) + 1
  return <section className="ilp-panel ilp-reservation" aria-label="流水线预约表">
    <div className="ilp-panel-head"><div><h2>试排 · 下一项任务隔几拍才能启动？</h2>
      <p>每行一个功能段，每列一拍。每段每拍只能接收一项任务，任务按同一张预约表占用这些段。</p></div></div>
    <div className="ilp-configuration ilp-inline">
      <label className="ilp-option">单项预约<select value={pattern} onChange={event => { setPattern(Number(event.target.value)); setStarts([0]) }}>
        {patterns.map((item, i) => <option value={i} key={item.label}>{item.label}</option>)}
      </select></label>
      <label className="ilp-option">距上次启动（拍）<select value={interval} onChange={event => setInterval(Number(event.target.value))}>
        {[1, 2, 3, 4, 5, 6].map(value => <option key={value}>{value}</option>)}
      </select></label>
      <button className="ilp-button ilp-accent" disabled={collisions.length > 0 || starts.length === labels.length}
        onClick={() => setStarts(preview)}>确认启动 {labels[starts.length] ?? ''}</button>
      <button className="ilp-button" onClick={() => setStarts([0])}>重置预约</button>
      {onApply && pattern < 2 && <button className="ilp-button" onClick={() => onApply(pattern)}>用这个预约运行 B（{pattern===0?5:3} 拍延迟，启动间隔 1）</button>}
    </div>
    <div className="ilp-trace-scroll" tabIndex={0} aria-label="各项任务的叠加预约">
      <table className="ilp-grid">
        <thead><tr><th>功能段 <small>／ 周期 →</small></th>{Array.from({ length: width }, (_, i) => <th key={i}>{i + 1}</th>)}</tr></thead>
        <tbody>{rows.map((row, stage) => <tr key={stage}><th scope="row">段 {stage + 1}</th>
          {Array.from({ length: width }, (_, c) => {
            const occupants = preview.slice(0, labels.length).flatMap((offset, i) => row.includes(c - offset) ? [labels[i]] : [])
            return <td key={c}><span className={`ilp-cell ${occupants.length > 1 ? 'tone-cancel' : occupants.length ? (occupants.includes(labels[starts.length]) ? 'tone-work' : 'tone-fetch') : ''}`}>{occupants.join('＋')}</span></td>
          })}
        </tr>)}</tbody>
      </table>
    </div>
    <div className="ilp-branch-detail" aria-live="polite">
      <p><strong>两项任务的禁用间隔</strong>　{forbidden.length ? forbidden.join('、') + ' 拍' : '无'}　·　冲突向量（间隔 1 起）{Array.from({length:Math.max(...rows.flat())},(_,i)=>Number(forbidden.includes(i+1))).join(' ')}　·　启动序列 {starts.map(t=>t+1).join('、')}　·　平均启动间隔 {starts.length>1?(starts.at(-1)!/(starts.length-1)).toFixed(2)+' 拍':'待下一项'}</p>
      <p>{starts.length === labels.length ? '四项任务都已启动。可重置后尝试另一组间隔。' : collisions.length
        ? `试排 ${labels[starts.length]} 会发生冲突：${collisions.map(item => `段 ${item.stage} 的第 ${item.cycle} 拍`).join('、')}。`
        : `试排 ${labels[starts.length]} 与所有较早任务均无冲突，可以在第 ${start + 1} 拍启动。`}</p>
      <p>选择线性流水线，可以看到每段只占一拍时任务如何连续进入。重复访问某一段时，再用同一资源约定检查整条启动序列。</p>
    </div>
  </section>
}
