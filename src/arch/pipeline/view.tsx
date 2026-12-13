import type { StateViewProps } from '../../core/types'
import { type PipeLatch, type PipelineState, type StageMarkKind } from './engine'


import './view.css'

// 时空图语义配色：全部映射到 view.css 语义变量，保证 0 硬编码色值且自适应深/浅色模式
const STAGE_COLOR: Record<StageMarkKind, string> = {
  IF: 'var(--pipe-stage-if)',
  ID: 'var(--pipe-stage-id)',
  EX: 'var(--pipe-stage-ex)',
  MEM: 'var(--pipe-stage-mem)',
  WB: 'var(--pipe-stage-wb)',
  stall: 'var(--pipe-stage-stall)',
  flush: 'var(--pipe-stage-flush)',
}
const STAGE_TEXT_COLOR: Record<StageMarkKind, string> = {
  IF: 'var(--pipe-stage-if-ink)',
  ID: 'var(--pipe-stage-id-ink)',
  EX: 'var(--pipe-stage-ex-ink)',
  MEM: 'var(--pipe-stage-mem-ink)',
  WB: 'var(--pipe-stage-wb-ink)',
  stall: 'var(--pipe-stage-stall-ink)',
  flush: 'var(--pipe-stage-flush-ink)',
}
const STAGE_LABEL: Record<StageMarkKind, string> = {
  IF: 'IF', ID: 'ID', EX: 'EX', MEM: 'MEM', WB: 'WB', stall: 'stall', flush: 'flush',
}

const MAX_DISPLAY_ROWS = 40

