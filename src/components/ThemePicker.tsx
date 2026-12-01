import { useEffect, useRef, useState } from 'react'
import { IPalette, ICheck, IChevron } from './icons'

/**
 * Тема = фон (тёмный / светлый) + цвет акцента. В тёмном фоне цвет — это сама тема (`data-theme="indigo|amethyst|cyan|fuchsia"`,
 * как было); в светлом — `data-theme="light"` и `data-accent="…"` (цвета для белого фона — в index.css). Хранится в localStorage:
 * `pricecheck-theme` (как раньше: цвет или 'light') и `pricecheck-accent` (цвет, чтобы светлая тема его помнила); применяется ещё до
 * загрузки приложения скриптом в index.html.
 */
type Accent = 'indigo' | 'amethyst' | 'cyan' | 'fuchsia'
type Mode = 'dark' | 'light'
const KEY = 'pricecheck-theme'
const ACCENT_KEY = 'pricecheck-accent'

const ACCENTS: { id: Accent; name: string; color: string }[] = [
  { id: 'indigo', name: 'Индиго', color: '#3d6bff' },
  { id: 'amethyst', name: 'Аметист', color: '#8b5cf6' },
  { id: 'cyan', name: 'Циан', color: '#06b6d4' },
  { id: 'fuchsia', name: 'Фуксия', color: '#db2777' },
]
const isAccent = (v: unknown): v is Accent => ACCENTS.some((a) => a.id === v)

function readState(): { mode: Mode; accent: Accent } {
  const t = document.documentElement.dataset.theme
  let saved: string | null = null
  try { saved = localStorage.getItem(ACCENT_KEY) } catch { /* без хранилища */ }
  if (t === 'light') return { mode: 'light', accent: isAccent(document.documentElement.dataset.accent) ? document.documentElement.dataset.accent as Accent : isAccent(saved) ? saved : 'indigo' }
  return { mode: 'dark', accent: isAccent(t) ? t : 'indigo' }
}

function apply(mode: Mode, accent: Accent) {
  const root = document.documentElement
  if (mode === 'light') { root.dataset.theme = 'light'; root.dataset.accent = accent }
  else { root.dataset.theme = accent; delete root.dataset.accent }
  try { localStorage.setItem(KEY, mode === 'light' ? 'light' : accent); localStorage.setItem(ACCENT_KEY, accent) } catch { /* ignore */ }
}

export default function ThemePicker() {
  const [open, setOpen] = useState(false)
  const [{ mode, accent }, setState] = useState(readState)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const h = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('mousedown', h)
    return () => document.removeEventListener('mousedown', h)
  }, [])

  const pick = (m: Mode, a: Accent) => { apply(m, a); setState({ mode: m, accent: a }) }
  const current = ACCENTS.find((a) => a.id === accent) ?? ACCENTS[0]

  return (
    <div className="relative" ref={ref}>
      <button
        onClick={() => setOpen((o) => !o)}
        className="btn h-10 border border-ink-600 bg-ink-900/60 text-fg-300 hover:border-ink-500 hover:text-fg-50"
        title="Цветовая тема"
      >
        <IPalette width={16} height={16} className="text-brand-300" />
        <span className="h-3 w-3 rounded-full border border-ink-600 ring-1 ring-inset ring-black/10" style={{ background: current.color }} />
        <IChevron className={`text-fg-500 transition-transform ${open ? 'rotate-90' : ''}`} width={14} height={14} />
      </button>

      {open && (
        <div className="animate-scale-in absolute right-0 z-30 mt-2 w-56 origin-top-right overflow-hidden rounded-xl border border-ink-700 bg-ink-850 shadow-card">
          <div className="border-b border-ink-700/60 px-3 py-2 text-xs font-semibold text-fg-400">Фон</div>
          <div className="grid grid-cols-2 gap-1.5 p-2">
            {([['dark', 'Тёмная', '#0f1524'], ['light', 'Светлая', '#f8fafc']] as const).map(([m, label, bg]) => (
              <button key={m} onClick={() => pick(m, accent)}
                className={`flex h-9 items-center justify-center gap-2 rounded-lg border text-sm transition-colors ${mode === m ? 'border-brand-500 bg-brand-500/10 text-fg-50' : 'border-ink-700 text-fg-300 hover:bg-ink-800'}`}>
                <span className="h-3.5 w-3.5 rounded-full border border-ink-600" style={{ background: bg }} />{label}
              </button>
            ))}
          </div>
          <div className="border-y border-ink-700/60 px-3 py-2 text-xs font-semibold text-fg-400">Цвет</div>
          {ACCENTS.map((a) => (
            <button
              key={a.id}
              onClick={() => pick(mode, a.id)}
              className={`flex w-full items-center gap-3 px-3 py-2.5 text-left text-sm hover:bg-ink-800 ${a.id === accent ? 'text-fg-50' : 'text-fg-300'}`}
            >
              <span className="h-5 w-5 shrink-0 rounded-full border border-ink-600 ring-1 ring-inset ring-black/10" style={{ background: a.color }} />
              <span className="flex-1">{a.name}</span>
              {a.id === accent && <ICheck width={15} height={15} className="text-brand-300" />}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
