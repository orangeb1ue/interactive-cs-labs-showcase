import { useState, type ReactNode } from 'react'
import { PanelLayout } from './panel-layout'
import { StateTable } from './evidence'
import { floatInputs, floatMark, type ClassicMachine, type ClassicState } from './classic-trace'

const titles: Record<string,string> = {
  'ROB 与寄存器映射':'浮点寄存器写者映射', 'CDB 仲裁':'写回与 CDB 广播',
  '分支与已提交内存':'访存地址与当前值', '前端与流出槽':'顺序发射口',
  '已提交寄存器与 RAT':'浮点寄存器与结果状态',
}

export function ClassicPanels({state,machine,selected,select,models}:{state:ClassicState;machine:ClassicMachine;selected:number;select:(id:number)=>void;models:ReactNode}) {
  const [all,setAll]=useState(true)
  const {score,tom}=state, board=machine==='score', m=state[machine], t=m.cycle
  const program=score.program, maps=board?score.resultStatus:tom.regStatusF
  const live=m.rows.filter(r=>r.issue!==null && r.write===null && (!('memWrite' in r)||r.memWrite===null))
  const current=m.rows.filter(r=>r.write===t || ('memWrite' in r && r.memWrite===t))
  const click=(i:number)=><button className="hm-link" onClick={()=>select(i)}>I{i+1}　{program[i]?.text}</button>
  const related=new Set([selected,...(program[selected]?floatInputs(program,selected):[]).map(v=>v.producer),
    ...program.filter(i=>floatInputs(program,i.index).some(v=>v.producer===selected)).map(i=>i.index)])
  const visible=(i:number)=>all || related.has(i)
  const stations=Object.values(tom.stations).flat().filter(s=>!!s)
  const addresses=[...new Set(program.flatMap(i=>i.imm===null?[]:[i.imm]))]
  const table=(key:string,cols:string[],rows:ReactNode[][],empty?:string)=><StateTable panelKey={key} title={titles[key]??key} slot={board?'记分牌':'Tomasulo'} t={t} cols={cols} rows={rows} empty={empty}/>
  return <PanelLayout labels={titles} filter={<label className="hm-all"><input type="checkbox" checked={all} onChange={e=>setAll(e.target.checked)}/> 展开全机状态</label>}>
    <div className="hm-evidence">
      {table('保留站与部件',['部件 / 标签','指令','源 1','源 2'],board?
        score.units.filter(u=>u.busy && u.seq!==null && visible(u.seq)).map(u=>[u.id,click(u.seq!),u.qj??u.vj??'—',u.qk??u.vk??'—']):
        stations.filter(e=>visible(e.index)).map(e=>[e.tag,click(e.index),e.qj??e.vj??'—',e.qk??e.vk??'—']))}
      {table('ROB 与寄存器映射',['目的寄存器','在途写者'],maps.flatMap((tag,i)=>tag===null?[]:[['F'+i,tag]]),'当前没有待写寄存器。经典模型没有 ROB。')}
      {table('CDB 仲裁',['指令','通路','结果'],[
        ...current.filter(r=>visible(r.index)).map(r=>[click(r.index),r.op==='s.d'?'写内存':board?'部件写回':'CDB 广播',r.result]),
        ...live.filter(r=>visible(r.index) && r.execEnd!==null && r.execEnd<t).map(r=>[click(r.index),board?'WAR 暂缓':'等待 CDB','—'])])}
      {table('分支与已提交内存',['字地址','当前值'],addresses.map(a=>['M['+a+']',m.mem[a]]))}
    </div><div className="hm-system">
      {table('前端与流出槽',['本拍发射','下一条'],[[m.rows.filter(r=>r.issue===t).map(r=><span key={r.index}>{click(r.index)}</span>),m.pc<program.length?click(m.pc):'已发射完毕']])}
      {table('就绪派发与部件',['指令','状态'],live.filter(r=>visible(r.index) && (r.execStart===null || r.execStart===t)).map(r=>[click(r.index),
        r.execStart===t?'本拍启动':r.issue===t?'本拍流出':floatMark(state,machine,r.index,t)==='收'?'本拍捕获广播':board?'等待读取或启动':'等待源值、部件或访存次序']))}
      {table('功能段占用',['指令','部件','执行拍'],m.rows.filter(r=>visible(r.index) && r.execStart!==null && r.execStart<=t && (r.execEnd===null||r.execEnd>=t)).map(r=>[click(r.index),'unitId' in r?r.unitId:r.tag,t-r.execStart!+1]))}
      {table('已提交寄存器与 RAT',['寄存器','当前值','待写标签'],m.regsF.slice(0,score.regsF.length).map((v,i)=>['F'+i,v,maps[i]??'—']))}
      {table('在途访存',['指令','基址','字地址'],live.filter(r=>visible(r.index) && (r.op==='l.d'||r.op==='s.d')).map(r=>[click(r.index),'R'+program[r.index].base,program[r.index].imm]))}
      {table('方向预测与目标',['控制流'],[],'当前浮点指令集按直线程序执行，没有动态分支。')}
      {table('本拍事件',['部件','事件'],m.recentEvents.filter(e=>e.t===t).map(e=>[e.actor,e.message]))}
    </div>
    {table('寄存器与内存观察',['位置','记分牌','Tomasulo'],[
      ...[...new Set(program.flatMap(i=>i.fi===null?[]:[i.fi]))].map(r=>['F'+r,score.regsF[r],tom.regsF[r]]),
      ...addresses.map(a=>['M['+a+']',score.mem[a],tom.mem[a]])])}
    {models}
  </PanelLayout>
}
