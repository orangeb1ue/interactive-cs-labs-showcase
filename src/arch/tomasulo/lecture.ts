import type { ParamSpec, ParamValues, SimEvent, StepOutcome } from '../../core/types'
import { FU_PREFIX, MEM_WORDS, type FuClass } from './isa'
import type { RsEntry, SpaceTimeRow, TomasuloState } from './engine'

export const LECTURE_PARAMS: ParamSpec[] = [
  { key: 'mode', type: 'select', label: '处理机模式', default: 'legacy', group: '流出与控制', options: [{ value: 'legacy', label: '单流出 Tomasulo（原有模型）' }, { value: 'lecture', label: '双流出 Tomasulo（模式）' }] },
  { key: 'issueWidth', type: 'number', label: '模式每周期最多流出', default: 2, min: 1, max: 2, integer: true, group: '流出与控制' },
  { key: 'issuePolicy', type: 'select', label: '双流出分类规则', default: 'split', group: '流出与控制', options: [{ value: 'split', label: '严格分类：整数/访存/分支 + 浮点' }, { value: 'general', label: '两个通用槽' }], help: 'Issue in program order. A branch ends the issue group.' },
  { key: 'branchPrediction', type: 'select', label: '分支前瞻取指', default: 'taken', group: '流出与控制', options: [{ value: 'taken', label: '预测跳转；先流出，验证后执行' }, { value: 'none', label: '不预测；等待分支验证再流出' }], help: '教学简化：标签目标预先已知，预测总是跳转。未决分支之后只流出和换名，不执行；预测错误清除后续保留站、恢复换名。无 ROB、无完整推测执行。' },
  { key: 'maxDynamic', type: 'number', label: '动态流出上限（含错误路径）', default: 256, min: 16, max: 1000, integer: true, group: '流出与控制' },
  { key: 'sharedAlu', type: 'boolean', label: '访存地址计算与整数运算共用 ALU', default: true, group: '分阶段访存（模式）' },
  { key: 'addrUnits', type: 'number', label: '专用地址加法器数量（不共用时）', default: 1, min: 1, max: 8, integer: true, group: '分阶段访存（模式）' },
  { key: 'addrLat', type: 'number', label: '有效地址计算延迟', default: 1, min: 1, max: 40, integer: true, group: '分阶段访存（模式）' },
  { key: 'memUnits', type: 'number', label: '访存部件数量（非流水）', default: 1, min: 1, max: 8, integer: true, group: '分阶段访存（模式）' },
  { key: 'memLat', type: 'number', label: '存储器访问延迟（Load / Store）', default: 1, min: 1, max: 40, integer: true, group: '分阶段访存（模式）' },
  { key: 'initialI', type: 'text', label: '整数寄存器初值', default: '', placeholder: 'R1=24,R2=0', group: '初始状态', help: '逗号或换行分隔；未指定为 0，R0 恒为 0。' },
  { key: 'initialF', type: 'text', label: '浮点寄存器初值', default: '', placeholder: 'F2=3', group: '初始状态', help: '未指定 F[i]=i+1。' },
  { key: 'initialMem', type: 'text', label: '存储器初值（字地址）', default: '', placeholder: '24=25,16=17,8=9', group: '初始状态', help: '地址范围 0..63；未指定 M[a]=a+1。8 为地址步长，不转换为字节索引。' },
]

export interface LectureCfg {
  mode: 'legacy' | 'lecture'
  issueWidth: number
  issuePolicy: 'split' | 'general'
  branchPrediction: 'taken' | 'none'
  maxDynamic: number
  sharedAlu: boolean
  addrUnits: number
  addrLat: number
  memUnits: number
  memLat: number
}

export const LECTURE_DEFAULTS = Object.fromEntries(LECTURE_PARAMS.map(p => [p.key, p.default])) as ParamValues
export function readLectureCfg(params: ParamValues): LectureCfg | string {
  const p = { ...LECTURE_DEFAULTS, ...params }
  for (const spec of LECTURE_PARAMS) {
    const v = p[spec.key]
    if (spec.type === 'number' && (!Number.isInteger(v) || Number(v) < spec.min! || Number(v) > spec.max!)) return `参数错误：${spec.label} 必须在 ${spec.min}..${spec.max} 内`
    if (spec.type === 'select' && !spec.options.some(o => o.value === v)) return `参数错误：${spec.label}`
    if (spec.type === 'boolean' && typeof v !== 'boolean') return `参数错误：${spec.label}`
  }
  const { mode, issueWidth, issuePolicy, branchPrediction, maxDynamic, sharedAlu, addrUnits, addrLat, memUnits, memLat } = p
  return { mode, issueWidth, issuePolicy, branchPrediction, maxDynamic, sharedAlu, addrUnits, addrLat, memUnits, memLat } as LectureCfg
}

