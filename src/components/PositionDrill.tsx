import { useMemo } from 'react'
import { Delivery, Position, FLAT_EPS, fmtDate } from '../lib/dynamics'
import { money, signedMoney, pct, fmt } from '../lib/data'

/**
 * Раскрытие строки «Динамики цен»: каждая поставка позиции по датам. Средняя за неделю/месяц прячет скачки (пн 10 ₸, ср 30 ₸,
 * пт 10 ₸ → «17 ₸»), здесь они видны: сводка (поставок, мин–макс, разброс), график по поставкам и список по группам таблицы
 * (та же детализация) — дата, количество, сумма, цена, скачок к прошлой поставке и отклонение от плана.
 * Цена по дням есть только у месяцев с раскладкой по дням (загружены «Обновить iiko» после ноября 2026); у остальных — одна цена
 * на весь месяц, это подписано.
 */
const WD = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб']
const MON = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек']
const dayLabel = (d: Delivery) => {
  if (!d.daily) {
    if (d.start === d.end) return fmtDate(d.start)
    const y0 = d.start.slice(0, 4), y1 = d.end.slice(0, 4)
    return `${+d.start.slice(8)} ${MON[+d.start.slice(5, 7) - 1]}${y0 !== y1 ? ' ' + y0 : ''} – ${+d.end.slice(8)} ${MON[+d.end.slice(5, 7) - 1]} ${y1}`
  }
  return `${WD[new Date(d.start + 'T00:00:00Z').getUTCDay()]}, ${+d.start.slice(8)} ${MON[+d.start.slice(5, 7) - 1]} ${d.start.slice(0, 4)}`
}
const qtyNf = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 3 })
const q3 = (n: number) => qtyNf.format(n)
const tone = (x: number | null) => (x == null ? 'text-fg-500' : x > FLAT_EPS ? 'text-bad' : x < -FLAT_EPS ? 'text-good' : 'text-fg-400')

