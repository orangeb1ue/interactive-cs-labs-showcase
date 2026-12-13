import { useEffect, useRef } from 'react'
import type { Anchor } from './task'
import { anchorLabel, sameAnchor } from './task'
import type { Cell, Row, Run } from './trace'

export type Cursor = { cycle: number; row: Row; cell?: Cell }

export function TraceGrid({ run, cycle, latestCycle = cycle, anchor, focus, focusedRow, onCycle, onCell }: {
  run: Run
  cycle: number
  latestCycle?: number
  anchor: Anchor
  focus: boolean
  focusedRow: string | null
  onCycle: (cycle: number) => void
  onCell: (cursor: Cursor) => void
}) {
  const scroller = useRef<HTMLDivElement>(null)
  const active = useRef<HTMLTableCellElement>(null)
  const targetRow = useRef<HTMLTableRowElement>(null)
  const fixedSlots = run.machine === 'vliw'
  const rows = focus ? run.rows.filter(row => row.anchor?.element === anchor.element ||
    Object.values(row.cells).some(cell => cell.anchors?.some(a => a.element === anchor.element))) : run.rows
  const cycles = Array.from({ length: run.cycles }, (_, i) => i + 1)
  useEffect(() => {
    const scroll = scroller.current
    const column = active.current
    if (!scroll) return
    const viewport = scroll.getBoundingClientRect()
    const bounds = column?.getBoundingClientRect()
    const sourceWidth = scroll.querySelector('th')?.getBoundingClientRect().width ?? 0
    if (bounds && (bounds.right > viewport.right || bounds.left < viewport.left + sourceWidth)) {
      scroll.scrollLeft += bounds.left - viewport.left - sourceWidth - 60
    }
    const target = targetRow.current?.getBoundingClientRect()
    const header = scroll.querySelector('thead')?.getBoundingClientRect().height ?? 0
    if (target && (target.bottom > viewport.bottom - 16 || target.top < viewport.top + header)) {
      scroll.scrollTop += target.top - viewport.top - header - 24
    }
  }, [cycle, run, focusedRow])

  return (
    <div className="ilp-trace-scroll" ref={scroller} tabIndex={0} aria-label="可滚动的执行轨迹">
      <table className="ilp-grid" aria-label="执行轨迹">
        <thead><tr>
          <th scope="col">{fixedSlots ? '固定槽位' : run.machine === 'vector' ? '向量指令' : '指令实例'} <small>／ 周期 →</small></th>
          {cycles.map(c => <th key={c} scope="col" ref={c === cycle ? active : null} className={c === cycle ? 'is-cycle' : ''}>
            <button type="button" aria-label={`查看第 ${c} 拍`} aria-current={c === cycle ? 'step' : undefined} onClick={() => onCycle(c)}>{c}</button>
          </th>)}
        </tr></thead>
        <tbody>
          {rows.map(row => {
            const selected = row.anchor && sameAnchor(row.anchor, anchor)
            const highlighted = row.id === focusedRow
            const occupied = Object.keys(row.cells)
            const first = Number(occupied[0])
            const last = Number(occupied.at(-1))
            return <tr key={row.id} ref={highlighted ? targetRow : null} className={selected || highlighted ? 'is-row' : ''}>
              <th scope="row">
                <button type="button" className="ilp-row-label" onClick={() => onCell({ row, cycle })} title={row.text}>
                  {row.anchor && <small>A{row.anchor.element + 1}</small>}
                  <code>{row.text}</code>
                </button>
              </th>
              {cycles.map(c => {
                const interactive = c <= latestCycle
                const cell = interactive ? row.cells[c] : undefined
                const relevant = selected || cell?.anchors?.some(a => sameAnchor(a, anchor))
                const detail = cell?.detail ?? row.empty?.[c] ?? (fixedSlots ? '最后一束已发出，功能部件继续排空' :
                  c < first ? '这条指令尚未进入。可查看同一列，检查较早指令占用和发射口事件。' :
                    c > last ? '这条指令已离开，之后各拍不再占用部件。' : '这条指令本拍没有新的阶段事件。')
                return <td key={c} className={c === cycle ? 'is-cycle' : ''}>
                  {interactive ? <button type="button" tabIndex={cell || c === cycle ? 0 : -1}
                    className={`ilp-cell ${cell ? 'tone-' + cell.tone : ''} ${(relevant || highlighted) && cell ? 'is-anchor' : ''}`}
                    aria-label={`${row.text}，第 ${c} 拍，${cell?.label ?? '空格'}${cell?.anchors ? '，' + cell.anchors.map(anchorLabel).join('、') : ''}`}
                    title={detail} onClick={() => onCell({ row, cycle: c, cell: cell ?? { label: '空格', tone: 'fetch', detail } })}>{cell?.label ?? ''}</button>
                    : <span className="ilp-cell is-future" />}
                </td>
              })}
            </tr>
          })}
        </tbody>
      </table>
    </div>
  )
}
