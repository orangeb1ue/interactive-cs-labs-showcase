import type { MetricGroup, ParamSpec, ParamValues, SimEvent, Simulator, StepOutcome } from '../../core/types'
import { MEM_WORDS, VLR_MAX, parseVecProgram, type VecOp, type VecUnit, type VInstr } from './isa'

export { ISA_HELP, MAX_PROGRAM, MEM_WORDS, VLR_MAX, parseVecProgram } from './isa'
export type { VecOp, VecUnit, VInstr, VAsmError, VParseResult } from './isa'

/**
 * 向量处理与数据级并行教学模拟器（ 启动/链接/分段开采； SIMD 与存储体冲突）。
 *
 * ── 模型假设（与真实向量机的差异全部写入实验 assumptions）────────────────────
 * 1. 每步 = 1 个时钟周期。时间约定（全机统一口径）：
 *    指令在周期 t0 启动（部件开始占用）后，第 k 个元素（k=1..n）在
 *    t0 + s + (k-1)×r 拍产出（s = 部件启动时间，r = 每元素速率，n = VLR）；
 *    单条指令总耗时 = s + (⌈n/L⌉-1)×r + 1 拍（L = SIMD 通道数）；
 *    L=1、r=1 时即 s+n。锚点：n=64、s=10、r=1 → 74 拍。
 * 2. 每周期三段固定顺序：①产出/完成（按程序序）→ ②发射（按程序序、顺序发射，
 *    部件忙则阻塞后继）→ ③访存（load 在前 store 在后，各按程序序）。
 *    因此链接的后继可与前驱同拍交接（①产出后②立即启动），而非链接的后继要等
 *    前驱"整条完成"的下一拍（end < c）才发射——对应整条写回向量寄存器堆的 1 拍交接。
 * 3. 链接（chaining）语义：开启时后继在前驱产出第 1 组元素后当拍启动、逐组交接；
 *    单源 L=1 时后继第 k 元素在前驱第 k 元素产出后 s2 拍产出，两条依赖指令
 *    总周期 = s1+s2+n（锚点 s1=s2=10、n=64 → 84），执行区间重叠可从状态直接观察；
 *    关闭时总周期 = s1+n+s2+n（锚点 148）。运算指令产出组 g 的门控：
 *    P(g) = max(启动节拍, max over 源元素 g 组完成周期 + 本部件 s)——绝不超越源。
 * 4. 功能部件：访存读（LV）、访存写（SV）、加法（ADDV/SUBV）、乘法（MULV）各一个，
 *    同一时刻每部件至多 1 条指令（同部件后继等前驱 end 之后的拍启动）。
 * 5. 访存：内存 B 体共 1024 字，元素 i（0 基）地址 = 基址 + i×步长，体号 = 地址 mod B；
 *    同一拍同一体至多 1 次访存（读写共用体端口）；访存按元素序严格按序发起、
 *    遇体占用即停等（低编号元素优先、无超越），体占用 1 拍；每拍每指令至多发起 L 次；
 *    发起后 s 拍完成（LV 完成拍读内存当前值，SV 完成拍写入内存）。
 *    步长为体数倍数时全部落同一体 → 串行化为每拍 1 次；错开步长后各体并行、
 *    每拍至多 L 次（lanes=1 时发射口本身每拍 1 次，冲突不放大耗时）。
 * 6. 标量对比基线为模型推算：每条向量指令的标量等价循环 = VLR × c（无重叠）。
 * 7. 依赖只按"向量寄存器的最近生产者"在发射时确定（类记分牌快照）；向量寄存器
 *    WAR/WAW 竞争与内存相关性不检测（教学程序应使用不同目的寄存器）。
 * 8. 有界性：CYCLE_LIMIT 周期保护，超限置 limitError 明确报错停机（绝不静默）。
 *
 * ── 未实现行为（明确不支持，属其他知识点）──────────────────────────────────
 * 不建模：GPU/SIMT、掩码/稀疏向量、向量长度动态改变、Cache/虚拟内存、异常。
 */

// ---------------- 常量 ----------------

/** 事件环形缓冲上限 */
const MAX_RECENT_EVENTS = 200
/** 体占用热图记录的最近访存拍数（环形） */
export const BANK_LOG_CAP = 48
/** 周期保护上限：超限置错误停机（绝不静默循环） */
export const CYCLE_LIMIT = 800

