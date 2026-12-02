import { useEffect, useMemo, useState } from 'react'
import { Delivery, Position, Granularity, FLAT_EPS, fmtDate, bucketOf } from '../lib/dynamics'
import { IChevron } from './icons'
import { money, signedMoney, pct, fmt } from '../lib/data'

/**
 * Раскрытие строки «Динамики цен»: каждая поставка позиции по датам. Средняя за неделю/месяц прячет скачки (пн 10 ₸, ср 30 ₸,
 * пт 10 ₸ → «17 ₸»), здесь они видны: сводка (поставок, мин–макс, разброс), график по поставкам и список по группам таблицы
 * (та же детализация) — дата, количество, сумма, цена, скачок к прошлой поставке и отклонение от плана.
 * Цена по дням есть только у месяцев с раскладкой по дням (загружены «Обновить iiko» после ноября 2026); у остальных — одна цена
 * на весь месяц, это подписано.
 * «Провалиться глубже» (2 декабря 2026): таблица показывает группы текущего уровня (месяцы/недели…), клик по группе открывает её
 * следующий уровень (месяц → недели → дни), путь «Все › Ноябрь 2026 › Нед. с 02.11» — назад; переключатель уровня сразу до «Дней».
 * Плитки и график считаются по тому, во что провалились.
 */
const LEVELS: Granularity[] = ['day', 'week', 'month', 'quarter', 'halfyear', 'year'] // от мелкого к крупному
const LEVEL_LABEL: Record<Granularity, string> = { day: 'Дни', week: 'Недели', month: 'Месяцы', quarter: 'Кварталы', halfyear: 'Полугодия', year: 'Годы' }
const FINER: Record<Granularity, Granularity> = { year: 'month', halfyear: 'month', quarter: 'month', month: 'week', week: 'day', day: 'day' }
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