/** Validate all assignments before returning state; no silent coercion of malformed input. */
export function initializeValues(s: TomasuloState, params: ParamValues): TomasuloState {
  for (const [key, values, prefix] of [['initialI', s.regsI, '(?:R|\\$)'], ['initialF', s.regsF, 'F'], ['initialMem', s.mem, '']] as const) {
    for (const item of String(params[key] ?? '').split(/[,;\n]/).map(v => v.trim()).filter(Boolean)) {
      const m = new RegExp(`^${prefix}(\\d+)\\s*=\\s*([+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:e[+-]?\\d+)?)$`, 'i').exec(item)
      const index = m ? Number(m[1]) : -1, value = m ? Number(m[2]) : NaN
      if (!m || index >= values.length || !Number.isFinite(value) || (key === 'initialI' && (!Number.isSafeInteger(value) || (index === 0 && value !== 0)))) {
        s.parseError = `初值错误 ${key}：${item}`
        return s
      }
      values[index] = value
    }
  }
  return s
}

export interface CycleActivity {
  cycle: number
  slots: (number | null)[]
  issueReason: string
  units: { unit: string; seq: number; stage: 'exec' | 'memory' }[]
}

const classes: FuClass[] = ['add', 'mul', 'int', 'load', 'store']
const entries = (s: TomasuloState) => classes.flatMap(k => s.stations[k].filter((e): e is RsEntry => e !== null)).sort((a, b) => a.seq - b.seq)
const unresolved = (r: SpaceTimeRow) => r.op === 'bnez' && r.branchResolved == null && r.squashedAt == null
export const usesStages = (s: TomasuloState) => s.cfg.mode === 'lecture' || s.program.some(i => i.op === 'bnez')
export const rowFinished = (r: SpaceTimeRow) => r.write !== null || r.memWrite !== null || r.branchResolved != null || r.squashedAt != null

/** Split execution: branch speculation stops at issue. No wrong-path instruction can execute.
 * Thus architectural values need no rollback; rebuilding the rename map from surviving
 * dynamic writers (including completed, hidden WAW writers) is sufficient on a squash.
 */
