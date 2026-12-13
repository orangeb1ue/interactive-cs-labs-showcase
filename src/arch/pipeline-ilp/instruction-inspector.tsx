import { t as tr } from '../../language'
import type { CycleExplanation } from './cycle-explanation'
import type { Entry, Host } from './host'

export type InspectorMode = 'scene' | 'graph' | 'cycle'
type Props = {
  host: Host; row?: Entry; mode: InspectorMode; explanation?: CycleExplanation
  select: (id: number) => void; focusCycle: (id: number, cycle: number) => void
  changeMode: (mode: InspectorMode) => void
}

function inputLabel(host: Host, row: Entry, index: number) {
  const op = host.program[row.pc]
  const reg = index === 0 ? op.src1 : op.src2
  const role = (op.op === 'sw' || op.op === 'lw') && index === 0 ? tr("基址", "Base") :
    op.op === 'sw' ? tr("写入数据", "Store data") : tr("源 ", "Src ") + (index + 1)
  return `${role} $${reg}`
}

export function InputWires({originCount,ports}:{originCount:number;ports:{label:string;waiting:boolean}[]}) {
  return <><svg className="hm-input-wires" aria-hidden="true" viewBox="0 0 100 22" preserveAspectRatio="none">
    {ports.map(({waiting},i)=>{
      const start=originCount===1?50:25+50*i, end=ports.length===1?50:25+50*i
      return <g key={i} data-waiting={waiting||undefined}>
        <path d={`M ${start} 0 V 8 H ${end} V 20`}/><path d={`M ${end-1.6} 16 L ${end} 20 L ${end+1.6} 16`}/>
      </g>
    })}
  </svg><div className="hm-input-ports">{ports.map(({label,waiting},i)=>
    <span key={i} data-waiting={waiting||undefined}>{label}</span>)}</div></>
}

function DependencyGraph({ host, row, select }: { host: Host; row: Entry; select: Props['select'] }) {
  const op = host.program[row.pc]
  const origins = new Map<string, { id: number | null; inputs: string[]; value: number | null }>()
  row.sources.forEach((source, i) => {
    const reg = i === 0 ? op.src1 : op.src2
    const key = source.producer === null ? 'reg-' + reg : '#' + source.producer
    const origin = origins.get(key) ?? { id: source.producer, inputs: [], value: source.value }
    origin.inputs.push(inputLabel(host, row, i))
    origins.set(key, origin)
  })
  const uses = host.rows.filter(r => r.sources.some(src => src.producer === row.id))
  function node(id: number, edge: string, value: number | null, input = false) {
    const entry = host.rows[id], instruction = host.program[entry.pc]
    return <button className="hm-flow-node" onClick={() => select(id)} aria-label={`${tr("追踪 #", "Trace #")}${id} ${instruction.text}${tr("，", ", ")}${edge}`}>
      <span><b>#{id}</b> <code>{instruction.text}</code></span>
      <small>L{instruction.line ?? entry.pc + 1}{tr(" · 第 ", " · visit  ")}{entry.visit}{tr(" 次", " ")}{entry.squash !== null && tr(" · 已撤销", " · Squashed")}</small>
      <strong>{!input && edge + ' · '}{value === null ? tr("等待广播", "Await CDB") : tr("值 ", "Value ") + value}</strong>
    </button>
  }
  function consumer(entry: Entry) {
    const input = entry.sources.flatMap((s, i) => s.producer === row.id ? [inputLabel(host, entry, i)] : [])
    const value = entry.sources.find(s => s.producer === row.id)!.value
    return <li key={entry.id}>{node(entry.id, input.join(tr("、", ", ")), value)}</li>
  }
  return <div className="hm-dataflow" aria-label={tr("动态指令依赖图", "Dynamic dependencies")}>
    <h4>{tr("输入来源", "Sources")}</h4>
    {origins.size > 0 && <><ul className="hm-flow-in" style={{gridTemplateColumns:`repeat(${origins.size},minmax(0,1fr))`}}>{[...origins].map(([key, origin]) =>
      <li key={key}>{origin.id === null ? <div className="hm-flow-node"><small>{tr("寄存器初值", "Initial register")}</small>
        <strong>{tr("值 ", "Value ")}{origin.value}</strong></div> :
        node(origin.id, origin.inputs.join(tr("、", ", ")), origin.value, true)}</li>)}</ul>
      <InputWires originCount={origins.size} ports={row.sources.map((source,i)=>({label:inputLabel(host,row,i),waiting:source.value===null}))}/></>}
    {op.imm !== null && <small className="hm-flow-literal">{op.op === 'lw' || op.op === 'sw' ? tr("地址偏移", "Offset") : tr("立即数", "Immediate")}　{op.imm}</small>}
    {origins.size === 0 && <small>{row.issue === null && op.src1 !== null ? tr("流出后绑定源操作数", "Sources bind at issue") : tr("无源寄存器", "No source registers")}</small>}
    <div className="hm-flow-focus"><small>{tr("所选指令 · L", "Selected · L")}{op.line ?? row.pc + 1}{tr(" · 第 ", " · visit  ")}{row.visit}{tr(" 次", " ")}</small>
      <strong>#{row.id}　<code>{op.text}</code></strong>
      <span>{row.squash !== null ? tr("已撤销", "Squashed") : row.fault ?? (row.commit !== null ? tr("已提交", "Committed") : row.ready !== null ? tr("已就绪", "Ready") : row.end !== null ? tr("执行结束", "Finish") : row.start !== null ? row.unit + tr(" 执行中", " Executing") : row.issue === null ? tr("取指队列", "Fetch queue") : tr("等待派发", "Wait"))}
        {row.value !== null && ' · ' + (op.dest ? '$' + op.dest + tr(" 结果 ", " Result ") : tr("数据 ", "Data ")) + row.value}
        {op.dest === 0 && tr("（写 $0 丢弃）", "(write to $0 discarded)")}</span>
    </div>
    {op.op === 'sw' && <div className="hm-flow-store">{tr("写入 ", "Write ")}{row.addr === null ? tr("地址待算", "Address pending") : 'M[' + row.addr + ']'} · {row.commit === null ? tr("尚未提交写入", "Store pending") : row.oldMem + ' → ' + row.value}</div>}
    {op.dest !== null && op.dest !== 0 && <>
      <div className="hm-flow-joint" aria-hidden="true">↓</div><h4>{tr("使用这个值的指令", "Consumers")}</h4>
      {uses.length ? <><ul className="hm-flow-edges hm-flow-out">{uses.slice(0, 3).map(consumer)}</ul>
        {uses.length > 3 && <details><summary>{tr("其余 ", "and ")}{uses.length - 3}{tr(" 条", " instructions")}</summary><ul className="hm-flow-edges hm-flow-out">{uses.slice(3).map(consumer)}</ul></details>}</> :
        <small>{tr("截至第 ", "By cycle ")}{host.cycle}{tr(" 拍，还没有指令绑定这个结果。", " no consumer has bound this result.")}</small>}
    </>}
  </div>
}

