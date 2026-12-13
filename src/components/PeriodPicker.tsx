import { useEffect, useMemo, useRef, useState } from 'react'
import { PeriodMeta, fetchMatrixSnapshots } from '../lib/api'
import { MATRIX_SNAPSHOTS } from '../lib/features'
import { IClock, IChevron, ILock } from './icons'

/**
 * Выбор периода — ОДИН календарь вместо списка загрузок («Октябрь 2026», «1–31 октября», «25–27 октября» путали, какая
 * из них правильная). Вкладка «Месяц» — 12 месяцев года с отметками (● данные из iiko загружены, замок — матрица записана),
 * «Даты» — календарь дней: первый клик — начало, второй — конец. Любой отрезок собирается из загруженных месяцев
 * (сервер: /api/data → composeRange). Только выбор периода: нижний блок с состоянием и кнопками «Загрузить из iiko» /
 * «Сохранить матрицу» убран (1 декабря 2026, решение заказчика) — загрузка «Обновить iiko», сохранение — «Сохранение матрицы».
 */
const MONTHS = ['Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь', 'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь']
const MONTHS_S = ['Янв', 'Фев', 'Мар', 'Апр', 'Май', 'Июн', 'Июл', 'Авг', 'Сен', 'Окт', 'Ноя', 'Дек']
const MONTHS_G = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек']
const pad = (n: number) => String(n).padStart(2, '0')
const ymd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const lastDay = (y: number, m: number) => new Date(y, m, 0).getDate() // m — 1..12
const MONTH_RE = /^(\d{4})-(\d{2})$/
const RANGE_RE = /^(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})$/
/** Границы периода «ГГГГ-ММ» или «с..по» */
export function boundsOf(p: string): { a: string; b: string } | null {
  const m = MONTH_RE.exec(p); if (m) return { a: `${p}-01`, b: `${p}-${pad(lastDay(+m[1], +m[2]))}` }
  const r = RANGE_RE.exec(p); return r ? { a: r[1], b: r[2] } : null
}
/** Отрезок ровно на весь месяц — это просто месяц (одна запись, без «1–31 октября» рядом с «Октябрь») */
const keyOf = (a: string, b: string) => { const x = boundsOf(a.slice(0, 7)); return x && x.a === a && x.b === b ? a.slice(0, 7) : `${a}..${b}` }
/** Коротко для маленькой кнопки: «Окт 2026», «3–12 окт», «28 окт – 3 ноя» */
export function shortTitle(p: string): string {
  const m = MONTH_RE.exec(p); if (m) return `${MONTHS_S[+m[2] - 1]} ${m[1]}`
  const r = /^(\d{4})-(\d{2})-(\d{2})\.\.(\d{4})-(\d{2})-(\d{2})$/.exec(p); if (!r) return p
  if (r[1] + r[2] + r[3] === r[4] + r[5] + r[6]) return `${+r[3]} ${MONTHS_G[+r[2] - 1]}`
  if (r[1] + r[2] === r[4] + r[5]) return `${+r[3]}–${+r[6]} ${MONTHS_G[+r[2] - 1]}`
  // через Новый год — с годами, иначе «28 дек – 3 янв» непонятно каких лет
  if (r[1] !== r[4]) return `${+r[3]} ${MONTHS_G[+r[2] - 1]} ${r[1].slice(2)} – ${+r[6]} ${MONTHS_G[+r[5] - 1]} ${r[4].slice(2)}`
  return `${+r[3]} ${MONTHS_G[+r[2] - 1]} – ${+r[6]} ${MONTHS_G[+r[5] - 1]}`
}
export function periodTitle(p: string): string {
  const m = MONTH_RE.exec(p); if (m) return `${MONTHS[+m[2] - 1]} ${m[1]}`
  const r = /^(\d{4})-(\d{2})-(\d{2})\.\.(\d{4})-(\d{2})-(\d{2})$/.exec(p); if (!r) return p
  if (r[1] + r[2] + r[3] === r[4] + r[5] + r[6]) return `${+r[3]} ${MONTHS_G[+r[2] - 1]} ${r[1]}`
  const a = `${+r[3]} ${MONTHS_G[+r[2] - 1]}${r[1] !== r[4] ? ' ' + r[1] : ''}`
  return `${a} – ${+r[6]} ${MONTHS_G[+r[5] - 1]} ${r[4]}`
}

