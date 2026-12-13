import { t as tr } from '../../language'
import type { Entry, Host } from './host'

export type CycleEvidence = { id: number; cycle: number; label: string }
export type CycleExplanation = { title: string; detail: string; evidence: CycleEvidence[] }

/** Read the displayed snapshot. Later history must never explain an earlier decision. */
export function explainCycle(host: Host, row: Entry): CycleExplanation {
  const t = host.cycle
  const op = host.program[row.pc]
  const fact = (title: string, detail: string, evidence: CycleEvidence[] = []) => ({ title, detail, evidence })
  const cell = (id: number, cycle: number, label: string) => ({ id, cycle, label })
  const pending = [...new Set(row.sources.flatMap(s => s.value === null && s.producer !== null ? [s.producer] : []))]
  const names = (ids: number[]) => ids.map(id => '#' + id).join(tr("、", ", "))

  if (row.squash !== null) {
    const branch = row.squashReason === 'branch'
    const cause = branch ? host.rows.find(r => r.end === row.squash && r.actual !== null && r.actual !== r.predicted &&
      host.program[r.pc].target !== r.pc + 1 && r.squash === null) : host.rows[host.trap ?? -1]
    return fact(tr("指令已撤销", "Instruction squashed"), `${tr("第 ", "Cycle ")}${row.squash}${tr(" 拍", " · ")}${branch ? tr("分支误预测，处理器撤销错误路径", "a misprediction flushed the wrong path") : tr("较老指令触发精确异常，处理器撤销年轻指令", "an older fault flushed younger instructions")}${tr("。这条指令的结果不会提交。", ". This result cannot commit.")}`,
      cause ? [cell(cause.id, row.squash, branch ? tr("分支解析", "Resolve branch") : tr("异常处理", "Handle trap"))] : [])
  }
  if (row.commit !== null) {
    const effect = op.op === 'sw' ? `M[${row.addr}${tr("] 从 ", "] changed from ")}${row.oldMem}${tr(" 改为 ", " to ")}${row.value}${tr("。", ".")}` :
      op.dest ? `${tr("寄存器 $", "Register $")}${op.dest}${tr(" 更新为 ", " changed to ")}${row.value}${tr("。", ".")}` : tr("该指令完成顺序提交。", "The instruction retired in order.")
    return fact(row.commit === t ? tr("本拍提交", "Committed this cycle") : tr("指令已提交", "Instruction committed"), `${tr("第 ", "Cycle ")}${row.commit}${tr(" 拍轮到这条指令从 ROB 头提交。", " at the ROB head. ")}${effect}`,
      [cell(row.id, row.commit, tr("提交", "Commit"))])
  }
  if (host.trap === row.id) return fact(tr("精确异常", "Precise exception"), `${row.fault}${tr("。指令到达 ROB 头，处理器停机。", ". The processor halted at the ROB head.")}`, [cell(row.id, row.end!, tr("发现异常", "Fault detected"))])
  if (row.fault) return fact(tr("已检测到异常", "Fault recorded"), `${tr("第 ", "Cycle ")}${row.end}${tr(" 拍检测到", " detected ")}${row.fault}${tr("，异常记录在 ROB 中，等候按程序序处理。", ". The ROB holds the fault for precise retirement.")}`)
  if (row.end === t && row.actual !== null) {
    return fact(tr("分支解析", "Resolve branch"), `${tr("第 ", "Cycle ")}${row.fetch}${tr(" 拍预测", " predicted ")}${row.predicted ? tr("跳转", "taken") : tr("顺序执行", "not taken")}${tr("，本拍确定", ", resolved ")}${row.actual ? tr("跳转", "taken") : tr("顺序执行", "not taken")}${tr("。", ".")}`,
      [cell(row.id, row.fetch, tr("取指与预测", "Fetch and predict"))])
  }
  if (row.end === t) return fact(row.start === t ? tr("本拍启动并执行结束", "Started and finished") : tr("执行结束", "Finish"),
    op.op === 'sw' ? `${tr("地址 M[", "Address M[")}${row.addr}${tr("] 和数据 ", "] and value ")}${row.value}${tr(" 已暂存，提交时才写入内存。", " are buffered until commit.")}` :
    `${row.unit} ${op.op === 'lw' ? tr("读到", "read") : tr("算出", "computed")} ${row.value}${tr("，下拍起可竞争公共数据总线（CDB）。", ". Eligible for the common data bus next cycle.")}`,
    [cell(row.id, row.start!, tr("启动执行", "Start execution"))])
  const broadcast = host.cdb.find(g => g.id === row.id)
  if (broadcast?.granted) {
    const receivers = [...new Set(broadcast.wakes.map(w => w.id))]
    return fact(tr("结果广播", "Result broadcast"), `${tr("CDB 广播值 ", "CDB value ")}${row.value}${tr("。", ". ")}${receivers.length ? names(receivers) + tr(" 在拍末捕获操作数，下拍起可检查派发条件。", " latched at cycle end and can dispatch next cycle.") : tr("本拍没有已在等待该值的操作数。", "No waiting operands.")}`,
      receivers.map(id => cell(id, t, tr("捕获操作数", "Capture operand"))))
  }
  if (broadcast) return fact(tr("等待广播带宽", "Waiting for CDB"), `${tr("结果 ", "Result ")}${row.value}${tr(" 已算出，本拍的 CDB 名额已分给较老指令。", " is ready. Older results won the bus.")}`,
    host.cdb.filter(g => g.granted).map(g => cell(g.id, t, tr("获准广播", "Bus granted"))))
  if (row.ready !== null) {
    const head = host.rows[host.rob[0]]
    return fact(tr("等待顺序提交", "Waiting for retirement"), `${tr("结果已于第 ", "Ready at cycle ")}${row.ready}${tr(" 拍就绪。", ". ")}${head && head.id !== row.id ? tr("拍末 ROB 头是 #", "ROB head #") + head.id + tr("，较老条目须先提交。", " must retire first.") : tr("拍末已到 ROB 头，下一拍可提交。", "At the ROB head. Eligible next cycle.")}`,
      head && head.id !== row.id ? [cell(head.id, t, tr("拍末队头", "ROB head"))] : [cell(row.id, row.ready, tr("就绪", "Ready"))])
  }
  if (row.start !== null) return fact(row.start === t ? tr("获准派发", "Dispatched") : tr("正在执行", "Executing"),
    row.start === t ? `${tr("派发时源值齐备，", "Operands ready. ")}${row.unit}${tr(" 可接受新指令，本拍启动。", " accepted the instruction.")}` :
    `${row.unit}${tr(" 正在执行，这是从第 ", " started in cycle ")}${row.start}${tr(" 拍开始的第 ", " and is in execution cycle ")}${t - row.start + 1}${tr(" 拍。", ".")}`,
    [cell(row.id, row.start, tr("启动执行", "Start execution"))])
  if (row.issue === null) {
    const blocked = host.issueSlots.find(slot => slot.id === null && slot.reason !== tr("拍初取指队列已空", "Fetch queue empty at cycle start"))
    return fact(row.fetch === t ? tr("取指入队", "Fetched") : tr("在取指队列中等待", "Waiting in fetch queue"),
      row.fetch === t ? tr("指令刚进入取指队列，分配时才绑定源寄存器的生产者。", "The processor will bind producers at issue.") :
      (blocked ? tr("本拍分配受限：", "Issue blocked by ") + blocked.reason + tr("。", ".") : tr("处理器按序分配，本拍还未轮到这条指令。", "Waiting for in-order issue.")))
  }
  if (row.issue === t) return fact(tr("分配与换名", "Issue & rename"), tr("本拍分配 ROB 和保留站。", "Allocated an ROB entry and a reservation station. ") +
    (pending.length ? tr("未到达的源值绑定到 ", "Pending inputs bound to  ") + names(pending) + tr("。", ".") : tr("源值已齐备，下拍起可参与派发。", "Inputs ready for the next dispatch check.")))
  const captured = host.cdb.filter(g => g.wakes.some(w => w.id === row.id))
  if (captured.length) return fact(pending.length ? tr("部分源值到达", "Operand received") : tr("最后的源值到达", "Last operand received"),
    `${captured.map(g => '#' + g.id + tr(" 广播 ", " broadcast ") + host.rows[g.id].value).join(tr("、", ", "))}${tr("。本指令在拍末捕获。", ". Captured at cycle end. ")}${pending.length ? tr("仍在等 ", "Still waiting for  ") + names(pending) + tr("。", ".") : tr("本拍派发检查已经结束，最早下拍才能启动。", "Dispatch has already finished. Earliest start is next cycle.")}`,
    captured.map(g => cell(g.id, t, tr("生产者广播", "Producer broadcast"))))
  if (pending.length) return fact(tr("等待源操作数", "Waiting for operands"), `${names(pending)}${tr(" 的结果尚未广播，派发时缺少源值。", " did not broadcast before the dispatch check.")}`,
    pending.map(id => cell(id, t, tr("等待生产者", "Waiting on"))))
  const decision = host.dispatches.find(d => d.id === row.id)
  if (decision?.reason) {
    const resource = decision.reason.includes(tr("部件或预约冲突", "unit or reservation conflict"))
    return fact(resource ? tr("等待执行部件", "Waiting for a unit") : tr("等待先行指令", "Waiting for an older instruction"), tr("源值已齐备。", "Operands ready. ") + decision.reason + tr("，本拍推迟启动。", " delayed dispatch."),
      (decision.blockers ?? []).map(id => cell(id, resource ? host.rows[id].start! : t, resource ? tr("占用部件的启动拍", "Unit occupied since") : tr("先行指令", "Earlier instruction"))))
  }
  return fact(tr("等待派发", "Wait"), tr("已分配，等待下一次派发检查。", "Issued and waiting for the next dispatch check."))
}
