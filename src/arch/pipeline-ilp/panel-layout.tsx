import { t as tr } from '../../language'
import { useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'

const storageKey = 'showcase.ilp.panels.v1'
const initialLayout = 'default'
let fallback = initialLayout
function readPreference() {
  try { return localStorage.getItem(storageKey) ?? fallback } catch { return fallback }
}
function subscribe(update: () => void) {
  window.addEventListener('storage', update)
  window.addEventListener(storageKey, update)
  return () => {
    window.removeEventListener('storage', update)
    window.removeEventListener(storageKey, update)
  }
}
function decodeHidden(value: string): Set<string> {
  try {
    const ids: unknown = JSON.parse(value)
    if (Array.isArray(ids)) return new Set(ids.filter((id): id is string => typeof id === 'string'))
  } catch { /* An invalid preference opens the full layout. */ }
  return new Set()
}
function saveHidden(ids: Set<string>) {
  fallback = JSON.stringify([...ids])
  try { localStorage.setItem(storageKey, fallback) } catch { /* Keep this session's selection. */ }
  window.dispatchEvent(new Event(storageKey))
}

type Panel = { key: string; group: string; secondary: boolean }
export function PanelLayout({ children, filter, labels = {} }: { children: ReactNode; filter: ReactNode; labels?:Record<string,string> }) {
  const grid = useRef<HTMLDivElement>(null)
  const menu = useRef<HTMLDialogElement>(null)
  const [panels, setPanels] = useState<Panel[]>([])
  const saved = useSyncExternalStore(subscribe, readPreference, () => initialLayout)
  const hidden = saved === initialLayout ? new Set(panels.filter(panel => panel.secondary).map(panel => panel.key)) : decodeHidden(saved)

  useLayoutEffect(() => {
    const root = grid.current
    if (!root) return
    const excluded = decodeHidden(saved)
    let cards: HTMLElement[] = []
    let frame = 0
    // Grid aligns the columns. Each card spans just enough four-pixel rows for its content.
    function pack() {
      if (!root || root.clientWidth === 0) return
      const visible = cards.filter(el => !el.hidden)
      const units = visible.reduce((sum, el) => sum + (el.hasAttribute('data-wide') ? 2 : 1), 0)
      const columns = Math.max(1, Math.min(units, Math.floor((root.clientWidth + 8) / 320), 8))
      root.style.setProperty('--hm-columns', String(columns))
      root.dataset.packed = ''
      for (const el of visible) el.style.gridColumnEnd = 'span ' + (el.hasAttribute('data-wide') && columns > 1 ? 2 : 1)
      const spans = visible.map(el => Math.ceil((el.getBoundingClientRect().height + 8) / 4))
      visible.forEach((el, i) => { el.style.gridRowEnd = 'span ' + spans[i] })
    }
    function schedule() {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(pack)
    }
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule)
    const structure = new MutationObserver(collect)
    function collect() {
      if (!root) return
      cards = Array.from(root.querySelectorAll<HTMLElement>('.hm-card-slot[data-panel-key]'))
      resize?.disconnect()
      resize?.observe(root)
      structure.disconnect()
      structure.observe(root, { childList: true })
      for (const group of root.querySelectorAll('.hm-evidence,.hm-system,.hm-course,.hm-timing')) {
        structure.observe(group, { childList: true })
      }
      const list = cards.map(el => {
        const key = el.dataset.panelKey!
        const secondary = Boolean(el.closest('.hm-system,.hm-course,.hm-timing'))
        el.hidden = saved === initialLayout ? secondary : excluded.has(key)
        resize?.observe(el)
        return { key, secondary, group: el.closest('.hm-course') ? tr("执行模型", "Models") : el.closest('.hm-timing') ? tr("时序实验", "Timing") : tr("主机状态", "Machine state") }
      })
      setPanels(previous => previous.length === list.length && previous.every((p, i) => p.key === list[i].key && p.group === list[i].group && p.secondary === list[i].secondary) ? previous : list)
      pack()
    }
    collect()
    return () => { cancelAnimationFrame(frame); resize?.disconnect(); structure.disconnect() }
  }, [saved])

  const count = panels.filter(panel => !hidden.has(panel.key)).length
  function toggle(key: string) {
    const current = readPreference()
    const next = current === initialLayout ? new Set(panels.filter(panel => panel.secondary).map(panel => panel.key)) : decodeHidden(current)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    saveHidden(next)
  }
  return <>
    <div className="hm-layout-tools">
      <button className="btn small" aria-haspopup="dialog" onClick={() => menu.current?.showModal()}>{tr("面板布局 ", "Panels ")}<span>{count}/{panels.length}</span></button>
      {filter}
    </div>
    <dialog className="hm-layout-menu" ref={menu} aria-label={tr("面板布局", "Panels")}>
      <header><h3>{tr("面板布局", "Panels")}</h3><button className="btn small" onClick={() => menu.current?.close()}>{tr("完成", "Done")}</button></header>
      {[tr("主机状态", "Machine state"),tr("执行模型", "Models"),tr("时序实验", "Timing")].filter(group => panels.some(panel => panel.group === group)).map(group => <fieldset key={group}><legend>{group}</legend>
        {panels.filter(panel => panel.group === group).map(({key}) => <label key={key}>
          <input type="checkbox" checked={!hidden.has(key)} onChange={() => toggle(key)}/>{labels[key] ?? key}
        </label>)}
      </fieldset>)}
      <footer><span>{tr("已显示 ", "Visible ")}{count} / {panels.length}</span><button className="hm-link" onClick={() => saveHidden(new Set())}>{tr("全部显示", "Show all")}</button></footer>
    </dialog>
    {panels.length > 0 && count === 0 && <p className="hm-no-panels">{tr("当前已隐藏全部面板。打开「面板布局」即可重新选择。", "Open Panels to restore hidden views.")}</p>}
    <div className="hm-machine-grid" ref={grid}>{children}</div>
  </>
}