/**
 * only: 'month' — только сетка месяцев (шапка Проверки цен: «Матрица: <месяц>» — месяц проверки и его матрица);
 *       'days'  — только «Свои даты» (у «Обновить iiko»: за какие даты загрузить, больше ничего не меняет).
 * compact — маленькая кнопка; prefix — подпись перед значением; title — подсказка кнопки. city — не используется (совместимость).
 */
export default function PeriodPicker({ periods, value, onChange, only, compact, prefix, title, applyLabel = 'Показать', fixedLabel, alignLeft, matrixPick, onPickMatrix }: {
  periods: PeriodMeta[]; value: string; onChange: (period: string) => void; city?: string | null
  only?: 'month' | 'days'; compact?: boolean; prefix?: string; title?: string; applyLabel?: string
  /** постоянная надпись кнопки вместо выбранного периода (шапка Проверки цен: «Загрузки (матрицы)») */
  fixedLabel?: string
  /** окно календаря открывается вправо от кнопки (кнопка у левого края, как в «Сохранении матрицы») */
  alignLeft?: boolean
  /** Проверка цен (13.12.2026, решение заказчика): какой сохранённой матрицей проверять месяц, если за него сохранено несколько
   *  (например, «весь месяц» и «16 ноя – 30 ноя»). matrixPick — выбранный период сохранения (null — по правилу «первый день месяца»). */
  matrixPick?: string | null
  onPickMatrix?: (month: string, matrix: string | null) => void
}) {
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<'month' | 'days'>(only ?? (MONTH_RE.test(value) ? 'month' : 'days'))
  const today = ymd(new Date())
  const minYear = new Date().getFullYear() - 3 // не раньше трёх лет назад
  const vb = boundsOf(value)
  const [year, setYear] = useState(Number((vb?.a ?? today).slice(0, 4)))
  const [view, setView] = useState((vb?.a ?? today).slice(0, 7)) // месяц, показанный в календаре дней
  const [selA, setSelA] = useState<string | null>(null)
  const [selB, setSelB] = useState<string | null>(null)
  const [hover, setHover] = useState<string | null>(null)
  const [snaps, setSnaps] = useState<{ period: string; tab?: string; fixed?: boolean; fixedTargets?: string[] }[]>([])
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const h = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('mousedown', h)
    return () => document.removeEventListener('mousedown', h)
  }, [])
  // и снимки всей сети, и снимки отдельных ресторанов (tab)
  const loadSnaps = () => { if (MATRIX_SNAPSHOTS) fetchMatrixSnapshots().then((r) => setSnaps([...(r?.periods ?? []).map((x) => ({ period: x.period, fixedTargets: x.fixedTargets ?? [] })), ...(r?.tabs ?? []).map((x) => ({ period: x.period, tab: x.tab, fixed: x.fixed }))])) }
  // при открытии — календарь на выбранном периоде, свежий список зафиксированных цен
  useEffect(() => {
    if (!open) return
    const b = boundsOf(value)
    setYear(Number((b?.a ?? today).slice(0, 4))); setView((b?.a ?? today).slice(0, 7))
    setSelA(b && !MONTH_RE.test(value) ? b.a : null); setSelB(b && !MONTH_RE.test(value) ? b.b : null)
    setTab(only ?? (MONTH_RE.test(value) ? 'month' : 'days'))
    loadSnaps()
  }, [open]) // eslint-disable-line react-hooks/exhaustive-deps

  const loaded = useMemo(() => new Map(periods.filter((p) => MONTH_RE.test(p.period)).map((p) => [p.period, p])), [periods])
  // месяц с зафиксированной матрицей: город целиком (fixedTargets) или отдельный ресторан за этот месяц
  // замок на месяце: сохранённая матрица действует на месяц — снимок самого месяца или своих дат, захватывающих его 1-е число
  const fixedIn = (month: string) => snaps.some((x) => { const b = boundsOf(x.period); return !!b && b.a <= `${month}-01` && `${month}-01` <= b.b && (x.tab ? x.fixed : (x.fixedTargets?.length ?? 0) > 0) })

  // что сохранено в «Сохранении матрицы» и задевает этот месяц — для подсказки при наведении (4.12.2026, решение заказчика:
  // «при наведении показывать, за какое время сохранена матрица», например «1 дек – 4 дек 2026 · Алматы»)
  const savedIn = (month: string): string[] => {
    const a = `${month}-01`, b = `${month}-${pad(lastDay(+month.slice(0, 4), +month.slice(5, 7)))}`
    const CITY: Record<string, string> = { almaty: 'Алматы', astana: 'Астана' }
    return snaps
      .filter((x) => { const s = boundsOf(x.period); return !!s && s.a <= b && s.b >= a && (x.tab ? x.fixed : (x.fixedTargets?.length ?? 0) > 0) })
      .sort((x, y) => x.period.localeCompare(y.period))
      .map((x) => `${MONTH_RE.test(x.period) ? 'весь месяц' : periodTitle(x.period)} · ${x.tab ? x.tab : (x.fixedTargets ?? []).map((c) => CITY[c] ?? c).join(', ')}`)
  }
  const [hoverMonth, setHoverMonth] = useState<string | null>(null)
  // Варианты матрицы ГОРОДА для месяца: первый — «по правилу» (как на сервере, pickSnapshot: сохранение ровно за месяц, иначе
  // покрывающее 1-е число с самым поздним началом; нет — общая матрица), дальше — остальные сохранения города, задевающие месяц.
  // Значение — период сохранения (null — по правилу). Сохранения отдельных ресторанов действуют по правилу, их тут не выбирают.
  const matrixOptions = (month: string): { value: string | null; label: string }[] => {
    const a = `${month}-01`, b = `${month}-${pad(lastDay(+month.slice(0, 4), +month.slice(5, 7)))}`
    const CITY: Record<string, string> = { almaty: 'Алматы', astana: 'Астана' }
    const city = snaps.filter((x) => !x.tab).map((x) => ({ p: x.period, s: boundsOf(x.period)!, who: (x.fixedTargets ?? []).map((c) => CITY[c] ?? c) })).filter((x) => !!x.s)
    const def = city.find((x) => x.p === month)
      ?? city.filter((x) => x.s.a <= a && a <= x.s.b).sort((x, y) => y.s.a.localeCompare(x.s.a) || y.s.b.localeCompare(x.s.b))[0]
    const name = (x: { p: string; who: string[] }) => `${MONTH_RE.test(x.p) ? 'весь месяц' : periodTitle(x.p)}${x.who.length ? ` · ${x.who.join(', ')}` : ''}`
    const out: { value: string | null; label: string }[] = [{ value: null, label: def ? name(def) : 'общая матрица (текущие цены)' }]
    for (const x of city.filter((x) => x.s.a <= b && x.s.b >= a && x.who.length > 0 && x.p !== def?.p).sort((x, y) => x.p.localeCompare(y.p))) out.push({ value: x.p, label: name(x) })
    return out
  }
  useEffect(() => { setHoverMonth(null) }, [open, year]) // закрыли/открыли или сменили год — снова легенда, а не карточка прошлого месяца
  // с выбором матрицы карточка без наведения показывает выбранный месяц — варианты матрицы есть только у него (наведение на другие
  // месяцы показывает их сведения, а уходя с сетки, карточка возвращается к выбранному)
  const cardMonth = hoverMonth ?? (onPickMatrix && MONTH_RE.test(value) && value.startsWith(`${year}-`) ? value : null)

  const pick = (p: string) => { onChange(p); setOpen(false) }
  // календарь дней
  const vy = +view.slice(0, 4), vm = +view.slice(5, 7)
  const firstDow = (new Date(vy, vm - 1, 1).getDay() + 6) % 7 // 0 — понедельник
  const cells: (string | null)[] = [...Array(firstDow).fill(null), ...Array.from({ length: lastDay(vy, vm) }, (_, i) => `${view}-${pad(i + 1)}`)]
  const shiftView = (d: number) => { let y = vy, m = vm + d; if (m < 1) { m = 12; y-- } if (m > 12) { m = 1; y++ } setView(`${y}-${pad(m)}`) }
  // Даты выбираются двумя кликами (первый — начало, второй — конец) и применяются кнопкой внизу (у дат загрузки iiko — «ОК»;
  // 3.12.2026 по просьбе заказчика вернули подтверждение вместо мгновенного применения). Клик мимо — закрыть без изменений.
  const clickDay = (d: string) => {
    if (!selA || selB) { setSelA(d); setSelB(null); return }
    const a = d < selA ? d : selA, b = d < selA ? selA : d
    setSelA(a); setSelB(b)
  }
  const endB = selB ?? (selA && hover && hover >= selA ? hover : null)
  const inSel = (d: string) => !!selA && d >= selA && d <= (endB ?? selA)
  const draft = selA ? keyOf(selA, selB ?? selA) : null
  // быстрые отрезки
  const now = new Date(); const dow = (now.getDay() + 6) % 7
  const monday = (back: number) => { const d = new Date(now); d.setDate(d.getDate() - dow - back * 7); return d }
  const plus = (d: Date, n: number) => { const x = new Date(d); x.setDate(x.getDate() + n); return x }
  const thisMonth = today.slice(0, 7)
  const prevMonth = (() => { const d = new Date(now.getFullYear(), now.getMonth() - 1, 1); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}` })()
  const quick: [string, string][] = [
    ['Эта неделя', keyOf(ymd(monday(0)), today)],
    ['Прошлая неделя', keyOf(ymd(monday(1)), ymd(plus(monday(1), 6)))],
    ['Этот месяц', thisMonth],
    ['Прошлый месяц', prevMonth],
  ]


  const label = MONTH_RE.test(value) || RANGE_RE.test(value) ? periodTitle(value) : (periods.find((p) => p.period === value)?.periodLabel ?? value)
  const tabBtn = (k: 'month' | 'days', t: string) => (
    <button onClick={() => setTab(k)} className={`flex-1 rounded-md py-1.5 text-xs font-medium ${tab === k ? 'bg-ink-700 text-fg-50' : 'text-fg-400 hover:text-fg-200'}`}>{t}</button>
  )

  return (
    <div className="relative" ref={ref}>
      <button onClick={() => setOpen((o) => !o)} title={title}
        className={`btn h-10 justify-between border border-ink-600 bg-ink-900/60 text-fg-100 hover:border-ink-500 ${compact ? 'shrink-0 gap-1 whitespace-nowrap px-2 text-xs' : prefix || fixedLabel ? 'shrink-0 gap-2 whitespace-nowrap px-3 text-sm' : 'w-[200px] px-3 text-sm'}`}>
        <span className="flex min-w-0 items-center gap-1.5">
          <IClock className="shrink-0 text-brand-300" width={14} height={14} />
          <span className="truncate">{fixedLabel ?? <>{prefix && <span className="text-fg-500">{prefix} </span>}{compact ? shortTitle(value) : label}</>}</span>
        </span>
        <IChevron className={`shrink-0 text-fg-500 transition-transform ${open ? 'rotate-90' : ''}`} width={13} height={13} />
      </button>

      {open && (
        <div className={`animate-scale-in absolute ${alignLeft ? 'left-0 origin-top-left' : 'right-0 origin-top-right'} z-30 mt-2 w-[330px] max-w-[calc(100vw-24px)] overflow-hidden rounded-xl border border-ink-700 bg-ink-850 shadow-card`}>
          {only ? <div className="border-b border-ink-700/60 px-3 py-2 text-xs font-semibold text-fg-400">{only === 'month' ? 'Месяц проверки и его матрица' : 'Даты загрузки из iiko'}</div>
            : <div className="flex gap-1 border-b border-ink-700/60 p-2">{tabBtn('month', 'Месяц')}{tabBtn('days', 'Свои даты')}</div>}

          {tab === 'month' ? (
            <div className="p-3">
              <div className="mb-2 flex items-center justify-between">
                <button onClick={() => setYear((y) => y - 1)} disabled={year <= minYear} className="grid h-7 w-7 place-items-center rounded-md text-fg-400 hover:bg-ink-800 disabled:opacity-30" aria-label="Прошлый год"><IChevron className="rotate-180" width={14} height={14} /></button>
                <span className="text-sm font-semibold text-fg-100">{year}</span>
                <button onClick={() => setYear((y) => y + 1)} disabled={year >= +today.slice(0, 4)} className="grid h-7 w-7 place-items-center rounded-md text-fg-400 hover:bg-ink-800 disabled:opacity-30" aria-label="Следующий год"><IChevron width={14} height={14} /></button>
              </div>
              <div className="grid grid-cols-3 gap-1.5">
                {MONTHS_S.map((n, i) => {
                  const k = `${year}-${pad(i + 1)}`
                  const future = k > thisMonth, on = value === k, isLoaded = loaded.has(k), isFixed = fixedIn(k)
                  return (
                    <button key={k} disabled={future} onClick={() => {
                      // месяц с несколькими сохранёнными матрицами: выбрали — окно остаётся открытым, внизу сразу видно выбор матрицы
                      if (onPickMatrix && MATRIX_SNAPSHOTS && matrixOptions(k).length > 1) { onChange(k); setHoverMonth(null) } else pick(k)
                    }} onMouseEnter={() => setHoverMonth(k)} onMouseLeave={() => setHoverMonth((h) => (h === k ? null : h))}
                      className={`relative flex h-11 flex-col items-center justify-center rounded-lg border text-sm transition-colors disabled:cursor-default disabled:opacity-30 ${on ? 'border-brand-400 bg-brand-500/20 text-fg-50' : 'border-ink-700 text-fg-200 hover:border-ink-500 hover:bg-ink-800'}`}>
                      <span>{n}</span>
                      <span className="mt-1 flex h-3 items-center justify-center gap-1 leading-none">
                        {isLoaded && <span className="h-2 w-2 shrink-0 rounded-full bg-good" />}
                        {isFixed && <span className="inline-flex h-3 w-3 shrink-0 items-center justify-center rounded-full bg-warn text-[rgb(var(--ink-850))]"><ILock className="block" width={8} height={8} strokeWidth={2.8} /></span>}
                      </span>
                    </button>
                  )
                })}
              </div>
              {cardMonth ? (() => {
                const hoverMonth = cardMonth
                const saved = MATRIX_SNAPSHOTS ? savedIn(hoverMonth) : []
                // варианты — только у выбранного месяца (у наведённого другого — сведения, как раньше)
                const opts = MATRIX_SNAPSHOTS && onPickMatrix && hoverMonth === value ? matrixOptions(hoverMonth) : []
                const chosen = opts.some((o) => o.value === (matrixPick ?? null)) ? (matrixPick ?? null) : null
                return (
                  <div className="mt-2 rounded-lg border border-ink-700 bg-ink-900/70 px-2.5 py-2 text-[11px] leading-snug text-fg-400">
                    <div className="font-semibold text-fg-100">{MONTHS[+hoverMonth.slice(5, 7) - 1]} {hoverMonth.slice(0, 4)}</div>
                    <div>{loaded.has(hoverMonth) ? 'Данные из iiko загружены' : 'Данные из iiko ещё не загружены'}</div>
                    {opts.length > 1 ? (
                      <div className="mt-1">
                        <div className="text-warn">Проверять по матрице:</div>
                        {opts.map((o) => {
                          const on = chosen === o.value
                          return (
                            <button key={o.value ?? 'auto'} onClick={() => { onPickMatrix!(hoverMonth, o.value); setOpen(false) }}
                              className={`mt-1 flex w-full items-center gap-2 rounded-md border px-2 py-1.5 text-left text-[12px] ${on ? 'border-brand-400 bg-brand-500/20 text-fg-50' : 'border-ink-700 text-fg-200 hover:border-ink-500 hover:bg-ink-800'}`}>
                              <span className={`grid h-3.5 w-3.5 shrink-0 place-items-center rounded-full border ${on ? 'border-brand-400' : 'border-ink-500'}`}>{on && <span className="h-1.5 w-1.5 rounded-full bg-brand-400" />}</span>
                              <span className="min-w-0">{o.label}</span>
                            </button>
                          )
                        })}
                      </div>
                    ) : MATRIX_SNAPSHOTS && (saved.length
                      ? <div className="mt-0.5"><span className="text-warn">Матрица сохранена:</span>{saved.map((s) => <div key={s} className="text-fg-200">{s}</div>)}</div>
                      : <div>Матрица не сохранена — цены из общей матрицы</div>)}
                  </div>
                )
              })() : (
                <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-fg-500">
                  <span className="flex items-center gap-1"><span className="h-2 w-2 shrink-0 rounded-full bg-good" />данные из iiko загружены</span>
                  {MATRIX_SNAPSHOTS && <span className="flex items-center gap-1"><span className="inline-flex h-3 w-3 shrink-0 items-center justify-center rounded-full bg-warn text-[rgb(var(--ink-850))]"><ILock className="block" width={8} height={8} strokeWidth={2.8} /></span>матрица записана</span>}
                </div>
              )}
            </div>
          ) : (
            <div className="p-3">
              <div className="mb-2 flex items-center justify-between">
                <button onClick={() => shiftView(-1)} disabled={vy <= minYear && vm === 1} className="grid h-7 w-7 place-items-center rounded-md text-fg-400 hover:bg-ink-800 disabled:opacity-30" aria-label="Прошлый месяц"><IChevron className="rotate-180" width={14} height={14} /></button>
                <span className="text-sm font-semibold text-fg-100">{MONTHS[vm - 1]} {vy}</span>
                <button onClick={() => shiftView(1)} disabled={view >= thisMonth} className="grid h-7 w-7 place-items-center rounded-md text-fg-400 hover:bg-ink-800 disabled:opacity-30" aria-label="Следующий месяц"><IChevron width={14} height={14} /></button>
              </div>
              <div className="grid grid-cols-7 text-center text-[11px] text-fg-500">{['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'].map((d) => <span key={d} className="py-1">{d}</span>)}</div>
              <div className="grid grid-cols-7 gap-y-0.5" onMouseLeave={() => setHover(null)}>
                {cells.map((d, i) => {
                  if (!d) return <span key={'e' + i} />
                  const future = d > today, sel = inSel(d), edge = d === selA || d === (endB ?? selA)
                  return (
                    <button key={d} disabled={future} onClick={() => clickDay(d)} onMouseEnter={() => setHover(d)}
                      className={`h-8 text-xs transition-colors disabled:opacity-25 ${edge ? 'rounded-md bg-brand-500 font-semibold text-white' : sel ? 'bg-brand-500/20 text-fg-50' : 'rounded-md text-fg-200 hover:bg-ink-800'} ${!loaded.has(d.slice(0, 7)) && !sel ? 'text-fg-500' : ''}`}>
                      {+d.slice(8)}
                    </button>
                  )
                })}
              </div>
              <div className="mt-3 text-[11px] font-medium text-fg-500">Быстрый выбор</div>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {quick.map(([t, k]) => <button key={t} onClick={() => pick(k)} className={`rounded-full border px-2.5 py-1 text-[11px] ${value === k ? 'border-brand-400 bg-brand-500/20 text-fg-50' : 'border-ink-600 text-fg-300 hover:border-ink-500'}`}>{t}</button>)}
              </div>
              {/* две кнопки без дат (3.12.2026, решение заказчика): «Отменить» — закрыть без изменений, «ОК»/applyLabel — применить */}
              <div className="mt-2 grid grid-cols-2 gap-2">
                <button onClick={() => setOpen(false)} className="btn h-9 justify-center border border-ink-600 text-xs text-fg-300 hover:border-ink-500 hover:text-fg-100">Отменить</button>
                <button onClick={() => draft && pick(draft)} disabled={!draft} title={draft ? periodTitle(draft) : 'Нажмите первый и последний день'}
                  className="btn h-9 justify-center bg-brand-500 text-xs font-medium text-white hover:bg-brand-600 disabled:opacity-50">{applyLabel}</button>
              </div>
            </div>
          )}

        </div>
      )}
    </div>
  )
}