export function stepLecture(state: TomasuloState): StepOutcome<TomasuloState> {
  const s = structuredClone(state), c = ++s.cycle, cfg = s.cfg
  const events: SimEvent[] = []
  const emit = (kind: string, message: string, actor = 'Tomasulo') => events.push({ t: c, kind, actor, message })
  const width = cfg.mode === 'legacy' ? 1 : cfg.issueWidth
  const activity: CycleActivity = { cycle: c, slots: Array(width).fill(null), issueReason: '', units: [] }
  s.activity = [...(s.activity ?? []), activity]
  const release = (e: RsEntry) => { const a = s.stations[e.cls]; a[a.findIndex(x => x?.seq === e.seq)] = null }
  const controlBlock = (seq: number) => s.rows.find(r => r.seq < seq && (unresolved(r) || r.branchResolved === c) && r.squashedAt == null)
  const rebuild = () => {
    s.regStatusF.fill(null); s.regStatusI.fill(null)
    for (const r of s.rows) {
      const ins = s.program[r.index]
      if (r.squashedAt != null || !ins.writesReg || ins.dest === null || (ins.destIsInt && ins.dest === 0)) continue
      const status = ins.destIsInt ? s.regStatusI : s.regStatusF
      if (r.write !== null) {
        status[ins.dest] = null
        ;(ins.destIsInt ? s.regsI : s.regsF)[ins.dest] = r.result!
        ;(ins.destIsInt ? s.symbolsI : s.symbolsF)[ins.dest] = r.symbolicResult!
      } else status[ins.dest] = r.tag
    }
  }
  let redirect = false
  const complete = (e: RsEntry) => {
    const r = s.rows[e.seq]
    if (e.stage === 'address') {
      r.execEnd = c
      e.addr = e.vj! + e.imm!; r.address = e.addr
      if (!Number.isInteger(e.addr) || e.addr < 0 || e.addr >= MEM_WORDS) {
        s.runtimeError = `${e.text} 的访存地址 ${e.addr} 越界（0..${MEM_WORDS - 1}）`; return
      }
      e.stage = 'memory'; e.phase = 'wait'; r.reason = '地址已算好；下一拍申请访存，Store 另等数据'
    } else if (e.stage === 'memory') {
      r.memEnd = c
      if (e.op === 's.d') {
        s.mem[e.addr!] = e.vk!; s.memorySymbols[e.addr!] = e.sk
        r.memWrite = c; r.reason = `M[${e.addr}] ← ${e.vk}；Store 不使用 CDB`
        s.storeDoneCount++; release(e); emit('store', r.reason, e.tag)
      } else {
        e.result = s.mem[e.addr!]; e.symbolicResult = s.memorySymbols[e.addr!] ?? `M[${e.addr}]`
        e.phase = 'ready'; e.readySince = c + 1; r.reason = '访存完成，下一拍竞争 CDB'
      }
    } else {
      r.execEnd = c
      if (e.op === 'bnez') {
        const ins = s.program[e.index], actual = e.vj !== 0 ? ins.target! : ins.index + 1
        r.branchResolved = c; r.branchTaken = e.vj !== 0
        r.reason = `R${ins.src1}=${e.vj}，${r.branchTaken ? '跳转' : '不跳转'}；分支不使用 CDB`
        release(e)
        if (cfg.branchPrediction === 'none' || r.predictedPc !== actual) {
          for (const younger of s.rows.filter(x => x.seq > e.seq && x.squashedAt == null)) {
            younger.squashedAt = c; younger.reason = `D${e.seq + 1} 分支预测错误，清除错误路径`
          }
          for (const k of classes) s.stations[k] = s.stations[k].map(x => x && x.seq > e.seq ? null : x)
          s.pc = actual; s.iteration = r.iteration! + (r.branchTaken && actual <= ins.index ? 1 : 0)
          rebuild(); redirect = true
          emit('branch', `${r.reason}；${cfg.branchPrediction === 'none' ? '恢复取指' : '预测错误，清除后续指令并恢复换名'}`, e.tag)
        } else emit('branch', `${r.reason}；预测正确`, e.tag)
      } else {
        const a = e.vj!, b = e.vk!
        e.result = e.op === 'add.d' ? a + b : e.op === 'sub.d' ? a - b : e.op === 'mul.d' ? a * b : e.op === 'div.d' ? a / b : e.op === 'subi' ? a - e.imm! : a + e.imm!
        const op = ({ 'add.d': '+', 'sub.d': '−', 'mul.d': '×', 'div.d': '÷', addi: '+', subi: '−' } as Record<string, string>)[e.op]
        const expr = `(${e.sj} ${op} ${e.cls === 'int' ? e.imm : e.sk})`
        e.symbolicResult = expr.length > 240 ? `结果(D${e.seq + 1})` : expr
        e.phase = 'ready'; e.readySince = c + 1; r.reason = '执行完成，下一拍竞争 CDB'
      }
    }
  }
  const poolOf = (e: RsEntry) => e.stage === 'memory' ? 'Memory' : e.stage === 'address' ? cfg.sharedAlu ? 'Int' : 'Address' : e.cls === 'int' ? 'Int' : e.cls === 'add' ? 'Add' : 'Mult'
  const capacities: Record<string, number> = { Int: cfg.intUnits, Address: cfg.addrUnits, Add: cfg.addUnits, Mult: cfg.mulUnits, Memory: cfg.memUnits }
  const occupied = new Set<string>()
  // Occupancy sampled at the beginning of the cycle: completion does not free a unit this cycle.
  for (const e of entries(s).filter(e => e.phase === 'exec')) {
    occupied.add(e.unit!); activity.units.push({ unit: e.unit!, seq: e.seq, stage: e.stage === 'memory' ? 'memory' : 'exec' })
    s.rows[e.seq].reason = `${e.unit} 正在${e.stage === 'memory' ? '访存' : '执行'}`
    if (--e.remaining === 0) complete(e)
  }
  for (const e of entries(s).filter(e => e.phase === 'wait')) {
    const r = s.rows[e.seq], branch = controlBlock(e.seq)
    if (r.squashedAt != null) continue
    if (branch) { r.reason = `控制相关：等待 D${branch.seq + 1} BNEZ 验证（仅提前流出）`; continue }
    if (e.stage === 'memory' && r.execEnd! >= c) continue
    const tags = e.stage === 'address' ? [e.qj] : [e.qj, e.qk]
    if (tags.some(Boolean)) { r.reason = `RAW：等待 ${tags.filter(Boolean).join('、')} 广播${e.op === 's.d' && e.stage === 'memory' ? '存数数据' : '源操作数'}`; continue }
    if (e.stage === 'memory') {
      // Unknown older addresses block disambiguation. Known distinct addresses can pass.
      // Same-address accesses preserve program order; stores also preserve store order.
      const blocker = s.rows.find(old => old.seq < e.seq && old.squashedAt == null && (old.cls === 'store' || (e.op === 's.d' && old.cls === 'load')) &&
        (old.memEnd == null || old.memEnd >= c) && (old.address == null || old.address === e.addr || (e.op === 's.d' && old.cls === 'store')))
      if (blocker) { r.reason = `访存次序：等待 D${blocker.seq + 1} 地址/同址访问/较早 Store 完成`; continue }
    }
    const pool = poolOf(e)
    const unit = Array.from({ length: capacities[pool] }, (_, i) => `${pool}${i + 1}`).find(u => !occupied.has(u))
    if (!unit) { r.reason = `结构冲突：等待 ${pool} 部件${pool === 'Int' && cfg.sharedAlu ? '（整数与地址计算共用）' : ''}`; continue }
    if (e.op === 'div.d' && e.vk === 0) { s.runtimeError = `${e.text} 除零错误`; break }
    occupied.add(unit); e.unit = unit; e.phase = 'exec'
    activity.units.push({ unit, seq: e.seq, stage: e.stage === 'memory' ? 'memory' : 'exec' })
    const lat = e.stage === 'memory' ? cfg.memLat : e.stage === 'address' ? cfg.addrLat : e.cls === 'int' ? cfg.intLat : e.cls === 'add' ? cfg.addLat : e.op === 'mul.d' ? cfg.mulLat : cfg.divLat
    if (e.stage === 'memory') r.memStart = c
    else { r.execStart = c; e.execStart = c }
    e.remaining = lat
    r.reason = `源操作数就绪，取得 ${unit}，${e.stage === 'address' ? '计算有效地址' : e.stage === 'memory' ? '访问存储器' : '开始执行'}`
    emit('exec', `D${e.seq + 1} ${e.text}：${r.reason}`, e.tag)
    if (--e.remaining === 0) complete(e)
  }
  // All execution decisions precede CDB: a broadcast wakes consumers for the next cycle.
  const candidates = entries(s).filter(e => e.phase === 'ready' && e.readySince! <= c).sort((a, b) => a.readySince! - b.readySince! || a.seq - b.seq)
  if (candidates.length > cfg.cdbWidth) { s.cdbConflictCycles++; emit('cdb-conflict', `${candidates.length} 条结果争用 ${cfg.cdbWidth} 路 CDB`) }
  for (const e of candidates) s.rows[e.seq].reason = 'CDB 竞争：按完成周期、流出序等待广播'
  for (const w of candidates.slice(0, cfg.cdbWidth)) {
    const r = s.rows[w.seq]; r.write = c; r.result = w.result; r.symbolicResult = w.symbolicResult
    r.reason = `CDB 广播 ${w.result}；唤醒所有等待 ${w.tag} 的消费者`
    for (const e of entries(s)) {
      for (const side of ['j', 'k'] as const) if (e[`q${side}`] === w.tag) {
        e[`q${side}`] = null; e[`v${side}`] = w.result; e[`s${side}`] = w.symbolicResult
        s.rows[e.seq].capturedAt.push(c); s.captureCount++
      }
    }
    const status = w.destIsInt ? s.regStatusI : s.regStatusF
    if (w.dest !== null && status[w.dest] === w.tag) {
      status[w.dest] = null
      ;(w.destIsInt ? s.regsI : s.regsF)[w.dest] = w.result!
      ;(w.destIsInt ? s.symbolsI : s.symbolsF)[w.dest] = w.symbolicResult!
    }
    s.writtenCount++; release(w); emit('write', `${w.tag}：${r.reason}`, w.tag)
  }
  const usedClasses = new Set<string>()
  for (let slot = 0; slot < width && s.pc < s.programLength && !s.runtimeError; slot++) {
    if (redirect) { activity.issueReason = '分支重定向，下一拍恢复流出'; break }
    if (cfg.branchPrediction === 'none' && s.rows.some(unresolved)) { activity.issueReason = '等待分支验证（未启用预测）'; break }
    const ins = s.program[s.pc], kind = ins.cls === 'add' || ins.cls === 'mul' ? 'fp' : 'int'
    if (cfg.issuePolicy === 'split' && usedClasses.has(kind)) { activity.issueReason = `严格分类：本拍${kind === 'fp' ? '浮点' : '整数/访存/分支'}槽已用；不越过队首`; break }
    const idx = s.stations[ins.cls].findIndex(e => e === null)
    if (idx < 0) { s.issueBlockRs++; activity.issueReason = `${ins.cls} 保留站/缓冲已满；按序停在队首`; break }
    if (s.rows.length >= cfg.maxDynamic) { s.runtimeError = `达到动态流出上限 ${cfg.maxDynamic}（含错误路径），请检查循环是否终止或提高上限`; break }
    const seq = s.rows.length, tag = `${FU_PREFIX[ins.cls]}${idx + 1}@D${seq + 1}`
    const source = (reg: number | null, integer: boolean) => {
      if (reg === null) return { q: null, v: null, sym: null }
      const q = (integer ? s.regStatusI : s.regStatusF)[reg]
      return { q, v: q ? null : (integer ? s.regsI : s.regsF)[reg], sym: q ? null : (integer ? s.symbolsI : s.symbolsF)[reg] }
    }
    const a = source(ins.src1, kind === 'int'), b = source(ins.src2, false)
    const producers = [a.q, b.q].filter((x): x is string => x !== null)
    const deps = producers.map(t => s.rows.find(r => r.tag === t)!.seq)
    const e: RsEntry = { tag, seq, index: ins.index, text: ins.text, op: ins.op, cls: ins.cls, dest: ins.dest, destIsInt: ins.destIsInt, imm: ins.imm,
      qj: a.q, vj: a.v, sj: a.sym, qk: b.q, vk: b.v, sk: b.sym, symbolicResult: null,
      phase: 'wait', remaining: 0, readySince: null, execStart: null, addr: null, result: null,
      stage: ins.cls === 'load' || ins.cls === 'store' ? 'address' : 'arithmetic' }
    s.stations[ins.cls][idx] = e
    s.rows.push({ seq, index: ins.index, text: ins.text, tag, cls: ins.cls, op: ins.op, issue: c, execStart: null, execEnd: null, write: null, memWrite: null,
      waitedTags: producers, capturedAt: [], dependencies: deps, iteration: s.iteration ?? 1, reason: producers.length ? `已流出；RAW 等待 ${producers.join('、')}` : '已流出；下一拍申请执行',
      predictedPc: ins.op === 'bnez' && cfg.branchPrediction === 'taken' ? ins.target : undefined })
    if (ins.writesReg && ins.dest !== null && !(ins.destIsInt && ins.dest === 0)) (ins.destIsInt ? s.regStatusI : s.regStatusF)[ins.dest] = tag
    activity.slots[slot] = seq; usedClasses.add(kind); s.issuedCount++; s.pc++
    s.baselineCycles += 1 + (ins.cls === 'load' || ins.cls === 'store' ? cfg.addrLat + cfg.memLat : ins.cls === 'int' ? cfg.intLat : ins.cls === 'add' ? cfg.addLat : ins.op === 'mul.d' ? cfg.mulLat : cfg.divLat) + (ins.writesReg ? 1 : 0)
    emit('issue', `D${seq + 1} 第${s.iteration ?? 1}轮 ${ins.text} → ${tag}；${s.rows[seq].reason}`, tag)
    if (ins.op === 'bnez') {
      if (cfg.branchPrediction === 'taken') { s.pc = ins.target!; if (s.pc <= ins.index) s.iteration = (s.iteration ?? 1) + 1 }
      activity.issueReason = '分支结束本拍流出包；目标从下一拍流出'; break
    }
  }
  if (!activity.issueReason) activity.issueReason = s.pc >= s.programLength ? '已到程序末尾' : '达到流出宽度'
  if (s.cycle >= 2000 && entries(s).length) s.runtimeError = '超过周期上限 2000'
  if (s.runtimeError) emit('error', s.runtimeError)
  if (s.pc >= s.programLength && s.rows.every(rowFinished)) { s.doneAnnounced = true; emit('done', `程序完成：${c} 周期；有效指令 ${s.rows.filter(r => r.squashedAt == null).length}，清除错误路径 ${s.rows.filter(r => r.squashedAt != null).length} 条`) }
  s.recentEvents = [...s.recentEvents, ...events].slice(-400); s.eventCount += events.length
  return { state: s, events }
}
