import { t as tr } from '../../language'
import type { ParamValues, SimEvent } from '../../core/types'
import type { RobInstr } from '../rob/isa'
import { compile, defaults, programImage, dataError, specs } from './programs'

export type Operand = { producer: number | null; value: number | null }
export type Entry = {
  id: number; pc: number; visit: number; fetch: number; issue: number | null; start: number | null
  end: number | null; ready: number | null; commit: number | null; squash: number | null
  sources: Operand[]; predicted: boolean | null; actual: boolean | null; value: number | null
  counterAtStart: number | null; counterAtFetch: number | null; counterUpdate: [number,number] | null; targetAt: number | null; targetSource: string
  addr: number | null; oldMem: number | null; fault: string | null
  squashReason: 'branch' | 'exception' | null; unit: string; wait: string
}
export type Host = {
  cycle: number; pc: number; program: RobInstr[]; rows: Entry[]; queue: number[]; rob: number[]
  rat: (number | null)[]; regs: number[]; mem: number[]; counters: number[]; visits: number[]
  committedBy: (number|null)[]; targets: number[]; targetWait: number|null
  issueSlots:{id:number|null;reason:string}[]
  dispatches: {id:number; reason:string; unit:string; blockers:number[]}[]
  cdb: {id:number; granted:boolean; wakes:{id:number; source:number}[]}[]
  trap: number | null; error: string | null; frontWait: string
}
export const LIMIT = 320
export function initHost(p: ParamValues): Host {
  const { program, error } = compile(String(p.programText))
  const invalid = specs.find(s => s.type === 'number' && s.visibleWhen?.(p) !== false &&
    (!Number.isFinite(Number(p[s.key] ?? s.default)) || Number(p[s.key] ?? s.default) < s.min! || Number(p[s.key] ?? s.default) > s.max! ||
     (s.integer && !Number.isInteger(Number(p[s.key] ?? s.default)))))
  const badInput = dataError(p)
  return { cycle: 0, pc: 0, program, rows: [], queue: [], rob: [], rat: Array(16).fill(null),
    ...programImage(p), counters: program.map(() => p.predict === 'two-bit' ? 1 : 0), visits: program.map(() => 0),
    committedBy:Array(16).fill(null),targets:[],targetWait:null,issueSlots:[],dispatches:[],cdb:[],trap: null, error: error ?? badInput ?? (invalid ? invalid.label + tr(" 超出范围", " Out of range") : null), frontWait: '' }
}
export const hostDone = (s: Host) => !!s.error || s.trap !== null || (s.pc >= s.program.length && !s.rob.length && !s.queue.length)
export const committed = (s: Host) => s.rows.filter(r => r.commit !== null)
const active = (s: Host) => s.rob.map(id => s.rows[id])
type Emit = (kind: string, row: Entry, message: string, explanation: string) => void

