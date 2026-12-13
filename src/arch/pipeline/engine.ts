import { t as tr } from '../../language'
import type { MetricGroup, ParamSpec, ParamValues, SimEvent, Simulator, StepOutcome } from '../../core/types'
import { parseProgram, type Instr } from './isa'

/**
 * 五级流水线（IF/ID/EX/MEM/WB）教学模拟器。
 *
 * 模型约定（与真实处理器的差异全部写入实验 assumptions）：
 * - 每步 = 1 个时钟周期。周期号从 1 开始。
 * - PC 用指令索引（0 基）。无分支延迟槽；分支/跳转在 EX 段解析，预测 not-taken，
 *   taken 时冲刷其后已取入流水线的指令（中部程序为 2 条），pc 改写为目标。
 * - 寄存器堆：WB 段前半周期写、ID 段后半周期读（写前读约定，同一周期先写后读）。
 * - 转发路径（可配置开关）：EX/MEM→EX 与 MEM/WB→EX；lw 的数据 MEM 段末才可用，
 *   只能从 MEM/WB 转发，故"lw 后紧依赖"即使开启转发也停顿 1 周期（load-use）。
 * - 转发关闭时：所有 RAW 依赖在 ID 段互锁，直到生产者 WB 前半周期写回。
 * - halt 为终止伪指令：取到即停止取指，不占用流水段；在途指令排空后 isDone。
 *   因此无冒险 N 条指令总周期 = N + 4（时空图口径）。
 * - 事件使用环形缓冲（仅保留最近 MAX_RECENT_EVENTS 条）+ 总计数，状态不无界增长；
 *   完整事件序列由工作台按步快照保存。时空图行数上限 MAX_ROWS（超出截断并标记）。
 */

import { MEM_WORDS } from './isa'
export { parseProgram, ISA_HELP } from './isa'
export type { Instr, OpName, ParseResult, AsmError } from './isa'

// ---------------- 常量 ----------------

const REG_COUNT = 10
const MAX_RECENT_EVENTS = 200
const MAX_ROWS = 600

// ---------------- 汇编解析（委托 isa.ts） ----------------

// ---------------- 时空图与流水寄存器 ----------------

export type StageMarkKind = 'IF' | 'ID' | 'EX' | 'MEM' | 'WB' | 'stall' | 'flush'

export interface StageMark {
  /** 周期号（1 基） */
  c: number
  k: StageMarkKind
}

/** 时空图一行 = 一条动态取指的指令实例 */
export interface SpaceTimeRow {
  seq: number
  /** 静态指令索引 */
  index: number
  text: string
  marks: StageMark[]
}

/** 流水寄存器（段间闩锁），纯数据可序列化 */
export interface PipeLatch {
  /** 时空图行号（= 取指序号） */
  seq: number
  index: number
  text: string
  kind: Instr['kind']
  op: Instr['op']
  dest: number | null
  src1: number | null
  src2: number | null
  imm: number | null
  target: number | null
  writesReg: boolean
  /** ID 段后半周期读得的寄存器值（可能过期；EX 段由转发旁路修正） */
  rsVal: number
  rtVal: number
  /** 在 ID 段已经历的周期数（0 = 第一个 ID 周期） */
  idCycles: number
  /** EX 段结果：ALU 结果或访存地址 */
  aluResult: number | null
  /** sw 在 EX 段锁存的存数（含转发修正） */
  storeVal: number | null
  /** lw 在 MEM 段载入的数据 */
  memData: number | null
}

// ---------------- 状态 ----------------

