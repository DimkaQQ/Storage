import { useEdits } from '../lib/edits'

/**
 * Полоска загрузки под «Обновить iiko» (8.12.2026, решение заказчика): какой месяц грузится, сколько из скольких, бегущая полоска
 * и «Отменить». Видна только в той вкладке, где нажали «Обновить iiko» (updateProgress ставит updateAll). Отмена: следующий месяц
 * не начинается, ожидание текущего прерывается сразу; сам текущий месяц сервер дозагружает (это до пары минут).
 */
export default function UpdateProgress() {
  const { updateProgress: p, updateStep, cancelUpdate } = useEdits()
  if (!p) return null
  const share = p.total ? p.done / p.total : 0
  const cancelling = updateStep === 'Отменяю…'
  return (
    <div className="mt-3 rounded-lg border border-brand-500/30 bg-brand-500/[0.06] px-3 py-2" role="status">
      <div className="flex items-center gap-3 text-xs">
        <span className="min-w-0 flex-1 truncate text-fg-200">{cancelling ? 'Отменяю — дожидаться текущий месяц не будем…' : updateStep || `Загружаю из iiko: ${p.current}`}</span>
        {p.total > 1 && <span className="shrink-0 tabular-nums text-fg-400">{p.done} из {p.total} мес.</span>}
        <button type="button" onClick={cancelUpdate} disabled={cancelling}
          className="h-7 shrink-0 rounded-md border border-ink-600 bg-ink-900/60 px-3 text-xs text-fg-200 hover:border-bad/60 hover:text-bad disabled:opacity-50">
          Отменить
        </button>
      </div>
      <div className="relative mt-2 h-1.5 overflow-hidden rounded-full bg-ink-800">
        <div className="absolute inset-y-0 left-0 rounded-full bg-brand-500 transition-[width] duration-500" style={{ width: `${share * 100}%` }} />
        {!cancelling && <div className="animate-progress-run absolute inset-y-0 w-[30%] rounded-full bg-gradient-to-r from-transparent via-brand-400/80 to-transparent" />}
      </div>
    </div>
  )
}