const UNIT_LABEL: Record<VecUnit, string> = {
  load: '访存读部件 (Load)',
  store: '访存写部件 (Store)',
  add: '加法部件 (Add)',
  mul: '乘法部件 (Mul)',
}

// ---------------- 参数 ----------------

export const DEFAULT_PROGRAM = `LV V1,(R0)
MULV V2,V1,V1
SV (R0),V2`

function numParam(params: ParamValues, key: string, fallback: number): number {
  const v = params[key]
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? n : fallback
}

export interface VectorCfg {
  vlr: number
  lanes: number
  chaining: boolean
  loadStart: number; loadRate: number
  storeStart: number; storeRate: number
  addStart: number; addRate: number
  mulStart: number; mulRate: number
  banks: number
  scalarCpi: number
}

const START_RANGE = [0, 30]
const RATE_RANGE = [1, 4]

export const PARAM_SPECS: ParamSpec[] = [
  {
    key: 'programText', type: 'text', label: '向量指令程序',
    multiline: true, default: DEFAULT_PROGRAM,
    placeholder: 'LV V1,(R0)\nMULV V2,V1,V1\nSV (R0),V2',
    help: 'LV Vd,(R|地址)[,步长]；SV (R|地址),Va[,步长]；ADDV/SUBV/MULV Vd,Va,Vb。向量寄存器 V0..V7；# 注释；≤8 条直线指令；地址 0..1023 运行前校验。',
    group: '程序',
    validate: (v) => {
      const r = parseVecProgram(v)
      if (!r.ok) return r.errors.map((e) => `第${e.line}行：${e.message}`).join('；')
      if (r.program.length === 0) return '程序为空：请至少写一条向量指令'
      return null
    },
  },
  { key: 'vlr', type: 'number', label: '向量长度 VLR（Vector Length Register）', default: 64, min: 1, max: VLR_MAX, integer: true, unit: '元素', group: '向量配置', help: '每条向量指令处理的元素数；VLR 内一次完成，分段开采自动进行、不显式建模' },
  { key: 'lanes', type: 'number', label: 'SIMD 通道数 Lanes', default: 1, min: 1, max: 8, integer: true, group: '向量配置', help: '每拍每部件至多产出/发起 L 个元素；L=1 为纯向量流水' },
  { key: 'chaining', type: 'boolean', label: '链接 Chaining', default: true, group: '向量配置', help: '开启：后继指令在前驱产出第 1 组元素后当拍启动、逐组交接；关闭：等前驱整条完成后下一拍才启动' },
  { key: 'loadStart', type: 'number', label: '访存读启动时间 s', default: 12, min: START_RANGE[0], max: START_RANGE[1], integer: true, unit: '周期', group: '功能部件启动 s 与速率 r', help: '元素发起访存后 s 拍完成（存储延迟）；总耗时 = s + 元素流水时间' },
  { key: 'loadRate', type: 'number', label: '访存读每元素速率 r', default: 1, min: RATE_RANGE[0], max: RATE_RANGE[1], integer: true, unit: '周期/元素', group: '功能部件启动 s 与速率 r' },
  { key: 'storeStart', type: 'number', label: '访存写启动时间 s', default: 12, min: START_RANGE[0], max: START_RANGE[1], integer: true, unit: '周期', group: '功能部件启动 s 与速率 r' },
  { key: 'storeRate', type: 'number', label: '访存写每元素速率 r', default: 1, min: RATE_RANGE[0], max: RATE_RANGE[1], integer: true, unit: '周期/元素', group: '功能部件启动 s 与速率 r' },
  { key: 'addStart', type: 'number', label: '加法启动时间 s', default: 10, min: START_RANGE[0], max: START_RANGE[1], integer: true, unit: '周期', group: '功能部件启动 s 与速率 r' },
  { key: 'addRate', type: 'number', label: '加法每元素速率 r', default: 1, min: RATE_RANGE[0], max: RATE_RANGE[1], integer: true, unit: '周期/元素', group: '功能部件启动 s 与速率 r' },
  { key: 'mulStart', type: 'number', label: '乘法启动时间 s', default: 20, min: START_RANGE[0], max: START_RANGE[1], integer: true, unit: '周期', group: '功能部件启动 s 与速率 r' },
  { key: 'mulRate', type: 'number', label: '乘法每元素速率 r', default: 1, min: RATE_RANGE[0], max: RATE_RANGE[1], integer: true, unit: '周期/元素', group: '功能部件启动 s 与速率 r' },
  { key: 'banks', type: 'number', label: '存储体数 Banks', default: 8, min: 1, max: 16, integer: true, group: '存储系统', help: '体号 = 地址 mod 体数；同一拍同一体至多 1 次访存。步长为体数倍数时访问串行化于同一体' },
  { key: 'scalarCpi', type: 'number', label: '标量每元素周期 c', default: 2, min: 1, max: 10, integer: true, unit: '周期/元素', group: '存储系统', help: '标量基线（模型推算）：每条向量指令的标量等价循环 = VLR × c，无重叠' },
]

