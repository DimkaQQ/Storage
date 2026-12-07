import { useEffect } from 'react'
import Portal from './Portal'
import { CatalogChange } from '../lib/edits'
import { fmt, plural } from '../lib/data'
import { ICheck, IClose, IUndo } from './icons'

/**
 * Несохранённые правки Справочников: панель внизу экрана («N изменений не сохранено · Посмотреть · Отменить всё · Сохранить»)
 * и окно со списком «было → станет», где каждую правку можно отменить отдельно. Отмена касается ТОЛЬКО несохранённого.
 */
const word = (n: number) => plural(n, 'изменение', 'изменения', 'изменений')

export function UnsavedBar({ count, saving, onReview, onRevertAll, onSave }: {
  count: number; saving: boolean; onReview: () => void; onRevertAll: () => void; onSave: () => void
}) {
  if (!count && !saving) return null
  return (
    <div className="sticky bottom-4 z-20 mt-4 flex flex-wrap items-center gap-3 rounded-2xl border border-brand-500/40 bg-ink-850/95 px-4 py-3 shadow-card backdrop-blur">
      <span className="h-2 w-2 shrink-0 rounded-full bg-warn" />
      <span className="text-sm text-fg-100"><b>{fmt(count)}</b> {word(count)} не сохранено</span>
      <span className="hidden text-xs text-fg-500 md:inline">Пока не сохранены, их видите только вы</span>
      <div className="ml-auto flex items-center gap-2">
        <button onClick={onReview} className="btn h-10 border border-ink-600 bg-ink-900/60 text-sm text-fg-100 hover:border-ink-500">Посмотреть</button>
        <button onClick={onRevertAll} disabled={saving} className="btn h-10 border border-ink-600 bg-ink-900/60 text-sm text-fg-100 hover:border-bad/50 hover:text-bad disabled:opacity-50"><IUndo width={15} height={15} /> Отменить всё</button>
        <button onClick={onSave} disabled={saving} className="btn h-10 bg-brand-500 text-sm text-white hover:bg-brand-600 disabled:opacity-60"><ICheck width={15} height={15} /> {saving ? 'Сохраняю…' : 'Сохранить'}</button>
      </div>
    </div>
  )
}

export function ChangesDialog({ open, onClose, changes, saving, onRevert, onRevertAll, onSave }: {
  open: boolean; onClose: () => void; changes: CatalogChange[]; saving: boolean
  onRevert: (c: CatalogChange) => void; onRevertAll: () => void; onSave: () => void
}) {
  useEffect(() => {
    if (!open) return
    const h = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  }, [open, onClose])
  useEffect(() => { if (open && !changes.length && !saving) onClose() }, [open, changes.length, saving, onClose])
  if (!open) return null
  const groups = (['Компании', 'Товары', 'Точки'] as const).map((g) => ({ g, items: changes.filter((c) => c.group === g) })).filter((x) => x.items.length)
  return (
    <Portal>
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onMouseDown={onClose}>
        <div className="animate-scale-in flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-ink-700 bg-ink-850 shadow-card" onMouseDown={(e) => e.stopPropagation()}>
          <div className="flex items-start justify-between gap-3 border-b border-ink-700/60 px-5 py-4">
            <div>
              <div className="text-base font-semibold text-fg-50">Несохранённые изменения</div>
              <div className="mt-0.5 text-xs text-fg-500">{fmt(changes.length)} {word(changes.length)}. Крестик отменяет одно изменение, «Отменить всё» — все сразу. Уже сохранённое не трогается.</div>
            </div>
            <button onClick={onClose} className="rounded-lg p-1.5 text-fg-500 hover:bg-ink-800 hover:text-fg-200" aria-label="Закрыть"><IClose width={16} height={16} /></button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-3">
            {groups.map(({ g, items }) => (
              <div key={g} className="mb-4 last:mb-0">
                <div className="mb-1.5 text-xs font-semibold text-fg-400">{g} · {fmt(items.length)}</div>
                <ul className="divide-y divide-ink-700/50 rounded-xl border border-ink-700/70">
                  {items.map((c) => (
                    <li key={c.id} className="flex items-start gap-3 px-3 py-2.5">
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm text-fg-100" title={c.title}>{c.title}</div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-xs">
                          {c.before && <span className="text-fg-500 line-through decoration-fg-600">{c.before}</span>}
                          {c.before && <span className="text-fg-600">→</span>}
                          <span className="text-brand-300">{c.after}</span>
                        </div>
                      </div>
                      <button onClick={() => onRevert(c)} disabled={saving} title="Отменить это изменение" className="shrink-0 rounded-lg p-1.5 text-fg-500 hover:bg-ink-800 hover:text-bad disabled:opacity-40"><IClose width={14} height={14} /></button>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
          <div className="flex items-center justify-end gap-2 border-t border-ink-700/60 px-5 py-3">
            <button onClick={onRevertAll} disabled={saving} className="btn h-10 border border-ink-600 bg-ink-900/60 text-sm text-fg-100 hover:border-bad/50 hover:text-bad disabled:opacity-50"><IUndo width={15} height={15} /> Отменить всё</button>
            <button onClick={onSave} disabled={saving} className="btn h-10 bg-brand-500 text-sm text-white hover:bg-brand-600 disabled:opacity-60"><ICheck width={15} height={15} /> {saving ? 'Сохраняю…' : 'Сохранить'}</button>
          </div>
        </div>
      </div>
    </Portal>
  )
}