export default function PositionDrill({ p, gran, onChart }: { p: Position; gran: Granularity; onChart: () => void }) {
  const all = p.deliveries
  const [trail, setTrail] = useState<{ g: Granularity; key: string; label: string }[]>([]) // куда провалились
  const [level, setLevel] = useState<Granularity>(gran)                                  // что перечисляем в таблице
  const inPath = (x: Delivery) => trail.every((s) => bucketOf(x.start, s.g).key === s.key)
  const d = useMemo(() => all.filter(inPath), [all, trail]) // eslint-disable-line react-hooks/exhaustive-deps
  const prevOf = useMemo(() => new Map(all.map((x, i) => [x, i ? all[i - 1] : null] as const)), [all]) // прошлая поставка — по всей истории
  // группы уровня level по всей истории (чтобы у первой группы внутри месяца было с чем сравнить), потом — только внутри пути
  const levelGroups = useMemo(() => {
    if (level === 'day') return []
    const m = new Map<string, { key: string; label: string; items: Delivery[] }>()
    for (const x of all) { const b = bucketOf(x.start, level); const g = m.get(b.key) ?? { key: b.key, label: b.label, items: [] }; g.items.push(x); m.set(b.key, g) }
    const avgOf = (items: Delivery[]) => { let q = 0, s = 0; for (const v of items) { q += v.qty; s += v.sum } return q ? s / q : null }
    // цифры строки — только по поставкам внутри пути (неделя на стыке месяцев не тянет соседний месяц);
    // «К прошлому» — к предыдущей группе по всей истории (у первой недели месяца — последняя неделя прошлого месяца)
    const arr = [...m.values()].sort((a, b) => a.key.localeCompare(b.key)).map((g, i, list) => {
      const items = g.items.filter(inPath)
      let q = 0, s = 0, mn = Infinity, mx = -Infinity
      for (const v of items) { q += v.qty; s += v.sum; mn = Math.min(mn, v.unit); mx = Math.max(mx, v.unit) }
      return { ...g, items, qty: q, sum: s, avg: q ? s / q : 0, min: mn, max: mx, prevAvg: i ? avgOf(list[i - 1].items) : null }
    })
    return arr.filter((g) => g.items.length > 0).reverse() // свежие сверху
  }, [all, level, trail]) // eslint-disable-line react-hooks/exhaustive-deps
  const deeper = LEVELS.slice(0, LEVELS.indexOf(trail.length ? FINER[trail[trail.length - 1].g] : gran) + 1).reverse() // доступные уровни: от текущего до дней
  const open = (g: { key: string; label: string }) => { setTrail((ps) => [...ps, { g: level, key: g.key, label: g.label }]); setLevel(FINER[level]) }
  const back = (n: number) => { const ps = trail.slice(0, n); setTrail(ps); setLevel(n ? FINER[ps[n - 1].g] : gran) }
  const stats = useMemo(() => {
    let qty = 0, sum = 0, min = Infinity, max = -Infinity, jumps = 0
    d.forEach((x, i) => { qty += x.qty; sum += x.sum; min = Math.min(min, x.unit); max = Math.max(max, x.unit); if (i && Math.abs(x.unit / d[i - 1].unit - 1) > FLAT_EPS) jumps++ })
    return { qty, sum, avg: qty ? sum / qty : 0, min, max, spread: min > 0 ? (max - min) / min : null, jumps }
  }, [d])
  const noDays = [...new Set(d.filter((x) => !x.daily).map((x) => x.period))]
  const reloadable = noDays.some((p) => /^\d{4}-\d{2}$/.test(p)) // помочь может только перезагрузка месяца; у старых отрезков дат дней нет
  const last = d[d.length - 1]
  // путь опустел (сменили период страницы, а строка осталась открытой) — возвращаемся к «Все поставки», а не пустой блок
  useEffect(() => { if (!d.length && trail.length) { setTrail([]); setLevel(gran) } }, [d.length, trail.length, gran])
  if (!last) return null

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

      {/* путь и уровень: «провалиться» в месяц → недели → дни */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1 text-sm">
          <button onClick={() => back(0)} className={`rounded-md px-1.5 py-0.5 ${trail.length ? 'text-brand-300 hover:bg-brand-500/10' : 'font-semibold text-fg-100'}`}>Все поставки</button>
          {trail.map((s, i) => (
            <span key={s.key} className="flex items-center gap-1">
              <IChevron width={12} height={12} className="text-fg-600" />
              <button onClick={() => back(i + 1)} className={`rounded-md px-1.5 py-0.5 ${i < trail.length - 1 ? 'text-brand-300 hover:bg-brand-500/10' : 'font-semibold text-fg-100'}`}>{s.label}</button>
            </span>
          ))}
        </div>
        {deeper.length > 1 && (
          <div className="inline-flex rounded-lg border border-ink-700 bg-ink-900 p-0.5" title="Чем показывать: группами или каждый день">
            {deeper.map((g) => (
              <button key={g} onClick={() => setLevel(g)} className={`h-8 rounded-md px-3 text-xs ${level === g ? 'bg-brand-500/20 font-semibold text-fg-50' : 'text-fg-300 hover:bg-ink-800'}`}>{LEVEL_LABEL[g]}</button>
            ))}
          </div>
        )}
      </div>

      <div className="max-h-[460px] overflow-y-auto rounded-lg border border-ink-700">
        {level === 'day' ? (
          <table className="w-full text-sm">
            <thead className="sticky top-0 z-10 bg-ink-850 text-left text-xs text-fg-500">
              <tr><th className="py-2 pl-3 pr-2">Дата поставки</th><th className="pr-2 text-right">Кол-во</th><th className="pr-2 text-right">Сумма</th><th className="pr-2 text-right">Цена</th><th className="pr-2 text-right">К прошлой поставке</th><th className="pr-3 text-right">К плану</th></tr>
            </thead>
            <tbody>
              {[...d].reverse().map((v, i) => {
                const prev = prevOf.get(v) ?? null
                const step = prev ? v.unit / prev.unit - 1 : null
                const dev = v.plan ? (v.unit - v.plan) / v.plan : null
                return (
                  <tr key={i} className="border-t border-ink-800 text-fg-200">
                    <td className="py-1.5 pl-3 pr-2 whitespace-nowrap">{dayLabel(v)}{!v.daily && <span className="ml-1 text-[11px] text-warn">весь период</span>}</td>
                    <td className="pr-2 text-right tabular-nums">{q3(v.qty)}</td>
                    <td className="pr-2 text-right tabular-nums text-fg-400">{money(v.sum)}</td>
                    <td className={`pr-2 text-right font-medium tabular-nums ${tone(step)}`}>{money(v.unit)}</td>
                    <td className={`pr-2 text-right tabular-nums whitespace-nowrap ${tone(step)}`}>{step == null ? '—' : Math.abs(step) <= FLAT_EPS ? 'без изменений' : <>{pct(step)} <span className="text-xs opacity-80">{signedMoney(v.unit - prev!.unit)}</span></>}</td>
                    <td className={`pr-3 text-right tabular-nums ${tone(dev)}`}>{dev == null ? '—' : pct(dev)}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        ) : (
          <table className="w-full text-sm">
            <thead className="sticky top-0 z-10 bg-ink-850 text-left text-xs text-fg-500">
              <tr><th className="py-2 pl-3 pr-2">{LEVEL_LABEL[level]}</th><th className="pr-2 text-right">Поставок</th><th className="pr-2 text-right">Кол-во</th><th className="pr-2 text-right">Сумма</th><th className="pr-2 text-right">Средняя цена</th><th className="pr-2 text-right">Мин. – макс.</th><th className="pr-3 text-right">К прошлому</th></tr>
            </thead>
            <tbody>
              {levelGroups.map((g) => {
                const items = g.items
                const step = g.prevAvg ? g.avg / g.prevAvg - 1 : null
                return (
                  <tr key={g.key} onClick={() => open(g)} title={`Открыть: ${g.label} — ${LEVEL_LABEL[FINER[level]].toLowerCase()}`} className="cursor-pointer border-t border-ink-800 text-fg-200 hover:bg-brand-500/[0.06]">
                    <td className="py-2 pl-3 pr-2 whitespace-nowrap font-medium text-fg-100"><span className="inline-flex items-center gap-1.5"><IChevron width={12} height={12} className="text-brand-300" />{g.label}</span></td>
                    <td className="pr-2 text-right tabular-nums">{items.length}</td>
                    <td className="pr-2 text-right tabular-nums">{q3(g.qty)}</td>
                    <td className="pr-2 text-right tabular-nums text-fg-400">{money(g.sum)}</td>
                    <td className={`pr-2 text-right font-medium tabular-nums ${tone(step)}`}>{money(g.avg)}</td>
                    <td className="pr-2 text-right tabular-nums whitespace-nowrap">{g.min === g.max ? <span className="text-fg-500">цена одна</span> : <span className={g.max / g.min - 1 > FLAT_EPS ? 'text-warn' : ''}>{money(g.min)} – {money(g.max)}</span>}</td>
                    <td className={`pr-3 text-right tabular-nums whitespace-nowrap ${tone(step)}`}>{step == null ? '—' : Math.abs(step) <= FLAT_EPS ? 'без изменений' : pct(step)}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}