function squash(s: Host, after: number, reason: 'branch' | 'exception', emit: Emit) {
  for (const id of [...s.rob, ...s.queue]) {
    if (id <= after) continue
    const row = s.rows[id]
    row.squash = s.cycle
    row.squashReason = reason
    emit('squash', row, tr("撤销 ", "Squashed ") + s.program[row.pc].text, tr("清除年轻指令的预约、结果和目的映射。", "Clear younger reservations, results and destination mappings."))
  }
  s.rob = s.rob.filter(id => id <= after)
  s.queue = []
  s.targetWait = null
  s.rat.fill(null)
  for (const row of active(s)) {
    const dest = s.program[row.pc].dest
    if (dest) s.rat[dest] = row.id
  }
}
function retire(s: Host, width: number, emit: Emit) {
  for (let n = 0; n < width && s.rob.length; n++) {
    const row = s.rows[s.rob[0]]
    if (row.ready === null) break
    if (row.fault) {
      s.trap = row.id
      s.rob.shift()
      squash(s, row.id, 'exception', emit)
      emit('trap', row, row.fault, tr("故障到达 ROB 头，保留已提交的指令前缀。", "The fault reached the ROB head. Older commits remain visible."))
      return
    }
    const i = s.program[row.pc]
    if (i.dest) {
      s.regs[i.dest] = row.value!
      s.committedBy[i.dest] = row.id
      if (s.rat[i.dest] === row.id) s.rat[i.dest] = null
    }
    if (i.op === 'sw') {
      row.oldMem = s.mem[row.addr!]
      s.mem[row.addr!] = row.value!
    }
    row.commit = s.cycle
    s.rob.shift()
    emit('commit', row, i.op === 'sw' ? 'M[' + row.addr + ']：' + row.oldMem + ' → ' + row.value : tr("提交 ", "Commit ") + i.text,
      tr("ROB 头在拍初已有结果。", "The ROB head was ready at cycle start."))
  }
}
function unitClass(i: RobInstr) {
  if (i.unit === 'load' || i.unit === 'store') return 'MEM'
  if (i.unit === 'jump' || i.unit === 'branch') return 'BR'
  return i.unit.toUpperCase()
}
function latency(i: RobInstr, p: ParamValues) {
  if (i.unit === 'mul' && p.reservation === 'repeat') return 5
  const key = { load: 'memLat', store: 'memLat', branch: 'branchLat', jump: 'branchLat', alu: 'aluLat', div: 'divLat', mul: 'mulLat' }[i.unit]
  return Number(p[key])
}
function dispatch(s: Host, p: ParamValues, emit: Emit) {
  const live = active(s)
  for (const r of live) {
    if (r.start !== null) continue
    const i = s.program[r.pc], kind = unitClass(i)
    const pending = r.sources.filter(src => src.producer !== null && src.value === null)
    if (pending.length) { r.wait = tr("等待 ", "Waiting for ") + pending.map(src => '#' + src.producer).join(tr("、", ", ")); continue }
    const decision: Host['dispatches'][number]={id:r.id,reason:'',unit:'',blockers:[]}
    s.dispatches.push(decision)
    const older = live.filter(o => o.id < r.id)
    if (kind === 'MEM') {
      const blocker = older.find(o => s.program[o.pc].op === 'sw' ||
        (i.op === 'sw' && s.program[o.pc].op === 'lw' && o.end === null))
      if (blocker) { decision.blockers.push(blocker.id); decision.reason = r.wait = tr("访存次序 #", "Memory order #") + blocker.id; continue }
    }
    const branch = kind === 'BR' && older.find(o => unitClass(s.program[o.pc]) === 'BR' && o.end === null)
    if (branch) { decision.blockers.push(branch.id); decision.reason = r.wait = tr("老分支尚未解析", "Older branch unresolved"); continue }
    const units = Number(({ ALU: p.aluUnits, MUL: p.mulUnits, MEM: p.memPorts } as Record<string, unknown>)[kind] ?? 1)
    const ii = kind === 'MUL' ? Number(p.mulII) : latency(i, p)
    let lane = ''
    for (let n = 1; n <= units; n++) {
      const candidate = kind + n
      // 即使生产者已经提交，仍可能保留下一次启动的间隔约束。
      const conflict = s.rows.findLast(o => {
        if (o.unit !== candidate || o.start === null || o.squash !== null) return false
        const distance = s.cycle - o.start
        return distance < ii || (kind === 'MUL' && p.reservation === 'repeat' && (distance === 2 || distance === 3))
      })
      if (!conflict) { lane = candidate; break }
      decision.blockers.push(conflict.id)
    }
    if (!lane) { decision.reason = r.wait = kind + tr(" 部件或预约冲突", " unit or reservation conflict"); continue }
    r.wait = ''
    decision.blockers = []
    r.start = s.cycle
    decision.unit = r.unit = lane
    if (kind === 'MEM') r.addr = r.sources[0].value! + i.imm!
    emit('dispatch', r, lane + tr(" 启动 ", " Start ") + i.text, tr("源操作数已捕获，部件允许本拍启动。", "Operands and unit available."))
  }
}
function executeResult(i: RobInstr, r: Entry, s: Host) {
  const a = r.sources[0]?.value ?? 0, b = r.sources[1]?.value ?? i.imm ?? 0
  switch (i.op) {
    case 'add': case 'addi': return (a + b) | 0
    case 'sub': return (a - b) | 0
    case 'mul': return Math.imul(a, b)
    case 'div': return Math.trunc(a / b) | 0
    case 'slt': case 'slti': return Number(a < b)
    case 'and': case 'andi': return a & b
    case 'or': case 'ori': return a | b
    case 'lw': return s.mem[r.addr!]
    case 'sw': return b
    default: return null
  }
}
function complete(s: Host, p: ParamValues, emit: Emit) {
  let recovered = false
  for (const r of active(s)) {
    if (r.squash !== null || r.start === null || r.end !== null) continue
    const i = s.program[r.pc]
    const badAddress = r.addr !== null && (r.addr < 0 || r.addr >= s.mem.length)
    if (badAddress || (i.op === 'div' && r.sources[1].value === 0)) {
      r.fault = badAddress ? tr("访存越界 M[", "Address out of range M[") + r.addr + ']' : tr("除数为零", "Division by zero")
      r.end = r.ready = s.cycle
      emit('detect', r, r.fault, tr("异常已记录，等待 ROB 头响应。", "Fault recorded pending retirement."))
      continue
    }
    if (s.cycle - r.start + 1 < latency(i, p)) continue
    r.end = s.cycle
    r.value = executeResult(i, r, s)
    if (i.dest === null) r.ready = s.cycle
    if (r.predicted !== null) {
      r.actual = i.op === 'j' || (i.op === 'beq' ? r.sources[0].value === r.sources[1].value : r.sources[0].value !== r.sources[1].value)
      const before=s.counters[r.pc]
      if (p.predict === 'one-bit') s.counters[r.pc] = Number(r.actual)
      if (p.predict === 'two-bit') s.counters[r.pc] = Math.max(0, Math.min(3, s.counters[r.pc] + (r.actual ? 1 : -1)))
      r.counterUpdate=[before,s.counters[r.pc]]
      if (p.targetPolicy==='btb' && r.actual && !s.targets.includes(r.pc)) s.targets.push(r.pc)
      if (s.targetWait===r.id) {
        s.targetWait=null
        s.pc=r.actual ? i.target! : r.pc+1
        r.targetAt=s.cycle
        recovered=true
      }
      const miss = r.actual !== r.predicted
      emit(miss ? 'miss' : 'resolve', r, tr("预测 ", "Predicted ") + (r.predicted ? 'T' : 'N') + tr(" → 实际 ", " → actual ") + (r.actual ? 'T' : 'N'), tr("分支在执行末拍确定方向。", "Direction resolved at execution end."))
      if (miss && i.target !== r.pc + 1) {
        squash(s, r.id, 'branch', emit)
        s.pc = r.actual ? i.target! : r.pc + 1
        recovered = true
      }
    } else emit('end', r, tr("执行结束 · ", "Finish · ") + r.value, i.op === 'sw' ? tr("暂存地址与数据，等待提交。", "Address and data held until commit.") : tr("结果在下一拍起参与 CDB 仲裁。", "Eligible for the CDB next cycle."))
  }
  return recovered
}
function broadcast(s: Host, width: number, emit: Emit) {
  const candidates = active(s).filter(r => r.end !== null && r.end < s.cycle && r.ready === null)
  s.cdb=candidates.map((r,n)=>({id:r.id,granted:n<width,wakes:[]}))
  for (const grant of s.cdb.filter(item=>item.granted)) {
    const r=s.rows[grant.id]
    r.ready = s.cycle
    const consumers: number[] = []
    for (const other of active(s)) {
      let woke = false
      for (const [source,src] of other.sources.entries()) if (src.producer === r.id && src.value === null) {
        src.value = r.value
        grant.wakes.push({id:other.id,source})
        woke = true
      }
      if (woke) consumers.push(other.id)
    }
    emit('broadcast', r, '#' + r.id + tr(" 广播 ", " Broadcast ") + r.value + (consumers.length ? ' → ' + consumers.map(id => '#' + id).join(tr("、", ", ")) : ''), tr("等待者在拍末锁存值，下一拍起可派发。", "Consumers latch at cycle end and can dispatch next cycle."))
  }
}
function allocate(s: Host, p: ParamValues, emit: Emit) {
  for (let n = 0; n < Number(p.issueWidth) && s.queue.length; n++) {
    if (s.rob.length >= Number(p.robSize)) { s.frontWait = tr("ROB 已满", "ROB full"); break }
    if (active(s).filter(r => r.ready === null).length >= Number(p.stations)) { s.frontWait = tr("保留站已满", "Stations full"); break }
    const r = s.rows[s.queue.shift()!], i = s.program[r.pc]
    for (const reg of [i.src1, i.src2]) {
      if (reg === null) continue
      const tag = s.rat[reg]
      const value = tag === null ? s.regs[reg] : s.rows[tag].ready === null ? null : s.rows[tag].value
      r.sources.push({ producer: tag ?? s.committedBy[reg], value })
    }
    if (i.dest) s.rat[i.dest] = r.id
    s.issueSlots.push({id:r.id,reason:tr("分配 ROB / 保留站", "Allocate ROB / RS")})
    r.issue = s.cycle
    s.rob.push(r.id)
    emit('issue', r, tr("流出 ", "Issue ") + i.text, tr("按序取源、分配保留站和 ROB，再更新目的映射。", "Bind inputs and allocate the station and ROB before renaming the destination."))
  }
}
function fetch(s: Host, p: ParamValues, countersAtStart:number[], emit: Emit) {
  if(s.targetWait!==null){s.frontWait=tr("等待目标 #", "Waiting for target #")+s.targetWait;return}
  for (let n = 0; n < Number(p.fetchWidth) && s.pc < s.program.length && s.queue.length < 4; n++) {
    const pc = s.pc, i = s.program[pc]
    let predicted: boolean | null = null
    if (i.unit === 'jump') predicted = true
    if (i.unit === 'branch') predicted = p.predict === 'static-taken' ||
      (p.predict === 'one-bit' && s.counters[pc] >= 1) || (p.predict === 'two-bit' && s.counters[pc] >= 2)
    const cold=Boolean(predicted && p.targetPolicy==='btb' && !s.targets.includes(pc))
    const row: Entry = { id: s.rows.length, pc, visit: ++s.visits[pc], fetch: s.cycle, issue: null,
      start: null, end: null, ready: null, commit: null, squash: null, sources: [], predicted,
      counterAtStart:predicted===null?null:countersAtStart[pc],counterAtFetch:predicted===null?null:s.counters[pc],counterUpdate:null,targetAt:predicted && !cold ? s.cycle : null,
      targetSource:predicted ? cold?tr("BTB 未命中", "BTB miss"):p.targetPolicy==='btb'?tr("BTB 命中", "BTB hit"):tr("直接目标", "Direct target") : tr("顺序 PC", "Sequential PC"),
      actual: null, value: null, addr: null, oldMem: null, fault: null, squashReason: null, unit: '', wait: '' }
    s.rows.push(row)
    s.queue.push(row.id)
    s.pc = predicted ? i.target! : pc + 1
    emit(predicted === null ? 'fetch' : 'predict', row, tr("取指 ", "Fetch ") + i.text + (predicted === null ? '' : predicted ? tr(" · 预测 T", " · predict T") : tr(" · 预测 N", " · predict N")),
      row.targetSource)
    if(cold){s.targetWait=row.id;s.pc=pc;s.frontWait=tr("等待目标 #", "Waiting for target #")+row.id;break}
  }
}
export function stepHost(prev: Host, params: ParamValues) {
  const events: SimEvent[] = []
  if (hostDone(prev)) return { state: prev, events }
  const p = { ...defaults, ...params }
  // Fetched code and retired/squashed rows are immutable. Snapshots only copy
  // the active window, queues and architectural arrays that this cycle can write.
  const s:Host={...prev,rows:prev.rows.slice(),rob:prev.rob.slice(),queue:prev.queue.slice(),
    rat:prev.rat.slice(),regs:prev.regs.slice(),mem:prev.mem.slice(),counters:prev.counters.slice(),
    visits:prev.visits.slice(),committedBy:prev.committedBy.slice(),targets:prev.targets.slice()}
  for(const id of [...prev.rob,...prev.queue]){
    const row=prev.rows[id]
    s.rows[id]={...row,sources:row.sources.map(src=>({...src}))}
  }
  const emit: Emit = (kind, row, message, explanation) => { events.push({ t: s.cycle, kind, actor: '#' + row.id, message, explanation }) }
  s.cycle++
  s.frontWait = ''
  s.issueSlots=[]
  s.cdb=[]
  s.dispatches=[]
  retire(s, Number(p.commitWidth), emit)
  if (s.trap === null) {
    dispatch(s, p, emit)
    const recovered = complete(s, p, emit)
    broadcast(s, Number(p.cdbWidth), emit)
    if (!recovered) allocate(s,p,emit)
    while(s.issueSlots.length<Number(p.issueWidth)){
      s.issueSlots.push({id:null,reason:recovered?tr("分支重定向", "Branch redirect"):s.frontWait||tr("拍初取指队列已空", "Fetch queue empty at cycle start")})
    }
    if(!recovered)fetch(s,p,prev.counters,emit)
  }
  if (s.cycle >= LIMIT && !hostDone(s)) s.error = tr("达到 ", "Reached ") + LIMIT + tr(" 拍上限，验证未完成，轨迹已保留。", " cycles. Verification incomplete.")
  if (!events.length) events.push({ t: s.cycle, kind: 'wait', message: s.frontWait || tr("在途指令继续等待或执行", "Instructions waiting or executing"), explanation: tr("查看占用部件和源标签。", "Inspect units and source tags.") })
  return { state: s, events }
}