export default function PositionDrill({ p, onChart }: { p: Position; onChart: () => void }) {
  const d = p.deliveries
  const stats = useMemo(() => {
    let qty = 0, sum = 0, min = Infinity, max = -Infinity, jumps = 0
    d.forEach((x, i) => { qty += x.qty; sum += x.sum; min = Math.min(min, x.unit); max = Math.max(max, x.unit); if (i && Math.abs(x.unit / d[i - 1].unit - 1) > FLAT_EPS) jumps++ })
    return { qty, sum, avg: qty ? sum / qty : 0, min, max, spread: min > 0 ? (max - min) / min : null, jumps }
  }, [d])
  const groups = useMemo(() => {
    const m = new Map<string, { label: string; items: { x: Delivery; prev: Delivery | null }[] }>()
    d.forEach((x, i) => { const g = m.get(x.bucket) ?? { label: x.bucketLabel, items: [] }; g.items.push({ x, prev: i ? d[i - 1] : null }); m.set(x.bucket, g) })
    return [...m.entries()].sort((a, b) => b[0].localeCompare(a[0])) // свежие сверху
  }, [d])
  const noDays = [...new Set(d.filter((x) => !x.daily).map((x) => x.period))]
  const reloadable = noDays.some((p) => /^\d{4}-\d{2}$/.test(p)) // помочь может только перезагрузка месяца; у старых отрезков дат дней нет
  const last = d[d.length - 1]

  // график: точки по порядку поставок, линия плана пунктиром
  const W = 640, H = 120, PAD = 8
  const planVals = d.map((x) => x.plan).filter((v): v is number => v != null)
  const lo = Math.min(stats.min, ...planVals), hi = Math.max(stats.max, ...planVals)
  const y = (v: number) => (hi === lo ? H / 2 : PAD + (1 - (v - lo) / (hi - lo)) * (H - 2 * PAD))
  const x = (i: number) => (d.length === 1 ? W / 2 : PAD + (i / (d.length - 1)) * (W - 2 * PAD))
  const path = d.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v.unit).toFixed(1)}`).join(' ')
  // пунктир плана рвётся там, где у поставки плана нет
  const planPath = d.map((v, i) => (v.plan == null ? null : `${i && d[i - 1].plan != null ? 'L' : 'M'}${x(i).toFixed(1)},${y(v.plan).toFixed(1)}`)).filter(Boolean).join(' ')

  const Stat = ({ label, value, sub, cls = '' }: { label: string; value: string; sub?: string; cls?: string }) => (
    <div className="rounded-lg border border-ink-700 bg-ink-850 px-3 py-2">
      <div className="text-[11px] text-fg-500">{label}</div>
      <div className={`text-sm font-semibold tabular-nums text-fg-50 ${cls}`}>{value}</div>
      {sub && <div className="text-[11px] text-fg-500">{sub}</div>}
    </div>
  )

  return (
    <div className="animate-fade-in space-y-3 rounded-xl border border-brand-500/30 bg-ink-900/60 p-3 sm:p-4" onClick={(e) => e.stopPropagation()}>
      <div className="grid grid-cols-2 gap-2 md:grid-cols-3 xl:grid-cols-6">
        <Stat label="Поставок" value={fmt(d.length)} sub={stats.jumps ? `цена менялась ${stats.jumps} раз` : 'цена не менялась'} />
        <Stat label="Мин. – макс." value={stats.min === stats.max ? money(stats.min) : `${money(stats.min)} – ${money(stats.max)}`} sub={stats.spread ? `разброс ${pct(stats.spread).replace('+', '')}` : undefined} cls={stats.spread && stats.spread > FLAT_EPS ? 'text-warn' : ''} />
        <Stat label="Средняя (по объёму)" value={money(stats.avg)} sub={`всего ${q3(stats.qty)} · ${money(stats.sum)}`} />
        <Stat label="Последняя" value={money(last.unit)} sub={dayLabel(last)} />
        <Stat label="План" value={last.plan != null ? money(last.plan) : '—'} sub={last.plan ? `последняя ${pct((last.unit - last.plan) / last.plan)}` : 'в матрице нет цены'} cls={last.plan ? tone((last.unit - last.plan) / last.plan) : ''} />
        <button onClick={onChart} className="rounded-lg border border-ink-700 bg-ink-850 px-3 py-2 text-left text-sm text-brand-300 hover:border-brand-500/50">График по товару<div className="text-[11px] text-fg-500">все точки и поставщики</div></button>
      </div>

      {d.length > 1 && (
        <div className="rounded-lg border border-ink-700 bg-ink-850 p-2">
          <svg viewBox={`0 0 ${W} ${H}`} className="h-28 w-full" preserveAspectRatio="none" role="img" aria-label="Цена по поставкам">
            {planPath && <path d={planPath} fill="none" stroke="rgb(var(--fg-500))" strokeDasharray="4 4" strokeWidth={1.2} vectorEffect="non-scaling-stroke" />}
            <path d={path} fill="none" stroke="rgb(var(--brand-400))" strokeWidth={2} vectorEffect="non-scaling-stroke" />
          </svg>
          {/* точки отдельным слоем, чтобы не сплющивались вместе с графиком */}
          <div className="relative -mt-28 h-28">
            {d.map((v, i) => {
              const ch = i ? v.unit / d[i - 1].unit - 1 : 0
              return <span key={i} title={`${dayLabel(v)}: ${money(v.unit)} · ${q3(v.qty)}`} style={{ left: `${(x(i) / W) * 100}%`, top: `${(y(v.unit) / H) * 100}%` }}
                className={`absolute h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-ink-850 ${ch > FLAT_EPS ? 'bg-bad' : ch < -FLAT_EPS ? 'bg-good' : 'bg-brand-400'}`} />
            })}
          </div>
          <div className="mt-1 flex justify-between text-[11px] text-fg-500"><span>{dayLabel(d[0])}</span>{planVals.length > 0 && <span>- - - план</span>}<span>{dayLabel(last)}</span></div>
        </div>
      )}

      {noDays.length > 0 && (
        <div className="rounded-lg border border-warn/30 bg-warn/10 px-3 py-2 text-xs text-warn">
          За {noDays.length === 1 ? 'этот период' : 'часть периодов'} нет цены по дням — там одна средняя цена на весь период.{reloadable && ' Если месяц загружали давно, загрузите его заново («Проверка цен» → «Период загрузки» → «Обновить iiko») — тогда обычно появляются дни.'}
        </div>
      )}

      <div className="max-h-[420px] overflow-y-auto rounded-lg border border-ink-700">
        <table className="w-full text-sm">
          <thead className="sticky top-0 z-10 bg-ink-850 text-left text-xs text-fg-500">
            <tr><th className="py-2 pl-3 pr-2">Дата поставки</th><th className="pr-2 text-right">Кол-во</th><th className="pr-2 text-right">Сумма</th><th className="pr-2 text-right">Цена</th><th className="pr-2 text-right">К прошлой поставке</th><th className="pr-3 text-right">К плану</th></tr>
          </thead>
          <tbody>
            {groups.map(([key, g]) => {
              let q = 0, s = 0, mn = Infinity, mx = -Infinity
              for (const { x: v } of g.items) { q += v.qty; s += v.sum; mn = Math.min(mn, v.unit); mx = Math.max(mx, v.unit) }
              return [
                <tr key={key} className="border-t border-ink-700 bg-ink-800/60 text-xs">
                  <td className="py-1.5 pl-3 pr-2 font-semibold text-fg-200" colSpan={3}>{g.label} <span className="font-normal text-fg-500">· поставок: {g.items.length}</span></td>
                  <td className="pr-2 text-right tabular-nums text-fg-200" title="Средняя по объёму за группу">{money(s / q)}</td>
                  <td className="pr-2 text-right text-fg-500" colSpan={2}>{mn === mx ? 'цена одна' : <span className={mx / mn - 1 > FLAT_EPS ? 'text-warn' : ''}>от {money(mn)} до {money(mx)}</span>}</td>
                </tr>,
                ...[...g.items].reverse().map(({ x: v, prev }, i) => {
                  const step = prev ? v.unit / prev.unit - 1 : null
                  const dev = v.plan ? (v.unit - v.plan) / v.plan : null
                  return (
                    <tr key={`${key}-${i}`} className="border-t border-ink-800 text-fg-200">
                      <td className="py-1.5 pl-3 pr-2 whitespace-nowrap">{dayLabel(v)}{!v.daily && <span className="ml-1 text-[11px] text-warn">весь период</span>}</td>
                      <td className="pr-2 text-right tabular-nums">{q3(v.qty)}</td>
                      <td className="pr-2 text-right tabular-nums text-fg-400">{money(v.sum)}</td>
                      <td className={`pr-2 text-right font-medium tabular-nums ${tone(step)}`}>{money(v.unit)}</td>
                      <td className={`pr-2 text-right tabular-nums whitespace-nowrap ${tone(step)}`}>{step == null ? '—' : Math.abs(step) <= FLAT_EPS ? 'без изменений' : <>{pct(step)} <span className="text-xs opacity-80">{signedMoney(v.unit - prev!.unit)}</span></>}</td>
                      <td className={`pr-3 text-right tabular-nums ${tone(dev)}`}>{dev == null ? '—' : pct(dev)}</td>
                    </tr>
                  )
                }),
              ]
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}