export interface PipelineState {
  /** 已完成的周期数（下一步为第 cycle+1 周期） */
  cycle: number
  pc: number
  regs: number[]
  mem: number[]
  program: Instr[]
  programLength: number
  ifId: PipeLatch | null
  idEx: PipeLatch | null
  exMem: PipeLatch | null
  memWb: PipeLatch | null
  forwarding: boolean
  /** 取到显式 halt 后为 true（停止取指；分支重定向会取消） */
  pendingHalt: boolean
  parseError: string | null
  runtimeError: string | null
  /** 终态事件只播报一次 */
  doneAnnounced: boolean
  // 统计
  wbCount: number
  stallCycles: number
  stallLoadUse: number
  stallRaw: number
  flushCount: number
  takenBranches: number
  forwardCount: number
  fetchCount: number
  // 可视化
  fetchSeq: number
  rows: SpaceTimeRow[]
  rowsTruncated: boolean
  /** 事件环形缓冲：仅最近 MAX_RECENT_EVENTS 条 */
  recentEvents: SimEvent[]
  eventCount: number
}

// ---------------- 参数 ----------------

export const DEFAULT_PROGRAM = `addi $2,$0,8
addi $3,$0,5
sw   $3,4($2)
lw   $1,4($2)
add  $4,$1,$3`

export const PARAM_SPECS: ParamSpec[] = [
  {
    key: 'programText',
    type: 'text',
    label: '汇编程序（MIPS 教学子集）',
    multiline: true,
    default: DEFAULT_PROGRAM,
    placeholder: 'add $1,$2,$3\nlw $4,8($1)\nbeq $1,$2,done',
    help: '支持 add/sub/and/or/slt、addi/slti/andi/ori、lw/sw、beq/bne、j、halt；标签 label: 行首，# 注释。寄存器 $0..$9，$0 恒零。',
    group: '程序',
    validate: (v) => {
      const r = parseProgram(v)
      if (r.ok) {
        if (r.program.length === 0) return '程序为空：请至少写一条指令'
        return null
      }
      return r.errors.map((e) => `第${e.line}行：${e.message}`).join('；')
    },
  },
  {
    key: 'forwarding',
    type: 'boolean',
    label: '启用转发（Forwarding：EX/MEM→EX、MEM/WB→EX）',
    default: true,
    help: '关闭后所有 RAW 依赖都在 ID 段互锁至写回，周期数明显增加；lw 紧依赖两种模式都至少停顿（load-use）。',
    group: '冒险处理',
  },
]

// ---------------- 冒险检测 ----------------

interface BlockInfo {
  kind: 'loaduse' | 'raw'
  reg: number
  producer: string
}

/**
 * ID 段冒险检测（X 为 IF/ID 中的指令）：
 * - 转发开：仅"lw 在 EX 段且目的寄存器被本指令使用"阻塞（load-use，停 1 周期后 MEM/WB→EX 转发）。
 * - 转发关：生产者位于 EX 或 MEM 段即阻塞（互锁至其 WB 前半周期写回）；
 *   位于 WB 段的生产者不阻塞（前半写/后半读约定）。
 * - $0 恒零：既不作为目的寄存器制造冒险，也无需等待。
 */
function idBlocked(x: PipeLatch, idEx: PipeLatch | null, exMem: PipeLatch | null, forwarding: boolean): BlockInfo | null {
  const srcs: number[] = []
  if (x.src1 !== null && x.src1 !== 0) srcs.push(x.src1)
  if (x.src2 !== null && x.src2 !== 0) srcs.push(x.src2)
  for (const reg of srcs) {
    if (idEx && idEx.writesReg && idEx.dest === reg) {
      if (forwarding) {
        if (idEx.op === 'lw') return { kind: 'loaduse', reg, producer: idEx.text }
      } else {
        return { kind: idEx.op === 'lw' ? 'loaduse' : 'raw', reg, producer: idEx.text }
      }
    }
    if (!forwarding && exMem && exMem.writesReg && exMem.dest === reg) {
      return { kind: exMem.op === 'lw' ? 'loaduse' : 'raw', reg, producer: exMem.text }
    }
  }
  return null
}