export function PipelineView({ state, events }: StateViewProps<PipelineState, never>): React.JSX.Element {
  const s = state as PipelineState

  const cpi = s.wbCount > 0 ? s.cycle / s.wbCount : null
  const rows = s.rows.slice(-MAX_DISPLAY_ROWS)
  const hiddenRows = s.rows.length - rows.length
  const totalCycles = Math.max(s.cycle, 1)
  const rowH = 22
  const labelW = 168
  const cellW = Math.max(16, Math.min(36, Math.floor(980 / totalCycles)))
  const width = labelW + totalCycles * cellW + 12
  const height = rows.length * rowH + 24
  const tickStep = Math.max(1, Math.ceil(totalCycles / 24))

  return (
    <div className="pipe-root">



      {s.parseError ? (
        <div className="notice">输入有误：{s.parseError}</div>
      ) : s.runtimeError ? (
        <div className="notice">运行时错误：{s.runtimeError}</div>
      ) : (
        <>



          {/* 当前周期各段指令 */}
          <div className="pipe-stage-strip">
            <StageCard title="IF 取指（Fetch）" body={nextFetchText(s)} muted />
            <StageCard title="ID 译码（IF/ID）" body={latchBody(s.ifId, 'id')} latch={s.ifId} />
            <StageCard title="EX 执行（ID/EX）" body={latchBody(s.idEx, 'ex')} latch={s.idEx} />
            <StageCard title="MEM 访存（EX/MEM）" body={latchBody(s.exMem, 'mem')} latch={s.exMem} />
            <StageCard title="WB 写回（MEM/WB）" body={latchBody(s.memWb, 'wb')} latch={s.memWb} />
          </div>

          {/* 时空图 */}
          <div className="gantt" style={{ padding: 8 }}>
            <div className="small muted" style={{ marginBottom: 4 }}>
              时空图（Space-Time Diagram）：行 = 动态取指的指令实例，列 = 时钟周期。stall = 冒险停顿，flush = 分支 taken 被冲刷（删除线）。
            </div>
            <div style={{ overflowX: 'auto' }}>
              <svg width={width} height={height} role="img" aria-label="五级流水线时空图">
                {/* 周期刻度 */}
                {Array.from({ length: Math.floor(totalCycles / tickStep) + 1 }, (_, i) => {
                  const t = (i + 1) * tickStep
                  if (t > totalCycles) return null
                  return (
                    <text key={`t${t}`} x={labelW + (t - 1) * cellW + cellW / 2} y={14} fontSize={10} fill="var(--pipe-ink-dim)" textAnchor="middle">
                      {t}
                    </text>
                  )
                })}
                {rows.map((row, i) => {
                  const y = 20 + i * rowH
                  return (
                    <g key={row.seq}>
                      <text x={4} y={y + rowH / 2 + 3} fontSize={10} fill="var(--pipe-ink)">
                        {row.text.length > 24 ? `${row.text.slice(0, 23)}…` : row.text}
                      </text>
                      <rect x={labelW} y={y} width={totalCycles * cellW} height={rowH - 3} fill="var(--pipe-surface)" stroke="var(--pipe-line-soft)" />
                      {row.marks.map((m, j) => {
                        const isFlush = m.k === 'flush'
                        return (
                          <g key={j}>
                            <rect
                              x={labelW + (m.c - 1) * cellW + 1}
                              y={y + 1}
                              width={cellW - 2}
                              height={rowH - 5}
                              fill={STAGE_COLOR[m.k]}
                              rx={3}
                              opacity={isFlush ? 0.85 : 1}
                            />
                            {cellW >= 30 && (
                              <text
                                x={labelW + (m.c - 1) * cellW + cellW / 2}
                                y={y + rowH / 2 + 1}
                                fontSize={9}
                                fontWeight={600}
                                fill={STAGE_TEXT_COLOR[m.k]}
                                textAnchor="middle"
                                textDecoration={isFlush ? 'line-through' : undefined}
                              >
                                {STAGE_LABEL[m.k]}
                              </text>
                            )}
                          </g>
                        )
                      })}
                    </g>
                  )
                })}
              </svg>
            </div>
            <div className="legend">
              {(Object.keys(STAGE_COLOR) as StageMarkKind[]).map((k) => (
                <span key={k} className="key">
                  <span className="swatch" style={{ background: STAGE_COLOR[k] }} />
                  {k === 'stall' ? 'stall 停顿' : k === 'flush' ? 'flush 冲刷' : k}
                </span>
              ))}
            </div>
            {hiddenRows > 0 && (
              <div className="small muted">仅显示最近 {MAX_DISPLAY_ROWS} 条取指（共 {s.rows.length} 条{s.rowsTruncated ? '，超出上限已截断' : ''}）。</div>
            )}
          </div>

          {/* 寄存器堆 / 内存 / 统计 */}
          <div style={{ display: 'flex', gap: 18, flexWrap: 'wrap', alignItems: 'flex-start' }}>
            <div>
              <div className="small muted" style={{ marginBottom: 3 }}>寄存器堆（$0 恒零）</div>
              <table className="data" style={{ width: 'auto' }}>
                <tbody>
                  {s.regs.map((v, i) => (
                    <tr key={i} style={{ opacity: i === 0 ? 0.6 : 1 }}>
                      <td className="mono">{`$${i}`}</td>
                      <td className="mono" style={{ fontWeight: i === 0 ? 400 : 700 }}>{v}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div>
              <div className="small muted" style={{ marginBottom: 3 }}>数据内存（按字寻址 0..255，显示前 16 字与非零项）</div>
              <table className="data" style={{ width: 'auto' }}>
                <tbody>
                  {memRows(s).map(([addr, val]) => (
                    <tr key={addr}>
                      <td className="mono small muted">mem[{addr}]</td>
                      <td className="mono" style={{ fontWeight: val !== 0 ? 700 : 400 }}>{val}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div>
              <div className="small muted" style={{ marginBottom: 3 }}>流水线统计（Pipeline Statistics）</div>
              <table className="data" style={{ width: 'auto' }}>
                <tbody>
                  <tr><td>周期数 Cycles</td><td className="mono">{s.cycle}</td></tr>
                  <tr><td>已 WB 指令</td><td className="mono">{s.wbCount}</td></tr>
                  <tr><td>CPI</td><td className="mono">{cpi === null ? '—' : cpi.toFixed(3)}</td></tr>
                  <tr><td>停顿周期 Stall</td><td className="mono">{s.stallCycles}（load-use {s.stallLoadUse} + RAW {s.stallRaw}）</td></tr>
                  <tr><td>冲刷指令 Flush</td><td className="mono">{s.flushCount}</td></tr>
                  <tr><td>taken 分支</td><td className="mono">{s.takenBranches}</td></tr>
                  <tr><td>转发次数 Forward</td><td className="mono">{s.forwardCount}</td></tr>
                  <tr><td>转发开关</td><td>{s.forwarding ? '开 Forwarding' : '关（ID 互锁）'}</td></tr>
                  <tr><td>PC（指令索引）</td><td className="mono">{s.pc}</td></tr>
                </tbody>
              </table>
            </div>

            <div style={{ minWidth: 280, flex: 1 }}>
              <div className="small muted" style={{ marginBottom: 3 }}>本步事件 / 最近事件（环形缓冲，最近 {Math.min(s.eventCount, 200)} / 共 {s.eventCount} 条）</div>
              <div style={{ maxHeight: 260, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 4 }}>
                {[...events].reverse().map((e, i) => (
                  <div key={`cur${i}`} className="small pipe-event-current">
                    <span className="badge" style={{ fontSize: 10 }}>{e.kind}</span> {e.message}
                    {e.explanation && <div className="muted" style={{ fontSize: 11 }}>{e.explanation}</div>}
                  </div>
                ))}
                {s.recentEvents.slice().reverse().map((e, i) => (
                  <div key={`his${i}`} className="small muted pipe-event-history">
                    <span className="badge" style={{ fontSize: 10 }}>{e.kind}</span> 周期 {e.t}：{e.message}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  )
}

function nextFetchText(s: PipelineState): string {
  if (s.pendingHalt) return '已取到 halt，停止取指'
  if (s.pc >= s.programLength) return '程序末尾（自动停止取指）'
  return `${s.program[s.pc]?.text ?? ''}（pc=${s.pc}）`
}

function latchBody(l: PipeLatch | null, stage: 'id' | 'ex' | 'mem' | 'wb'): string {
  if (!l) return '（空 bubble）'
  switch (stage) {
    case 'id':
      return `rs=$${l.src1 ?? '—'} rt=$${l.src2 ?? '—'}${l.imm !== null ? ` imm=${l.imm}` : ''}`
    case 'ex':
      return `ALU=${l.aluResult ?? '—'}${l.storeVal !== null ? ` 存数=$${l.src2 ?? ''}(${l.storeVal})` : ''}`
    case 'mem':
      return l.op === 'lw' ? `地址=${l.aluResult ?? '—'} 载入=${l.memData ?? '…'}` : l.op === 'sw' ? `地址=${l.aluResult ?? '—'} 写=${l.storeVal ?? '—'}` : `ALU=${l.aluResult ?? '—'}`
    case 'wb':
      return l.dest !== null && l.writesReg ? `写 $${l.dest}=${(l.op === 'lw' ? l.memData : l.aluResult) ?? '—'}` : '无写回'
  }
}

function StageCard({ title, body, latch, muted }: { title: string; body: string; latch?: PipeLatch | null; muted?: boolean }): React.JSX.Element {
  return (
    <div className={`pipe-stage-card${latch || muted ? '' : ' is-empty'}`}>
      <div className="small muted">{title}</div>
      <div style={{ fontWeight: 700, fontSize: 12 }}>{latch ? latch.text : muted ? body : '（空）'}</div>
      {latch && <div className="small mono muted">{body}</div>}
      {!latch && muted && <div className="small mono muted">&nbsp;</div>}
    </div>
  )
}

function memRows(s: PipelineState): [number, number][] {
  const out: [number, number][] = []
  for (let i = 0; i < 16; i++) out.push([i, s.mem[i]])
  for (let i = 16; i < s.mem.length && out.length < 40; i++) {
    if (s.mem[i] !== 0) out.push([i, s.mem[i]])
  }
  return out
}