export function InstructionInspector({ host, row, mode, explanation, select, focusCycle, changeMode }: Props) {
  return row ? <div className="hm-inspect-body">
      <div className="hm-inspect-controls"><div role="group" aria-label={tr("指令解释视图", "Instruction view")}>
        <button aria-pressed={mode !== 'cycle'} onClick={() => changeMode('graph')}>{tr("依赖图", "Dependencies")}</button>
        <button aria-pressed={mode === 'cycle'} onClick={() => changeMode('cycle')}>{tr("逐拍解释", "Cycle details")}</button>
      </div><small>{tr("第 ", "Cycle ")}{host.cycle}{tr(" 拍", " ")}</small></div>
      {mode === 'cycle' && explanation ? <section className="hm-cycle-note">
        <small>#{row.id} · L{host.program[row.pc].line ?? row.pc + 1}{tr(" · 第 ", " · visit  ")}{row.visit}{tr(" 次", " ")}</small>
        <code>{host.program[row.pc].text}</code><h4>{explanation.title}</h4><p>{explanation.detail}</p>
        {explanation.evidence.length > 0 && <div className="hm-dependency-list" aria-label={tr("对应时空格", "Related cycles")}>{explanation.evidence.map(e =>
          <button className="hm-dependency" key={e.id + '/' + e.cycle} onClick={() => focusCycle(e.id, e.cycle)}>
            {e.label} · #{e.id} / {e.cycle}{tr(" 拍", " ")}</button>)}</div>}
      </section> : <DependencyGraph host={host} row={row} select={select}/>}
      <div className="hm-inspect-stages" aria-label={tr("阶段时间", "Stage timing")}>{([
        [tr("取指", "Fetch"),row.fetch],[tr("流出", "Issue"),row.issue],[tr("派发", "Dispatch"),row.start],[tr("结束", "End"),row.end],[tr("就绪", "Ready"),row.ready],[tr("提交", "Commit"),row.commit],[tr("撤销", "Squashed"),row.squash],
      ] as const).map(([label, cycle]) => cycle !== null &&
        <button key={label} className="hm-dependency" onClick={() => focusCycle(row.id, cycle)}>{label} <b>{cycle}</b></button>)}</div>
    </div> : <p className="hm-evidence-empty">{tr("点击时空图行名追踪指令依赖，点击周期格查看这一拍的执行依据。", "Select a row for dependencies or a cell to inspect one cycle.")}</p>
}