function stallExplanation(blk: BlockInfo, forwarding: boolean): string {
  if (blk.kind === 'loaduse') {
    return forwarding
      ? `load-use 冒险：$${blk.reg} 正由 lw（${blk.producer}）从内存载入。即使转发开启，数据在 MEM 段末才可用，MEM/WB→EX 转发仍需 1 周期等待内存数据。`
      : `load-use 冒险且转发关闭：$${blk.reg} 由 lw（${blk.producer}）载入，须等其在 WB 段前半周期写入寄存器堆后，ID 段后半周期才能读到（共停顿 2 周期）。`
  }
  return `RAW 数据冒险：$${blk.reg} 由 ${blk.producer} 产生且转发关闭，ID 段互锁，直到其在 WB 段前半周期写回（写前读约定：WB 前半周期写、ID 后半周期读）。`
}

// ---------------- 引擎 ----------------

function makeErrorState(msg: string): PipelineState {
  return {
    cycle: 0, pc: 0, regs: new Array(REG_COUNT).fill(0), mem: new Array(MEM_WORDS).fill(0),
    program: [], programLength: 0,
    ifId: null, idEx: null, exMem: null, memWb: null,
    forwarding: true, pendingHalt: false,
    parseError: msg, runtimeError: null, doneAnnounced: false,
    wbCount: 0, stallCycles: 0, stallLoadUse: 0, stallRaw: 0, flushCount: 0,
    takenBranches: 0, forwardCount: 0, fetchCount: 0,
    fetchSeq: 0, rows: [], rowsTruncated: false, recentEvents: [], eventCount: 0,
  }
}

function isDoneInternal(s: PipelineState): boolean {
  if (s.parseError || s.runtimeError) return true
  const drained = !s.ifId && !s.idEx && !s.exMem && !s.memWb
  return drained && (s.pc >= s.programLength || s.pendingHalt)
}

/**
 * 手写克隆（状态保持 structuredClone 兼容，可整体序列化）。
 * - program 只读，跨快照共享引用；
 * - 寄存器/内存/流水寄存器逐份复制；
 * - rows/recentEvents 浅复制数组，行对象采用"写时复制"（mark 时替换行对象），
 *   使每步成本 O(状态宽度) 而非 O(全部历史标记)，避免状态增长后逐步克隆变慢。
 */
function cloneState(s: PipelineState): PipelineState {
  return {
    ...s,
    regs: s.regs.slice(),
    mem: s.mem.slice(),
    ifId: s.ifId ? { ...s.ifId } : null,
    idEx: s.idEx ? { ...s.idEx } : null,
    exMem: s.exMem ? { ...s.exMem } : null,
    memWb: s.memWb ? { ...s.memWb } : null,
    rows: s.rows.slice(),
    recentEvents: s.recentEvents.slice(),
  }
}

interface FwdResult {
  val: number
  via: 'reg' | 'exmem' | 'memwb'
  from?: string
  isLw?: boolean
}

