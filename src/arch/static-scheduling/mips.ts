/** Integer teaching ISA. Byte addressed data; signed 32-bit GPRs; immutable R0.
 * Execution produces an architectural trace; timing places that trace on an
 * in-order, single-issue pipeline. No speculation or cache/FP timing is implied.
 */
export type Op = 'ADD' | 'ADDU' | 'SUB' | 'SUBU' | 'MUL' | 'ADDI' | 'ADDIU' | 'LW' | 'SW' | 'BGTZ' | 'BEQ' | 'BNE' | 'J' | 'NOP' | 'TEQ'
export interface Instruction { id: number; line: number; op: Op; text: string; labels: string[]; reads: number[]; dest: number | null; imm: number; target: string | null }
export interface Program { instructions: Instruction[]; labels: Record<string, number>; memory: Record<number, number>; dataText: string }
export interface Config { forwarding: boolean; delaySlot: boolean; mulLatency: number; memoryLatency: number; dataBase: number; maxSteps: number }
export const DEFAULT_MIPS_CONFIG: Config = { forwarding: false, delaySlot: false, mulLatency: 1, memoryLatency: 1, dataBase: 4096, maxSteps: 1500 }
const ADDRESS_LIMIT = 65536
const identifier = /^[A-Za-z_]\w*$/
const numeric = /^[-+]?(?:0x[\da-f]+|\d+)$/i
const isBranch = (i: Instruction) => ['BGTZ', 'BEQ', 'BNE', 'J'].includes(i.op)
const isMemory = (i: Instruction) => i.op === 'LW' || i.op === 'SW'
function address(a: number) { if (!Number.isInteger(a) || a < 0 || a > ADDRESS_LIMIT - 4 || a % 4) throw new Error(`地址 ${a} 必须在 0..65532 内且按 4 字节对齐`); return a }
function integer(s: string) { if (!numeric.test(s) || !Number.isSafeInteger(Number(s)) || Number(s) < -2147483648 || Number(s) > 4294967295) throw new Error(`非法 32 位整数：${s}`); return Number(s) }
function reg(s: string) { const m = /^\$?r(\d+)$/i.exec(s); if (!m || +m[1] > 31) throw new Error(`寄存器应为 R0..R31：${s}`); return +m[1] }
export function validateConfig(c: Config) {
  for (const [key, max] of [['mulLatency', 20], ['memoryLatency', 20], ['maxSteps', 5000]] as const) if (!Number.isInteger(c[key]) || c[key] < 1 || c[key] > max) throw new Error(`${key} 应为 1..${max} 的整数`)
  address(c.dataBase)
  if (typeof c.delaySlot !== 'boolean' || typeof c.forwarding !== 'boolean') throw new Error('定向与延迟槽应为布尔值')
}
export function assemble(source: string, dataBase = 4096): Program {
  address(dataBase)
  if (source.length > 100000) throw new Error('源代码超过 100000 字符上限')
  const lines: { line: number; text: string; labels: string[] }[] = []
  const symbols: Record<string, number> = Object.create(null)
  const labels: Record<string, number> = Object.create(null)
  const memory: Record<number, number> = {}
  let section = 'text', ptr = dataBase, pending: string[] = []
  const data: string[] = []
  source.split(/\r?\n/).forEach((raw, idx) => {
    try {
      let text = raw.replace(/[#;].*$/, '').trim()
      if (!text) return
      if (/^\.(text|data)$/i.test(text)) { if (pending.length) throw new Error('标签后缺少指令'); section = text.slice(1).toLowerCase(); return }
      if (/^\.globl\s+\w+$/i.test(text)) return
      if (section === 'data') data.push(text)
      while (/^[A-Za-z_]\w*:/.test(text)) {
        const name = text.slice(0, text.indexOf(':'))
        if (Object.hasOwn(symbols, name)) throw new Error(`重复标签 ${name}`)
        symbols[name] = section === 'data' ? ptr : lines.length
        if (section === 'text') { labels[name] = lines.length; pending.push(name) }
        text = text.slice(text.indexOf(':') + 1).trim()
      }
      if (!text) return
      if (section === 'data') {
        if (!/^\.word\s+/i.test(text)) throw new Error('数据区仅支持 .word')
        for (const v of text.replace(/^\.word\s+/i, '').split(',')) { memory[address(ptr)] = integer(v.trim()) | 0; ptr += 4 }
      } else { if (text.startsWith('.')) throw new Error(`不支持的指令或伪指令 ${text}`); lines.push({ line: idx + 1, text, labels: pending }); pending = [] }
    } catch (e) { throw new Error(`第 ${idx + 1} 行：${(e as Error).message}`) }
  })
  if (pending.length) { for (const name of pending) labels[name] = lines.length }
  if (!lines.length) throw new Error('程序为空')
  if (lines.length > 1000) throw new Error('静态指令不能超过 1000 条')
  const instructions = lines.map((l, id): Instruction => {
    try {
      const [opText, ...rest] = l.text.split(/\s+/)
      const op = opText.toUpperCase() as Op, args = rest.join(' ').split(',').map(x => x.trim())
      const i: Instruction = { ...l, id, op, reads: [], dest: null, imm: 0, target: null }
      const count = (n: number) => { if ((rest.length ? args.length : 0) !== n) throw new Error(`${op} 需要 ${n} 个操作数`) }
      if (['ADD', 'ADDU', 'SUB', 'SUBU', 'MUL'].includes(op)) { count(3); i.dest = reg(args[0]); i.reads = [reg(args[1]), reg(args[2])] }
      else if (op === 'ADDI' || op === 'ADDIU') { count(3); i.dest = reg(args[0]); i.reads = [reg(args[1])]; i.imm = Object.hasOwn(symbols, args[2]) && !Object.hasOwn(labels, args[2]) ? symbols[args[2]] : integer(args[2]) }
      else if (op === 'LW' || op === 'SW') {
        count(2); const m = /^([-+]?(?:0x[\da-f]+|\d+))\s*\(\s*(\$?r\d+)\s*\)$/i.exec(args[1]); if (!m) throw new Error('访存格式应为 LW/SW Rn,偏移(Rbase)')
        i.imm = integer(m[1]); i.reads = [reg(m[2])]; if (op === 'LW') i.dest = reg(args[0]); else i.reads.push(reg(args[0]))
      } else if (op === 'BGTZ') { count(2); i.reads = [reg(args[0])]; i.target = args[1] }
      else if (op === 'BEQ' || op === 'BNE') { count(3); i.reads = [reg(args[0]), reg(args[1])]; i.target = args[2] }
      else if (op === 'J') { count(1); i.target = args[0] }
      else if (op === 'TEQ') { count(2); i.reads = [reg(args[0]), reg(args[1])] }
      else if (op === 'NOP') count(0)
      else throw new Error(`不支持 ${op}；整数 MUL 与浮点 MUL.D 不同`)
      if (i.target !== null && (!identifier.test(i.target) || !Object.hasOwn(labels, i.target))) throw new Error(`未知代码标签 ${i.target}`)
      return i
    } catch (e) { throw new Error(`第 ${l.line} 行：${(e as Error).message}`) }
  })
  return { instructions, labels, memory, dataText: data.join('\n') }
}

export function parseInitial(text: string, memory = false): Record<number, number> {
  const out: Record<number, number> = {}
  text.split(/\r?\n/).forEach((raw, idx) => {
    const s = raw.replace(/[#;].*$/, '').trim(); if (!s) return
    try { const parts = s.split('='); if (parts.length !== 2) throw new Error('请使用 R10=3 或 地址=数值'); const k = memory ? address(integer(parts[0].trim())) : reg(parts[0].trim()); const v = integer(parts[1].trim()) | 0; if (!memory && k === 0 && v !== 0) throw new Error('R0 恒为 0'); out[k] = v }
    catch (e) { throw new Error(`初值第 ${idx + 1} 行：${(e as Error).message}`) }
  }); return out
}
export interface DynamicInstruction { instruction: Instruction; pc: number; slot: boolean; taken?: boolean; readValues: number[]; registerWrite?: { reg: number; value: number }; memoryWrite?: { address: number; value: number }; memoryRead?: { address: number; value: number }; trap: boolean }
export interface Execution { regs: number[]; memory: Record<number, number>; initialRegs: number[]; initialMemory: Record<number, number>; trace: DynamicInstruction[]; error: string | null; halted: boolean; reason: string }
export function execute(p: Program, c: Config, regText = '', memText = ''): Execution {
  validateConfig(c)
  const regs = Array<number>(32).fill(0); for (const [r, v] of Object.entries(parseInitial(regText))) regs[+r] = v
  const memory = { ...p.memory, ...parseInitial(memText, true) }
  const result: Execution = { regs, memory, initialRegs: [...regs], initialMemory: { ...memory }, trace: [], error: null, halted: false, reason: '' }
  let pc = 0, pending: number | null = null
  try {
    while (pc < p.instructions.length) {
      if (result.trace.length >= c.maxSteps) throw new Error(`达到 ${c.maxSteps} 条动态指令上限；检查循环退出条件`)
      const i = p.instructions[pc], slot = pending !== null
      if (slot && (isBranch(i) || i.op === 'TEQ')) throw new Error(`第 ${i.line} 行：延迟槽内不支持分支或 TEQ`)
      const values = i.reads.map(r => regs[r]), [a = 0, b = 0] = values
      const d: DynamicInstruction = { instruction: i, pc, slot, readValues: values, trap: false }
      let value = 0, next = pc + 1
      switch (i.op) {
        case 'ADD': case 'ADDU': value = a + b; break
        case 'SUB': case 'SUBU': value = a - b; break
        case 'ADDI': case 'ADDIU': value = a + i.imm; break
        case 'MUL': value = Math.imul(a, b); break
        case 'LW': { const addr = address(a + i.imm); value = memory[addr] ?? 0; d.memoryRead = { address: addr, value }; break }
        case 'SW': { const addr = address(a + i.imm); memory[addr] = b; d.memoryWrite = { address: addr, value: b }; break }
        case 'BGTZ': d.taken = a > 0; break
        case 'BEQ': d.taken = a === b; break
        case 'BNE': d.taken = a !== b; break
        case 'J': d.taken = true; break
        case 'TEQ': d.trap = a === b; break
      }
      if (['ADD', 'ADDI', 'SUB'].includes(i.op) && (value < -2147483648 || value > 2147483647)) throw new Error(`第 ${i.line} 行：有符号算术溢出；可用 ADDU/ADDIU/SUBU 表达回绕`)
      if (i.dest !== null && i.dest !== 0) { regs[i.dest] = value | 0; d.registerWrite = { reg: i.dest, value: value | 0 } }
      result.trace.push(d)
      if (d.trap) { result.halted = true; result.reason = 'TEQ 条件成立，正常结束'; break }
      if (slot) { next = pending!; pending = null }
      if (isBranch(i)) {
        const target = d.taken ? p.labels[i.target!] : pc + (c.delaySlot ? 2 : 1)
        if (c.delaySlot) { if (!p.instructions[pc + 1]) throw new Error(`第 ${i.line} 行：分支后缺少延迟槽指令`); pending = target } else next = target
      }
      pc = next
    }
    if (!result.halted) { result.halted = true; result.reason = '到达代码末尾，排空流水线' }
  } catch (e) { result.error = (e as Error).message; result.reason = result.error }
  return result
}

export type Stage = 'IF' | 'ID' | 'EX' | 'MEM' | 'WB' | 'RAW' | '结构' | 'Trap'
export interface Mark { cycle: number; stage: Stage; reason?: string }
export interface TimedInstruction extends DynamicInstruction { seq: number; marks: Mark[]; fetch: number; decode: number; ex: number; mem: number; wb: number }
export interface Run { execution: Execution; rows: TimedInstruction[]; cycles: number; raw: number; loadUse: number; structural: number; control: number; trap: number; branches: number; taken: number; config: Config }
/** Phase convention: WB writes before ID reads. Normal bypass feeds next EX;
 * branch bypass feeds ID one cycle after producer EX/MEM completion. EX and
 * MEM are blocking when their configured latency > 1; backpressure propagates.
 */
export function simulate(p: Program, c: Config, regText = '', memText = ''): Run {
  const execution = execute(p, c, regText, memText)
  const run: Run = { execution, rows: [], cycles: 0, raw: 0, loadUse: 0, structural: 0, control: 0, trap: 0, branches: 0, taken: 0, config: { ...c } }
  const writers: ({ ready: number; wb: number; load: boolean; seq: number } | undefined)[] = []
  let fetch = 1, exFree = 3, memFree = 4, lastWB = 0
  for (const [seq, d] of execution.trace.entries()) {
    const i = d.instruction, marks: Mark[] = [{ cycle: fetch, stage: 'IF' }]
    let id = fetch + 1
    let required = id, cause = '', load = false
    for (const r of i.reads) {
      if (!r || !writers[r]) continue
      const w = writers[r]!, ready = c.forwarding ? w.ready - (isBranch(i) || i.op === 'TEQ' ? 0 : 1) : w.wb
      if (ready > required) { required = ready; cause = `R${r} 等待动态指令 #${w.seq + 1}，${c.forwarding ? '等待旁路结果' : '等待 WB 写回'}`; load = w.load }
    }
    while (id < required) { marks.push({ cycle: id++, stage: 'RAW', reason: cause }); run.raw++; if (load) run.loadUse++ }
    // An older EX instruction can be held waiting for a busy MEM stage.
    while (id + 1 < exFree) { marks.push({ cycle: id++, stage: '结构', reason: '前序指令仍占用 EX（含等待 MEM）' }); run.structural++ }
    if (d.trap) {
      while (id < lastWB) { marks.push({ cycle: id++, stage: 'Trap', reason: 'TEQ 等待更早指令写回，保证完整终态' }); run.trap++ }
      marks.push({ cycle: id, stage: 'ID', reason: 'TEQ 触发结束' })
      run.rows.push({ ...d, seq, marks, fetch, decode: id, ex: id, mem: id, wb: id }); run.cycles = id; break
    }
    marks.push({ cycle: id, stage: 'ID' })
    const ex = id + 1, len = i.op === 'MUL' ? c.mulLatency : 1
    const mem = Math.max(ex + len, memFree), memLen = isMemory(i) ? c.memoryLatency : 1, wb = mem + memLen
    for (let t = ex; t < mem; t++) marks.push({ cycle: t, stage: 'EX', reason: t >= ex + len ? '运算完成，等待 MEM 空闲' : undefined })
    for (let t = mem; t < wb; t++) marks.push({ cycle: t, stage: 'MEM' })
    marks.push({ cycle: wb, stage: 'WB' })
    exFree = mem; memFree = wb; lastWB = wb
    if (i.dest !== null && i.dest !== 0) writers[i.dest] = { ready: i.op === 'LW' ? wb : ex + len, wb, load: i.op === 'LW', seq }
    run.rows.push({ ...d, seq, marks, fetch, decode: id, ex, mem, wb })
    fetch = id
    if (isBranch(i)) { run.branches++; if (d.taken) run.taken++; if (!c.delaySlot) { run.control++; fetch++ } }
    run.cycles = wb
  }
  return run
}
export function snapshot(run: Run, cycle: number) {
  const regs = [...run.execution.initialRegs], memory = { ...run.execution.initialMemory }
  for (const d of run.rows) { if (d.registerWrite && d.wb <= cycle) regs[d.registerWrite.reg] = d.registerWrite.value; if (d.memoryWrite && d.wb - 1 <= cycle) memory[d.memoryWrite.address] = d.memoryWrite.value }
  return { regs, memory }
}
export function compareRuns(a: Run, b: Run): { ok: boolean; message: string } {
  if (!a.execution.halted || !b.execution.halted) return { ok: false, message: `未完成，不能判定等价：${a.execution.error ?? b.execution.error}` }
  for (let r = 0; r < 32; r++) if (a.execution.regs[r] !== b.execution.regs[r]) return { ok: false, message: `R${r}：基准 ${a.execution.regs[r]}，候选 ${b.execution.regs[r]}` }
  const keys = new Set([...Object.keys(a.execution.memory), ...Object.keys(b.execution.memory)])
  for (const addr of [...keys].map(Number).sort((x, y) => x - y)) if ((a.execution.memory[addr] ?? 0) !== (b.execution.memory[addr] ?? 0)) return { ok: false, message: `M[${addr}]：基准 ${a.execution.memory[addr] ?? 0}，候选 ${b.execution.memory[addr] ?? 0}` }
  return { ok: true, message: '本组输入的 32 个寄存器与全部数据内存一致' }
}

export interface Edge { from: number; to: number; kind: 'RAW' | 'WAR' | 'WAW' | 'MEM'; detail: string }
export function dependencies(body: Instruction[]): Edge[] {
  const edges: Edge[] = []
  for (let a = 0; a < body.length; a++) for (let b = a + 1; b < body.length; b++) {
    const x = body[a], y = body[b], xd = x.dest && x.dest > 0 ? x.dest : null, yd = y.dest && y.dest > 0 ? y.dest : null
    if (xd !== null && y.reads.includes(xd)) edges.push({ from: a, to: b, kind: 'RAW', detail: `R${xd}` })
    if (yd !== null && x.reads.includes(yd)) edges.push({ from: a, to: b, kind: 'WAR', detail: `R${yd}` })
    if (xd !== null && xd === yd) edges.push({ from: a, to: b, kind: 'WAW', detail: `R${xd}` })
    if (isMemory(x) && isMemory(y) && (x.op === 'SW' || y.op === 'SW')) edges.push({ from: a, to: b, kind: 'MEM', detail: '保守保留访存顺序（地址可能别名）' })
  }
  return edges
}
export function basicBlocks(p: Program): Instruction[][] {
  const blocks: Instruction[][] = []; let body: Instruction[] = []
  for (const i of p.instructions) { if (i.labels.length && body.length) { blocks.push(body); body = [] }; body.push(i); if (isBranch(i) || i.op === 'TEQ') { blocks.push(body); body = [] } }
  if (body.length) blocks.push(body)
  return blocks
}
export interface Schedule { source: string; log: string[]; edges: Edge[] }
/** List scheduling within basic blocks only. All dependencies are retained;
 * no alias speculation, register renaming, loop unrolling or value assumptions.
 * Convert ONLY non-delayed input: each branch receives exactly one new slot.
 */
export function autoSchedule(p: Program, c: Config, fillSlots: boolean): Schedule {
  validateConfig(c)
  if (c.delaySlot) throw new Error('自动转换要求基准关闭延迟槽；已有延迟槽请手工编辑，避免二次填槽')
  const log: string[] = [], output: string[] = ['.text'], allEdges: Edge[] = []
  for (const [blockIndex, block] of basicBlocks(p).entries()) {
    const end = block.at(-1)!, control = isBranch(end) || end.op === 'TEQ' ? end : null
    const body = control ? block.slice(0, -1) : [...block], edges = dependencies(body)
    for (const e of edges) allEdges.push({ ...e, from: body[e.from].id, to: body[e.to].id })
    const latency = (i: Instruction) => c.forwarding ? i.op === 'LW' ? c.memoryLatency + 1 : i.op === 'MUL' ? c.mulLatency : 1 : (i.op === 'MUL' ? c.mulLatency : 1) + (isMemory(i) ? c.memoryLatency : 1) + 1
    // Include the terminating branch in critical-path priorities even though it
    // cannot move. Otherwise its counter update gets postponed until the end,
    // creating precisely the ID-stage RAW that this experiment should expose.
    const ranked = control ? [...body, control] : body
    const rankEdges = dependencies(ranked)
    const rankNext = ranked.map(() => [] as number[])
    for (const e of rankEdges) rankNext[e.from].push(e.to)
    const heights = ranked.map(() => 0)
    for (let j = ranked.length - 1; j >= 0; j--) heights[j] = latency(ranked[j]) + Math.max(0, ...rankNext[j].map(to => heights[to]))
    const indegree = body.map(() => 0), next = body.map(() => [] as number[])
    for (const e of edges) { indegree[e.to]++; next[e.from].push(e.to) }
    const available = body.map((_, j) => j).filter(j => indegree[j] === 0)
    const scheduled: Instruction[] = [], ready = Array<number>(32).fill(0)
    let tick = 0
    while (available.length) {
      const start = (j: number) => Math.max(tick, ...body[j].reads.filter(r => r !== 0).map(r => ready[r]))
      available.sort((a, b) => start(a) - start(b) || heights[b] - heights[a] || a - b)
      const j = available.shift()!, i = body[j]; tick = start(j); if (i.dest) ready[i.dest] = tick + latency(i); tick++; scheduled.push(i)
      for (const to of next[j]) { indegree[to]--; if (indegree[to] === 0) available.push(to) }
    }
    let slot: Instruction | null = null
    if (fillSlots && control && isBranch(control)) {
      for (let j = scheduled.length - 1; j >= 0; j--) {
        const candidate = scheduled[j], crossed = [...scheduled.slice(j + 1), control]
        if (candidate.op !== 'NOP' && !dependencies([candidate, ...crossed]).some(e => e.from === 0)) { slot = candidate; scheduled.splice(j, 1); break }
      }
      log.push(`基本块 ${blockIndex + 1}：${slot ? `将「${slot.text}」移入延迟槽；不改变分支条件，两个方向均执行` : '没有可安全后移的指令，插入 NOP 保持语义'}`)
    }
    const labels = block[0].labels
    labels.forEach(label => output.push(`${label}:`))
    scheduled.forEach(i => output.push(i.text))
    if (control) output.push(control.text)
    if (fillSlots && control && isBranch(control)) output.push(slot ? `${slot.text} # 自动填入延迟槽` : 'NOP # 无安全候选')
    if (scheduled.some((i, j) => i.id !== body[j]?.id)) log.push(`基本块 ${blockIndex + 1}：按数据就绪时间与依赖链长度重排；保留 RAW / WAR / WAW / 内存约束`)
  }
  // Preserve legal labels at EOF, which can be jump targets.
  Object.entries(p.labels).filter(([, pc]) => pc === p.instructions.length).forEach(([name]) => output.push(`${name}:`))
  if (p.dataText) output.push('.data', p.dataText)
  if (!log.length) log.push('没有发现需要调整的顺序；合法调度不保证一定加速')
  return { source: output.join('\n'), log, edges: allEdges }
}