export function startupOf(cfg: VectorCfg, unit: VecUnit): number {
  switch (unit) {
    case 'load': return cfg.loadStart
    case 'store': return cfg.storeStart
    case 'add': return cfg.addStart
    case 'mul': return cfg.mulStart
  }
}

export function rateOf(cfg: VectorCfg, unit: VecUnit): number {
  switch (unit) {
    case 'load': return cfg.loadRate
    case 'store': return cfg.storeRate
    case 'add': return cfg.addRate
    case 'mul': return cfg.mulRate
  }
}

function readCfg(params: ParamValues): VectorCfg | string {
  const cfg: VectorCfg = {
    vlr: numParam(params, 'vlr', 64),
    lanes: numParam(params, 'lanes', 1),
    chaining: params.chaining === true,
    loadStart: numParam(params, 'loadStart', 12), loadRate: numParam(params, 'loadRate', 1),
    storeStart: numParam(params, 'storeStart', 12), storeRate: numParam(params, 'storeRate', 1),
    addStart: numParam(params, 'addStart', 10), addRate: numParam(params, 'addRate', 1),
    mulStart: numParam(params, 'mulStart', 20), mulRate: numParam(params, 'mulRate', 1),
    banks: numParam(params, 'banks', 8),
    scalarCpi: numParam(params, 'scalarCpi', 2),
  }
  const checks: [string, number, number, number][] = [
    ['向量长度 VLR', cfg.vlr, 1, VLR_MAX],
    ['SIMD 通道数', cfg.lanes, 1, 8],
    ['存储体数', cfg.banks, 1, 16],
    ['标量每元素周期', cfg.scalarCpi, 1, 10],
    ['访存读启动时间', cfg.loadStart, START_RANGE[0], START_RANGE[1]],
    ['访存读每元素速率', cfg.loadRate, RATE_RANGE[0], RATE_RANGE[1]],
    ['访存写启动时间', cfg.storeStart, START_RANGE[0], START_RANGE[1]],
    ['访存写每元素速率', cfg.storeRate, RATE_RANGE[0], RATE_RANGE[1]],
    ['加法启动时间', cfg.addStart, START_RANGE[0], START_RANGE[1]],
    ['加法每元素速率', cfg.addRate, RATE_RANGE[0], RATE_RANGE[1]],
    ['乘法启动时间', cfg.mulStart, START_RANGE[0], START_RANGE[1]],
    ['乘法每元素速率', cfg.mulRate, RATE_RANGE[0], RATE_RANGE[1]],
  ]
  for (const [name, v, lo, hi] of checks) {
    if (!Number.isInteger(v) || v < lo || v > hi) {
      return `参数错误：${name}必须为 ${lo}..${hi} 的整数，当前为 ${v}`
    }
  }
  return cfg
}

// ---------------- 状态 ----------------

/** 一条向量指令的运行时空行（纯数据，可序列化） */
export interface RowState {
  seq: number
  text: string
  op: VecOp
  unit: VecUnit
  /** 发射启动周期（部件开始占用）；未发射为 null */
  start: number | null
  /** 最后一个元素完成周期；未完成为 null */
  end: number | null
  /** 已完成元素数 */
  produced: number
  /** 已发起访存的元素数（LV/SV） */
  accessed: number
  /** 是否经链接与前驱重叠启动（真实观察标志） */
  chainedStart: boolean
  /** 发射时记录的源向量寄存器生产者行号（依赖快照） */
  srcSeqs: number[]
  /** 每元素完成周期（null = 未完成；SV/LV 的访存发起后即预写完成拍） */
  completionAt: (number | null)[]
  /** 标量等价循环（模型推算 = VLR × c） */
  scalarEquiv: number
}