export const pipelineSimulator: Simulator<PipelineState, ParamValues> = {
  initState(params) {
    const parsed = parseProgram(String(params.programText ?? ''), params.singleCycleMul === true)
    if (!parsed.ok) {
      return makeErrorState(parsed.errors.map((e) => `第${e.line}行：${e.message}`).join('；'))
    }
    return {
      cycle: 0,
      pc: 0,
      regs: new Array(REG_COUNT).fill(0),
      mem: new Array(MEM_WORDS).fill(0),
      program: parsed.program,
      programLength: parsed.program.length,
      ifId: null, idEx: null, exMem: null, memWb: null,
      forwarding: Boolean(params.forwarding),
      pendingHalt: false,
      parseError: null,
      runtimeError: null,
      doneAnnounced: false,
      wbCount: 0, stallCycles: 0, stallLoadUse: 0, stallRaw: 0, flushCount: 0,
      takenBranches: 0, forwardCount: 0, fetchCount: 0,
      fetchSeq: 0, rows: [], rowsTruncated: false,
      recentEvents: [], eventCount: 0,
    }
  },

  isDone(state) {
    return isDoneInternal(state)
  },

  step(state, params): StepOutcome<PipelineState> {
    const s: PipelineState = cloneState(state)
    s.forwarding = Boolean(params.forwarding)
    if (s.parseError || s.runtimeError || isDoneInternal(s)) return { state: s, events: [] }

    const events: SimEvent[] = []
    const c = s.cycle + 1
    const push = (kind: string, message: string, explanation?: string): void => {
      const ev: SimEvent = { t: c, kind, message, explanation }
      events.push(ev)
      s.recentEvents.push(ev)
      if (s.recentEvents.length > MAX_RECENT_EVENTS) {
        s.recentEvents.splice(0, s.recentEvents.length - MAX_RECENT_EVENTS)
      }
      s.eventCount++
    }
    // 写时复制：给某行追加标记时替换行对象，旧快照的行保持不变
    const mark = (seq: number, k: StageMarkKind): void => {
      const row = s.rows[seq]
      if (row) s.rows[seq] = { ...row, marks: [...row.marks, { c, k }] }
    }

    // 本周期各段将处理的指令快照（时钟沿前锁存值）
    const oIfId = s.ifId
    const oIdEx = s.idEx
    const oExMem = s.exMem
    const oMemWb = s.memWb

    // ---- WB：前半周期写寄存器堆 ----
    if (oMemWb) {
      mark(oMemWb.seq, 'WB')
      if (oMemWb.writesReg && oMemWb.dest !== null && oMemWb.dest !== 0) {
        const val = (oMemWb.op === 'lw' ? oMemWb.memData : oMemWb.aluResult) ?? 0
        s.regs[oMemWb.dest] = val | 0
        push('writeback', `WB 写回：${oMemWb.text} ⇒ $${oMemWb.dest}=${s.regs[oMemWb.dest]}`,
          oMemWb.op === 'lw' ? 'lw 在 MEM 段载入的数据于 WB 段前半周期写入寄存器堆。' : 'ALU 结果于 WB 段前半周期写入寄存器堆。')
      } else if (oMemWb.op === 'sw') {
        push('writeback', `WB 完成：${oMemWb.text}（已在 MEM 段写内存 mem[${oMemWb.aluResult}]）`)
      } else {
        push('writeback', `WB 完成：${oMemWb.text}（不写寄存器）`)
      }
      s.wbCount++
    }
    s.memWb = null

    // ---- MEM：访存 ----
    let newMemWb: PipeLatch | null = null
    if (oExMem) {
      mark(oExMem.seq, 'MEM')
      const latch: PipeLatch = { ...oExMem }
      if (oExMem.op === 'lw' || oExMem.op === 'sw') {
        const addr = oExMem.aluResult ?? Number.NaN
        if (!Number.isInteger(addr) || addr < 0 || addr >= MEM_WORDS) {
          s.runtimeError = `${oExMem.text} 的访存地址 ${addr} 越界（有效范围 0..${MEM_WORDS - 1}）`
          push('error', `运行时错误：${s.runtimeError}`, '本模型不实现异常处理，模拟立即停机（真实硬件将触发地址错误异常）。')
          s.ifId = null; s.idEx = null; s.exMem = null; s.memWb = null
          s.cycle = c
          return { state: s, events }
        }
        if (oExMem.op === 'lw') {
          latch.memData = s.mem[addr]
        } else {
          s.mem[addr] = oExMem.storeVal ?? 0
          push('mem-write', `MEM 写内存：mem[${addr}] = ${s.mem[addr]}`)
        }
      }
      newMemWb = latch
    }
    s.memWb = newMemWb
    s.exMem = null

    // ---- EX：ALU / 分支解析（转发旁路在此生效） ----
    let redirectTarget: number | null = null
    let newExMem: PipeLatch | null = null
    if (oIdEx) {
      mark(oIdEx.seq, 'EX')
      const latch: PipeLatch = { ...oIdEx }
      const lookup = (reg: number, which: 1 | 2): FwdResult => {
        if (reg === 0) return { val: 0, via: 'reg' }
        if (s.forwarding) {
          if (oExMem && oExMem.writesReg && oExMem.dest === reg && oExMem.op !== 'lw') {
            return { val: oExMem.aluResult ?? 0, via: 'exmem', from: oExMem.text }
          }
          if (oMemWb && oMemWb.writesReg && oMemWb.dest === reg) {
            return { val: (oMemWb.op === 'lw' ? oMemWb.memData : oMemWb.aluResult) ?? 0, via: 'memwb', from: oMemWb.text, isLw: oMemWb.op === 'lw' }
          }
        }
        return { val: which === 1 ? oIdEx.rsVal : oIdEx.rtVal, via: 'reg' }
      }
      const applyFwd = (r: FwdResult, reg: number): number => {
        if (r.via === 'exmem') {
          s.forwardCount++
          push('forward', tr(`转发：$${reg} ← EX/MEM（来自 ${r.from} 的 ALU 结果）`, `Forward $${reg} ← EX/MEM from ${r.from}`),
            'EX/MEM→EX 转发：上一周期 EX 段的结果直接供给本周期 EX 段，免除停顿。')
        } else if (r.via === 'memwb') {
          s.forwardCount++
          push('forward', tr(`转发：$${reg} ← MEM/WB（来自 ${r.from}${r.isLw ? ' 的内存数据' : ''}）`, `Forward $${reg} ← MEM/WB from ${r.from}`),
            r.isLw
              ? `$${reg} 由 lw 在 MEM/WB 转发提供（数据在 MEM 段末才可用，故 load-use 仍需 1 周期等待内存数据）。`
              : 'MEM/WB→EX 转发：即将写回的结果直接供给 EX 段，免除停顿。')
        }
        return r.val
      }
      const a = oIdEx.src1 !== null ? applyFwd(lookup(oIdEx.src1, 1), oIdEx.src1) : 0
      const b = oIdEx.src2 !== null ? applyFwd(lookup(oIdEx.src2, 2), oIdEx.src2) : 0
      let taken = false
      switch (oIdEx.op) {
        case 'add': latch.aluResult = (a + b) | 0; break
        case 'mul': latch.aluResult = Math.imul(a, b); break
        case 'sub': latch.aluResult = (a - b) | 0; break
        case 'and': latch.aluResult = a & b; break
        case 'or': latch.aluResult = a | b; break
        case 'slt': latch.aluResult = a < b ? 1 : 0; break
        case 'addi': latch.aluResult = (a + (oIdEx.imm ?? 0)) | 0; break
        case 'slti': latch.aluResult = a < (oIdEx.imm ?? 0) ? 1 : 0; break
        case 'andi': latch.aluResult = a & (oIdEx.imm ?? 0); break
        case 'ori': latch.aluResult = a | (oIdEx.imm ?? 0); break
        case 'lw':
        case 'sw':
          latch.aluResult = (a + (oIdEx.imm ?? 0)) | 0
          if (oIdEx.op === 'sw') latch.storeVal = b
          break
        case 'beq':
          taken = a === b
          if (taken) push('branch', `${oIdEx.text} 在 EX 解析：taken ⇒ pc ← ${oIdEx.target}，冲刷其后已取指令`,
            '分支在 EX 段解析，此前按 not-taken 预测继续取指；taken 时错误路径指令被清除。')
          break
        case 'bne':
          taken = a !== b
          if (taken) push('branch', `${oIdEx.text} 在 EX 解析：taken ⇒ pc ← ${oIdEx.target}，冲刷其后已取指令`,
            '分支在 EX 段解析，此前按 not-taken 预测继续取指；taken 时错误路径指令被清除。')
          break
        case 'j':
          taken = true
          push('branch', `j 无条件跳转 ⇒ pc ← ${oIdEx.target}，冲刷其后已取指令`,
            'j 在 EX 段生效，此前按 not-taken 预测继续取指；错误路径指令被清除。')
          break
        case 'halt':
          break
      }
      if (taken && oIdEx.target !== null) {
        redirectTarget = oIdEx.target
        s.takenBranches++
      }
      newExMem = latch
    }
    s.exMem = newExMem
    s.idEx = null

    // ---- ID：译码 / 冒险检测 / 读寄存器（后半周期读） ----
    let stall = false
    let idStays = false
    if (redirectTarget === null && oIfId) {
      const blk = idBlocked(oIfId, oIdEx, oExMem, s.forwarding)
      const first = oIfId.idCycles === 0
      mark(oIfId.seq, first ? 'ID' : 'stall')
      if (blk) {
        if (first) {
          push('stall', tr(`ID 停顿：${oIfId.text} 等待 $${blk.reg}`, `ID stall · ${oIfId.text} waits for $${blk.reg}`), stallExplanation(blk, s.forwarding))
          if (blk.kind === 'loaduse') s.stallLoadUse++
          else s.stallRaw++
        } else {
          s.stallCycles++
        }
        oIfId.idCycles++
        stall = true
        idStays = true
      } else {
        if (!first) {
          s.stallCycles++
          push('stall', tr(`${oIfId.text} 结束停顿并发射（已在 ID 等待 ${oIfId.idCycles} 周期）`, `${oIfId.text} issued after ${oIfId.idCycles} cycles in ID`),
            '冒险解除：所需的值已可读（写前读约定）或可转发，指令进入 EX 段。')
        }
        oIfId.rsVal = oIfId.src1 !== null ? s.regs[oIfId.src1] : 0
        oIfId.rtVal = oIfId.src2 !== null ? s.regs[oIfId.src2] : 0
        oIfId.idCycles++
        s.idEx = oIfId
      }
    }

    // ---- IF：取指（not-taken 预测：即使本周期分支 taken 也已按顺序取指） ----
    let fetched: PipeLatch | null = null
    if (!stall && !s.pendingHalt && s.pc < s.programLength) {
      const ins = s.program[s.pc]
      if (ins.kind === 'halt') {
        s.pendingHalt = true
        s.pc++
        push('halt', '取到 halt：停止取指，流水线排空中',
          'halt 为终止伪指令，不占用流水段；在途指令继续完成，全部写回后结束。')
      } else {
        const seq = s.fetchSeq++
        if (s.rows.length < MAX_ROWS) {
          s.rows.push({ seq, index: ins.index, text: ins.text, marks: [{ c, k: 'IF' }] })
        } else {
          s.rowsTruncated = true
        }
        fetched = {
          seq, index: ins.index, text: ins.text, kind: ins.kind, op: ins.op,
          dest: ins.dest, src1: ins.src1, src2: ins.src2, imm: ins.imm, target: ins.target,
          writesReg: ins.writesReg, rsVal: 0, rtVal: 0, idCycles: 0,
          aluResult: null, storeVal: null, memData: null,
        }
        s.pc++
        s.fetchCount++
        push('fetch', `IF 取指：${ins.text}（pc=${ins.index}）`)
      }
    }

    // ---- 分支 taken：冲刷错误路径指令（被冲刷指令绝不写回） ----
    if (redirectTarget !== null) {
      const victims: (PipeLatch | null)[] = [fetched, oIfId]
      for (const v of victims) {
        if (v) {
          mark(v.seq, 'flush')
          s.flushCount++
          push('flush', tr(`冲刷：${v.text}（分支 ${oIdEx?.text ?? ''} taken，错误路径指令）`, `Flush ${v.text} after taken branch ${oIdEx?.text}`),
            '被冲刷指令不得写回：其在流水线中被直接清除，架构状态（寄存器/内存）与顺序执行语义保持一致。')
        }
      }
      fetched = null
      s.idEx = null
      s.pc = redirectTarget
      s.pendingHalt = false
    }

    s.ifId = redirectTarget !== null ? null : idStays ? oIfId : fetched

    // ---- 周期结束 / 终态判定 ----
    if (isDoneInternal(s) && !s.doneAnnounced) {
      s.doneAnnounced = true
      push('halt', `流水线排空：程序结束（共 ${c} 周期，WB ${s.wbCount} 条指令）`,
        '所有在途指令已完成写回，模拟到达终态。')
    }
    s.cycle = c
    return { state: s, events }
  },

  describeStep(state) {
    if (state.parseError) return `程序解析失败：${state.parseError}`
    if (state.runtimeError) return `运行时错误：${state.runtimeError}`
    const parts: string[] = []
    if (state.ifId) parts.push(`ID ${state.ifId.text}`)
    if (state.idEx) parts.push(`EX ${state.idEx.text}`)
    if (state.exMem) parts.push(`MEM ${state.exMem.text}`)
    if (state.memWb) parts.push(`WB ${state.memWb.text}`)
    if (state.pendingHalt || state.pc >= state.programLength) parts.push('（停止取指）')
    return `周期 ${state.cycle}：${parts.length > 0 ? parts.join('｜') : '流水线空'}`
  },

  metrics(state): MetricGroup[] {
    if (state.parseError) {
      return [{ title: '解析错误', metrics: [{ key: 'parseError', label: '错误', value: state.parseError }] }]
    }
    const stat: MetricGroup = {
      title: '流水线统计（Pipeline Statistics）',
      metrics: [
        { key: 'cycle', label: '周期数 Cycles', value: state.cycle, unit: '周期' },
        { key: 'wb', label: '已 WB 指令', value: state.wbCount, help: '完成写回（退休）的指令数，不含被冲刷指令' },
        { key: 'cpi', label: 'CPI（周期/指令）', value: state.wbCount > 0 ? Number((state.cycle / state.wbCount).toFixed(3)) : '—', help: 'CPI = 总周期 / 已 WB 指令数' },
        { key: 'stall', label: '停顿周期 Stall', value: state.stallCycles, help: `数据冒险停顿：load-use ${state.stallLoadUse} 次 + RAW 互锁 ${state.stallRaw} 次` },
        { key: 'flush', label: '冲刷指令 Flush', value: state.flushCount, help: '分支 taken 时被清除的错误路径指令，每条浪费 1 个流水槽' },
        { key: 'taken', label: 'taken 分支', value: state.takenBranches, help: '分支在 EX 段解析；预测 not-taken，taken 代价 = 冲刷条数' },
        { key: 'forward', label: '转发次数 Forward', value: state.forwardCount, help: 'EX/MEM→EX 与 MEM/WB→EX 旁路使用次数' },
        { key: 'mode', label: '转发开关', value: state.forwarding ? '开 Forwarding' : '关（ID 互锁）' },
      ],
    }
    const stage = (l: PipeLatch | null): string => (l ? l.text : '（空）')
    const stages: MetricGroup = {
      title: '当前流水段（各段指令与 PC）',
      metrics: [
        { key: 'pc', label: 'PC（指令索引）', value: state.pc },
        { key: 'if', label: 'IF 下一条', value: !state.pendingHalt && state.pc < state.programLength ? `program[${state.pc}] ${state.program[state.pc]?.text ?? ''}` : '（停止取指）' },
        { key: 'id', label: 'ID 段（IF/ID 锁存）', value: stage(state.ifId) },
        { key: 'ex', label: 'EX 段（ID/EX 锁存）', value: stage(state.idEx) },
        { key: 'mem', label: 'MEM 段（EX/MEM 锁存）', value: stage(state.exMem) },
        { key: 'wb', label: 'WB 段（MEM/WB 锁存）', value: stage(state.memWb) },
      ],
    }
    return [stat, stages]
  },
}
