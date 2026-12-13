import { t as tr } from '../../language'
import type { ParamValues } from '../../core/types'
import { EvidenceCard } from './evidence'
import { hostDone, type Host } from './host'
import { declarations } from './program-data'
import { elementMapping } from './programs'
import { observed } from './observations'
import type { reference as interpret } from './programs'

export function ObservationTable({host,p,reference,locate,pin}:{
  host:Host;p:ParamValues;reference:ReturnType<typeof interpret>|null
  locate:(id:number,cycle:number)=>void;pin:(label:string)=>void
}){
  const finished=hostDone(host) && !host.error && reference?.finished
  const rows=observed(host,p)
  const {markers}=declarations(String(p.watchList??''),false)
  return <EvidenceCard title={tr("寄存器与内存观察", "Watches")}>
    <div className="hm-table-scroll"><table><thead><tr>{[tr("位置", "Location"),tr("本拍值", "Now"),tr("最近提交", "Last commit"),tr("顺序终态", "Reference"),tr("断言", "Check")].map(col=><th key={col}>{col}</th>)}</tr></thead><tbody>
      {rows.map(({cell,value,writer})=><tr key={cell.label}>
        <th><button className="hm-link" title={tr("固定 ", "Pin ")+cell.label} onClick={()=>pin(cell.label)}>{cell.label}</button></th>
        <td>{value}</td><td>{writer?<button className="hm-link" onClick={()=>locate(writer.id,writer.commit!)}>#{writer.id} · {writer.commit}{tr(" 拍", " ")}</button>:tr("初值", "Initial")}</td>
        <td>{finished?reference[cell.bank][cell.index]:tr("待完成", "Pending")}</td><td>{cell.expected===undefined?'—':cell.expected+' · '+(finished?value===cell.expected?tr("通过", "Pass"):tr("失败", "Fail"):tr("待核验", "Unchecked"))}</td>
      </tr>)}
      {markers.map((m,n)=>{
        if(m.kind==='line'){
          const row=host.rows.findLast(r=>host.program[r.pc].line===m.index && (m.visit===undefined||r.visit===m.visit))
          return <tr key={'line'+n}><th>{m.label}</th><td colSpan={4}>{row?<button className="hm-link" onClick={()=>locate(row.id,row.commit??row.squash??row.ready??row.issue??row.fetch)}>#{row.id}{tr(" · 第 ", " · visit  ")}{row.visit}{tr(" 次访问 · ", " · ")}{row.commit?tr("已提交", "Committed"):row.squash?tr("已撤销", "Squashed"):tr("在途", "In flight")}</button>:tr("尚无这次动态访问", "Not yet visited")}</td></tr>
        }
        const map=elementMapping(p), addr=map.addresses[m.index]
        const store=addr===undefined?undefined:host.rows.findLast(r=>host.program[r.pc].op==='sw' && r.addr===addr && r.commit!==null)
        return <tr key={'element'+n}><th>E{m.index}</th>{addr===undefined?<td colSpan={4}>{map.error??tr("元素超出本次映射范围", "Outside the mapped range")}</td>:<>
          <td>M[{addr}] = {host.mem[addr]}</td><td>{store?<button className="hm-link" onClick={()=>locate(store.id,store.commit!)}>#{store.id} · {store.commit}{tr(" 拍", " ")}</button>:tr("初值", "Initial")}</td>
          <td>{finished?reference.mem[addr]:tr("待完成", "Pending")}</td><td>{m.expected===undefined?'—':m.expected+' · '+(finished?m.expected===host.mem[addr]?tr("通过", "Pass"):tr("失败", "Fail"):tr("待核验", "Unchecked"))}</td></>}</tr>
      })}
      {!rows.length && !markers.length && <tr><td colSpan={5}>{tr("尚无写入。可在编辑器固定寄存器或内存字。", "No writes yet. Pin registers or memory words in the editor.")}</td></tr>}
    </tbody></table></div>
  </EvidenceCard>
}