export interface VectorState {
  cycle: number
  pc: number
  program: VInstr[]
  programLength: number
  cfg: VectorCfg
  parseError: string | null
  limitError: string | null
  doneAnnounced: boolean
  rows: RowState[]
  /** 向量寄存器：最近生产者行号（null=从未写，值全 0）与当前值 */
  vregs: { producer: number | null; values: number[] }[]
  /** 数据内存 1024 字，初值 mem[a] = a + 1 */
  mem: number[]
  /** 每体累计访存次数 */
  bankCount: number[]
  /** 最近若干访存拍的每体占用（环形，热图用；counts 长度 = 体数，取值 0/1） */
  bankLog: { t: number; counts: number[] }[]
  totalAccesses: number
  /** 至少一次访存停等的周期数 */
  conflictCycles: number
  /** 停等（被体占用挡下）的访存尝试次数 */
  conflictBlocks: number
  recentEvents: SimEvent[]
  eventCount: number
}

function makeErrorState(msg: string, cfg: VectorCfg): VectorState {
  return {
    cycle: 0, pc: 0, program: [], programLength: 0, cfg,
    parseError: msg, limitError: null, doneAnnounced: false, rows: [],
    vregs: Array.from({ length: 8 }, () => ({ producer: null, values: new Array(cfg.vlr).fill(0) })),
    mem: new Array(MEM_WORDS).fill(0),
    bankCount: new Array(cfg.banks).fill(0),
    bankLog: [], totalAccesses: 0, conflictCycles: 0, conflictBlocks: 0,
    recentEvents: [], eventCount: 0,
  }
}

function isDoneInternal(s: VectorState): boolean {
  if (s.parseError || s.limitError) return true
  if (s.pc < s.programLength) return false
  return s.rows.every((r) => r.end !== null)
}

/** 指令对某部件的占用：start..end（含）期间部件忙 */
function unitFree(s: VectorState, unit: VecUnit, c: number): boolean {
  for (const row of s.rows) {
    if (row.unit !== unit || row.start === null) continue
    if (row.end === null || row.end >= c) return false
  }
  return true
}

/** 运算指令产出组 g 的数据门控：所有源元素的完成周期最大值 + 本部件启动时间 */
function arithGate(s: VectorState, row: RowState, g: number, su: number, L: number, n: number): number {
  let gate = 0
  const from = g * L
  const to = Math.min((g + 1) * L, n)
  for (const p of row.srcSeqs) {
    const prow = s.rows[p]
    if (!prow) continue
    for (let k = from; k < to; k++) {
      const ca = prow.completionAt[k]
      if (ca === null) return Number.MAX_SAFE_INTEGER
      if (ca + su > gate) gate = ca + su
    }
  }
  return gate
}

function pushRecent(s: VectorState, ev: SimEvent): void {
  s.recentEvents.push(ev)
  if (s.recentEvents.length > MAX_RECENT_EVENTS) s.recentEvents.splice(0, s.recentEvents.length - MAX_RECENT_EVENTS)
  s.eventCount++
}

function fmtRange(from: number, to: number): string {
  return from + 1 === to ? `${to}` : `${from + 1}..${to}`
}

// ---------------- 引擎 ----------------

export const vectorSimulator: Simulator<VectorState, ParamValues> = {
  initState(params) {
    const cfgOrErr = readCfg(params)
    if (typeof cfgOrErr === 'string') {
      return makeErrorState(cfgOrErr, {
        vlr: 64, lanes: 1, chaining: true,
        loadStart: 12, loadRate: 1, storeStart: 12, storeRate: 1,
        addStart: 10, addRate: 1, mulStart: 20, mulRate: 1, banks: 8, scalarCpi: 2,
      })
    }
    const cfg = cfgOrErr
    const parsed = parseVecProgram(String(params.programText ?? ''))
    if (!parsed.ok) {
      return makeErrorState(parsed.errors.map((e) => `第${e.line}行：${e.message}`).join('；'), cfg)
    }
    if (parsed.program.length === 0) {
      return makeErrorState('程序为空：请至少写一条向量指令', cfg)
    }
    // 地址越界校验（结合 VLR 逐元素计算）
    for (const ins of parsed.program) {
      if (ins.unit !== 'load' && ins.unit !== 'store') continue
      for (let i = 0; i < cfg.vlr; i++) {
        const addr = ins.base + i * ins.stride
        if (addr < 0 || addr >= MEM_WORDS) {
          return makeErrorState(`第${ins.line}行：访存地址越界（元素 ${i + 1} 地址 ${addr}，有效范围 0..${MEM_WORDS - 1}）；请调整基址或步长`, cfg)
        }
      }
    }
    const program = parsed.program
    return {
      cycle: 0, pc: 0, program, programLength: program.length, cfg,
      parseError: null, limitError: null, doneAnnounced: false, rows: [],
      vregs: Array.from({ length: 8 }, () => ({ producer: null, values: new Array(cfg.vlr).fill(0) })),
      mem: Array.from({ length: MEM_WORDS }, (_, a) => a + 1),
      bankCount: new Array(cfg.banks).fill(0),
      bankLog: [], totalAccesses: 0, conflictCycles: 0, conflictBlocks: 0,
      recentEvents: [], eventCount: 0,
    }
  },

  isDone(state) {
    return isDoneInternal(state)
  },

  describeStep(state) {
    if (state.parseError) return `程序未能运行：${state.parseError}`
    if (state.limitError) return `已停机：${state.limitError}`
    const n = state.cfg.vlr
    const run = state.rows
      .filter((r) => r.start !== null && r.end === null)
      .map((r) => `${r.text}(${r.produced}/${n})`)
    const done = state.rows.filter((r) => r.end !== null).length
    const parts = [
      run.length > 0 ? `执行中 ${run.join('、')}` : '无在执行指令',
      `已发射 ${state.pc}/${state.programLength}`,
      `已完成 ${done}/${state.programLength}`,
    ]
    return `周期 ${state.cycle}：${parts.join('｜')}`
  },

  step(state, _params, _rng): StepOutcome<VectorState> {
    const s: VectorState = structuredClone(state)
    if (s.parseError || s.limitError || isDoneInternal(s)) return { state: s, events: [] }

    if (s.cycle >= CYCLE_LIMIT) {
      s.limitError = `超过周期上限 ${CYCLE_LIMIT}：模拟仍未完成（指令过多或启动时间/速率过大），已强制停机以防无限循环`
      const ev: SimEvent = { t: s.cycle, kind: 'error', message: `运行时错误：${s.limitError}`, explanation: '周期保护：教学模拟器设置硬性周期上限，超限明确报错而非无限运行。' }
      pushRecent(s, ev)
      return { state: s, events: [ev] }
    }

    const c = s.cycle + 1
    const events: SimEvent[] = []
    const push = (kind: string, actor: string, message: string, explanation?: string, data?: Record<string, unknown>): void => {
      const ev: SimEvent = { t: c, kind, actor, message, explanation, data }
      events.push(ev)
      pushRecent(s, ev)
    }
    const cfg = s.cfg
    const n = cfg.vlr
    const L = cfg.lanes

    // ========== ① 产出/完成（按程序序）==========
    for (const row of s.rows) {
      if (row.start === null || row.produced >= n) continue
      const ins = s.program[row.seq]
      const su = startupOf(cfg, row.unit)
      const r = rateOf(cfg, row.unit)
      if (row.unit === 'add' || row.unit === 'mul') {
        const g = Math.floor(row.produced / L)
        const schedule = row.start + su + g * r
        if (c < schedule) continue
        const gate = arithGate(s, row, g, su, L, n)
        if (c < gate) continue
        const from = row.produced
        const to = Math.min((g + 1) * L, n)
        const destVals = ins.dest !== null ? s.vregs[ins.dest].values : null
        const aVals = ins.srcA !== null ? s.vregs[ins.srcA].values : null
        const bVals = ins.srcB !== null ? s.vregs[ins.srcB].values : null
        for (let k = from; k < to; k++) {
          row.completionAt[k] = c
          if (destVals) {
            const a = aVals ? aVals[k] : 0
            const b = bVals ? bVals[k] : 0
            destVals[k] = ins.op === 'ADDV' ? a + b : ins.op === 'SUBV' ? a - b : a * b
          }
        }
        row.produced = to
        push('produce', ins.text, `${ins.text} 产出元素 ${fmtRange(from, to)}/${n}${from === 0 ? `（启动 ${su} 拍后第 1 组产出）` : ''}`,
          from === 0
            ? `向量流水：启动时间 ${su} 拍之后第 1 组元素产出，此后每 ${r} 拍产出一组 ${L} 个元素——总耗时 ≈ 启动 + 元素流水，而非 启动 × 元素数。`
            : undefined,
          { seq: row.seq, from, to })
        if (row.produced >= n) {
          row.end = c
          push('complete', ins.text, `${ins.text} 完成：${n} 个元素，周期 ${row.start}..${c}（耗时 ${c - row.start + 1} 拍）`,
            '最后 1 组元素产出即完成并释放功能部件，后继同部件指令可复用。', { seq: row.seq })
        }
      } else {
        // 访存完成：发起后 su 拍（completionAt 在访存发起时预写）
        const completedFrom = row.produced
        while (row.produced < n) {
          const ca = row.completionAt[row.produced]
          if (ca === null || ca > c) break
          const k = row.produced
          const addr = ins.base + k * ins.stride
          if (ins.op === 'LV') s.vregs[ins.dest!].values[k] = s.mem[addr]
          else s.mem[addr] = s.vregs[ins.srcA!].values[k]
          row.produced++
        }
        if (row.produced > completedFrom) {
          push('produce', ins.text, `${ins.text} 完成 ${row.produced - completedFrom} 个元素（元素 ${fmtRange(completedFrom, row.produced)}/${n}）`,
            ins.op === 'LV' ? `访存发起后 ${su} 拍数据到达（读内存当前值）。` : `写内存：发起后 ${su} 拍落盘。`, { seq: row.seq })
          if (row.produced >= n) {
            row.end = c
            push('complete', ins.text, `${ins.text} 完成：${n} 个元素，周期 ${row.start}..${c}（耗时 ${c - row.start + 1} 拍）`,
              '最后 1 个元素落盘/到达即完成并释放访存部件。', { seq: row.seq })
          }
        }
      }
    }

    // ========== ② 发射（按程序序；部件忙则阻塞后继）==========
    while (s.pc < s.programLength) {
      const ins = s.program[s.pc]
      if (!unitFree(s, ins.unit, c)) break
      // Values live in one architectural vector file. An older reader or writer
      // must release the destination before a younger instruction may replace it.
      if (ins.dest !== null && s.rows.some(row=>{
        if(row.end!==null)return false
        const older=s.program[row.seq]
        return older.dest===ins.dest || older.srcA===ins.dest || older.srcB===ins.dest
      })) break
      const srcs: (number | null)[] = []
      if (ins.srcA !== null) srcs.push(s.vregs[ins.srcA].producer)
      if (ins.srcB !== null) srcs.push(s.vregs[ins.srcB].producer)
      let ready = true
      let anySrcIncomplete = false
      for (const p of srcs) {
        if (p === null) continue
        const prow = s.rows[p]
        if (cfg.chaining) {
          // 链接：源的第 1 组元素已产出即可当拍交接
          if (prow.produced < Math.min(L, n)) { ready = false; break }
          if (prow.end === null || prow.end >= c) anySrcIncomplete = true
        } else {
          // 非链接：源整条完成（end < c，写回向量寄存器堆后）才可发射
          if (prow.end === null || prow.end >= c) { ready = false; break }
        }
      }
      if (!ready) break
      const row: RowState = {
        seq: ins.index, text: ins.text, op: ins.op, unit: ins.unit,
        start: c, end: null, produced: 0, accessed: 0,
        chainedStart: cfg.chaining && anySrcIncomplete,
        srcSeqs: srcs.filter((x): x is number => x !== null),
        completionAt: new Array<number | null>(n).fill(null),
        scalarEquiv: n * cfg.scalarCpi,
      }
      s.rows.push(row)
      if (ins.dest !== null) s.vregs[ins.dest].producer = ins.index
      s.pc++
      if (row.chainedStart) {
        push('chaining', ins.text, `链接启动：${ins.text} 在源指令产出第 1 组元素后立即开始（执行区间重叠）`,
          '链接（Chaining）：后继功能部件在前驱逐组产出元素的同时逐组接收，两条依赖指令的执行区间重叠——总时间 ≈ 各段启动之和 + 向量长度，而非两条指令完整耗时相加。',
          { seq: row.seq, srcSeqs: row.srcSeqs })
      } else {
        const waitNote = row.srcSeqs.length > 0 ? '（源指令已完成，值已写回向量寄存器堆）' : (srcs.length > 0 ? '（源寄存器无在途生产者，初值立即可用）' : '（无向量源）')
        push('start', ins.text, `启动：${ins.text} → ${UNIT_LABEL[ins.unit]}${waitNote}`,
          '向量指令发射条件：功能部件空闲且（链接开启时）源的第 1 组元素已产出 /（链接关闭时）源整条完成。地址就绪，无需访存寻址延迟。',
          { seq: row.seq })
      }
    }

    // ========== ③ 访存（load 在前、store 在后，各按程序序；体仲裁）==========
    const B = cfg.banks
    const bankUsed = new Array<boolean>(B).fill(false)
    const cycleCounts = new Array<number>(B).fill(0)
    let anyAccess = false
    let anyBlocked = false
    const memRows = s.rows.filter((row) => (row.unit === 'load' || row.unit === 'store') && row.start !== null && row.accessed < n)
    const ordered = [...memRows.filter((row) => row.unit === 'load'), ...memRows.filter((row) => row.unit === 'store')]
    for (const row of ordered) {
      const ins = s.program[row.seq]
      if (row.start === null) continue
      const su = startupOf(cfg, row.unit)
      const r = rateOf(cfg, row.unit)
      let successes = 0
      while (row.accessed < n && successes < L) {
        const k = row.accessed
        const g = Math.floor(k / L)
        if (c < row.start + g * r) break
        // SV 的数据门控：源元素完成才可发起写
        if (ins.op === 'SV' && ins.srcA !== null) {
          const p = s.vregs[ins.srcA].producer
          if (p !== null) {
            const ca = s.rows[p].completionAt[k]
            if (ca === null || ca > c) break
          }
        }
        const addr = ins.base + k * ins.stride
        // Memory ops may overlap on disjoint elements. For an alias, sample
        // after the older operation has finished that particular element.
        if (s.rows.some(older=>{
          if(older.seq>=row.seq || older.end!==null || (older.op!=='LV' && older.op!=='SV'))return false
          const prev=s.program[older.seq]
          if(prev.op!=='SV' && ins.op!=='SV')return false
          const element=(addr-prev.base)/prev.stride
          return Number.isInteger(element) && element>=older.produced && element<n
        })) break
        const b = addr % B
        if (bankUsed[b]) {
          anyBlocked = true
          s.conflictBlocks++
          push('bank-conflict', ins.text, `${ins.text} 元素 ${k + 1}（地址 ${addr}）因体 ${b} 本拍已被占用而停等`,
            '存储体冲突：同一拍同一体只允许一次访存；访存按元素序严格按序发起（低编号元素优先、无超越），冲突元素等下一拍体空闲重试——步长为体数倍数时访问串行化于同一体。',
            { seq: row.seq, bank: b, element: k + 1 })
          break
        }
        bankUsed[b] = true
        cycleCounts[b]++
        row.completionAt[k] = c + su
        row.accessed++
        successes++
        anyAccess = true
        s.totalAccesses++
        s.bankCount[b]++
      }
    }
    if (anyAccess) {
      s.bankLog.push({ t: c, counts: cycleCounts.slice() })
      if (s.bankLog.length > BANK_LOG_CAP) s.bankLog.splice(0, s.bankLog.length - BANK_LOG_CAP)
      const hits = cycleCounts.map((v, b) => (v > 0 ? `体${b}` : null)).filter((x): x is string => x !== null)
      push('mem', 'Memory', `本拍访存 ${cycleCounts.reduce((a, b) => a + b, 0)} 次 → ${hits.join('、')}`,
        '存储体并行：不同体的访存可同拍进行（每体每拍至多 1 次）；步长与体数互素时元素均匀分布于各体、带宽可达每拍 L 次。',
        { perBank: cycleCounts.slice(), accesses: cycleCounts.reduce((a, b) => a + b, 0) })
    }
    if (anyBlocked) s.conflictCycles++

    // ========== 周期结束 ==========
    s.cycle = c
    if (isDoneInternal(s) && !s.doneAnnounced) {
      s.doneAnnounced = true
      push('done', 'Vector', `程序完成：共 ${c} 周期，${s.programLength} 条向量指令各 ${n} 个元素（访存 ${s.totalAccesses} 次）`,
        '所有指令的全部元素均已产出，功能部件全部释放，模拟到达终态。', { cycles: c })
    }
    return { state: s, events }
  },

  metrics(state): MetricGroup[] {
    if (state.parseError || state.limitError) {
      const msg = state.parseError ?? state.limitError ?? '未知错误'
      return [{ title: '输入/运行错误', metrics: [{ key: 'error', label: '错误', value: msg }] }]
    }
    const n = state.cfg.vlr
    const sum = (f: (r: RowState) => boolean): number => state.rows.filter(f).reduce((a, r) => a + r.produced, 0)
    const loaded = sum((r) => r.op === 'LV')
    const computed = sum((r) => r.unit === 'add' || r.unit === 'mul')
    const stored = sum((r) => r.op === 'SV')
    const done = state.rows.filter((r) => r.end !== null).length
    const scalarTotal = state.programLength * n * state.cfg.scalarCpi
    // 链接重叠：chainedStart 行与其源指令执行区间的重叠拍数（从真实 rows 聚合）
    let overlap = 0
    for (const row of state.rows) {
      if (!row.chainedStart || row.start === null) continue
      let srcEnd = 0
      for (const p of row.srcSeqs) srcEnd = Math.max(srcEnd, state.rows[p]?.end ?? 0)
      if (srcEnd >= row.start) overlap += srcEnd - row.start + 1
    }
    const timing: MetricGroup = {
      title: '时序 Timing（真实轨迹）',
      metrics: [
        { key: 'cycles', label: '总周期 Cycles', value: state.cycle, unit: '周期' },
        { key: 'instr', label: '完成指令', value: `${done}/${state.programLength}` },
        { key: 'scalarTotal', label: '标量基线（模型推算）', value: scalarTotal, unit: '周期', help: '每条向量指令的标量等价循环 = VLR × c，逐元素无重叠；模型推算非实测' },
        { key: 'speedup', label: '加速比（标量基线/实测）', value: state.cycle > 0 ? Number((scalarTotal / state.cycle).toFixed(3)) : '—', help: '来自流水启动摊销、链接重叠与（lanes>1 时）通道并行' },
        { key: 'chainingStarts', label: '链接重叠启动', value: state.rows.filter((r) => r.chainedStart).length, help: '在前驱尚未完成时即启动的后继指令数（真实 rows 的 chainedStart 标志）' },
        { key: 'overlap', label: '链接重叠周期', value: overlap, unit: '周期', help: '链接启动的后继与其源指令执行区间的重叠拍数总和' },
      ],
    }
    const busiest = state.bankCount.reduce((best, v, b) => (v > state.bankCount[best] ? b : best), 0)
    const busiestV = state.bankCount[busiest]
    const memory: MetricGroup = {
      title: '访存与存储体 Memory Banks',
      metrics: [
        { key: 'accesses', label: '访存元素总数', value: state.totalAccesses },
        { key: 'bankDist', label: '各体访问次数', value: state.bankCount.map((v, b) => `体${b}:${v}`).join(' ') },
        { key: 'busiest', label: '最忙体', value: `体${busiest}（${busiestV} 次${state.totalAccesses > 0 ? `，${((busiestV / state.totalAccesses) * 100).toFixed(1)}%` : ''}）`, help: '步长为体数倍数时最忙体占比 100%（全部串行化于同一体）' },
        { key: 'conflictCycles', label: '体冲突周期', value: state.conflictCycles, unit: '周期', help: '至少一个访存因体占用而停等的周期数' },
        { key: 'conflictBlocks', label: '体冲突停等次数', value: state.conflictBlocks, help: '被体占用挡下而重试的访存尝试次数' },
      ],
    }
    const elements: MetricGroup = {
      title: '元素数守恒 Elements',
      metrics: [
        { key: 'loaded', label: '加载元素数（LV）', value: loaded },
        { key: 'computed', label: '运算元素数（ADDV/SUBV/MULV）', value: computed },
        { key: 'stored', label: '存储元素数（SV）', value: stored },
      ],
    }
    const conf: MetricGroup = {
      title: '当前配置 Config',
      metrics: [
        { key: 'vlr', label: 'VLR', value: n },
        { key: 'lanes', label: 'SIMD 通道数', value: state.cfg.lanes },
        { key: 'banks', label: '存储体数', value: state.cfg.banks },
        { key: 'chaining', label: '链接', value: state.cfg.chaining ? '开' : '关' },
        { key: 's', label: '启动时间 s（读/写/加/乘）', value: `${state.cfg.loadStart}/${state.cfg.storeStart}/${state.cfg.addStart}/${state.cfg.mulStart}` },
        { key: 'r', label: '每元素速率 r（读/写/加/乘）', value: `${state.cfg.loadRate}/${state.cfg.storeRate}/${state.cfg.addRate}/${state.cfg.mulRate}` },
      ],
    }
    return [timing, memory, elements, conf]
  },
}
