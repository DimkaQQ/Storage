import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts'
import { computeRows, parseDataset, EMPTY_MATCHING, money, signedMoney, pct } from '../lib/data'
import { fetchDataset, fetchMatching } from '../lib/api'
import { useEdits } from '../lib/edits'
import { Granularity, PeriodRows, Position, Series, addDays, bucketOf, buildPositions, pickPeriods, periodSpan, productsIn, summarizeSeries, trendOf, FLAT_EPS } from '../lib/dynamics'
import UpdateProgress from '../components/UpdateProgress'
import MultiSelectFilter from '../components/MultiSelectFilter'
import { ChartTip, C, SERIES } from '../components/charts'
import { Section, EmptyHint, InfoTip } from '../components/ui'
import { ISearch, ISort, IChevron, ISync, ICheck, IClose, IDownload, IArrowUp, IArrowDown } from '../components/icons'
import { periodTitle } from '../components/PeriodPicker'
import PositionDrill from '../components/PositionDrill'
import DynamicsPeriodPicker, { snapRange, rangeTitle } from '../components/DynamicsPeriodPicker'

interface Loaded { period: string; data: any; matching: any }

const GRAN: { id: Granularity; label: string }[] = [{ id: 'day', label: 'По дням' }, { id: 'week', label: 'По неделям' }, { id: 'month', label: 'По месяцам' }, { id: 'quarter', label: 'По кварталам' }, { id: 'halfyear', label: 'По полугодиям' }, { id: 'year', label: 'По годам' }]

/** Выбор позиции: поле с подсказками (без родного списка браузера — он рисуется по-разному и ломает ровность). */
function ProductPicker({ value, onChange, options }: { value: string; onChange: (v: string) => void; options: { name: string; count: number }[] }) {
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const close = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [])
  const needle = (open ? q : value).trim().toLowerCase()
  const list = useMemo(() => (needle ? options.filter((o) => o.name.toLowerCase().includes(needle)) : options).slice(0, 60), [options, needle])
  return (
    <div className="relative text-xs font-medium text-fg-400" ref={ref}>
      Позиция
      <div className="relative mt-1.5">
        <input
          value={open ? q : value}
          onFocus={() => { setQ(''); setOpen(true) }}
          onChange={(e) => { setQ(e.target.value); setOpen(true); const exact = options.find((o) => o.name.toLowerCase() === e.target.value.trim().toLowerCase()); if (exact) onChange(exact.name) }}
          onKeyDown={(e) => { if (e.key === 'Enter' && list[0]) { onChange(list[0].name); setOpen(false); (e.target as HTMLInputElement).blur() } }}
          placeholder="Начните вводить название…"
          className="block h-10 w-full rounded-lg border border-ink-600 bg-ink-900/60 pl-3 pr-9 text-sm font-normal text-fg-100 outline-none placeholder:text-fg-600 focus:border-brand-500"
        />
        {value && <button aria-label="Очистить" onClick={() => { onChange(''); setQ(''); setOpen(false) }} className="absolute right-1 top-1 flex h-8 w-8 items-center justify-center rounded-md text-fg-500 hover:text-fg-100">×</button>}
      </div>
      {open && (
        <div className="absolute left-0 right-0 z-30 mt-1.5 max-h-72 overflow-auto rounded-xl border border-ink-700 bg-ink-850 py-1 shadow-card">
          {list.length === 0 && <div className="px-3 py-2 text-sm font-normal text-fg-500">Ничего не найдено</div>}
          {list.map((o) => (
            <button key={o.name} onMouseDown={(e) => e.preventDefault()} onClick={() => { onChange(o.name); setOpen(false) }} className={`flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm font-normal hover:bg-ink-800 ${o.name === value ? 'text-brand-300' : 'text-fg-200'}`}>
              <span className="truncate">{o.name}</span><span className="shrink-0 text-xs text-fg-500">{o.count}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

/**
 * «Динамика цен по позициям»: как менялась закупочная цена выбранной позиции по загруженным периодам, с плановой ценой
 * матрицы того же периода, изменением к предыдущей точке и сравнением ресторанов. Подневная/понедельная детализация
 * настоящая только там, где данные загружены по дням/неделям (Обновление → загрузка за период); месячные данные
 * показываются одной точкой на месяц, в колонке «Данные за» видно, за какие даты точка на самом деле.
 */
export default function PriceDynamics({ active = true }: { active?: boolean }) {
  const { edits, periods, restaurants, venueLabel, status, dataVersion, updateAll, updateStep, syncing } = useEdits()
  const manual = !!status?.manualLinks
  const allPeriods = useMemo(() => periods.map((p) => p.period), [periods])
  const latestEnd = useMemo(() => allPeriods.reduce((m, p) => { const e = periodSpan(p).end; return e > m ? e : m }, ''), [allPeriods])

  const [to, setTo] = useState('')
  const [from, setFrom] = useState('')
  const [gran, setGran] = useState<Granularity>('month')
  const [showChart, setShowChart] = useState(false) // график есть, но по умолчанию выключен — основной вид это таблица «рестораны × даты»
  const [scope, setScope] = useState<Set<string>>(new Set())
  const [product, setProduct] = useState('')
  const [scrollTick, setScrollTick] = useState(0)
  const [selKey, setSelKey] = useState('') // позиция, по строке которой открыли подробности
  // окно таблицы занимает ровно остаток экрана под плитками и фильтрами — тогда прокручивается только таблица, а не <main>
  // (иначе плитки и фильтры уезжали бы вверх, как раньше); пересчёт при изменении окна и того, что над таблицей
  const tableBoxRef = useRef<HTMLDivElement>(null)
  const [boxH, setBoxH] = useState<number | null>(null)
  // ширина видимой части таблицы: раскрытая строка (поставки) держится в ней и не уезжает при боковой прокрутке
  const [boxW, setBoxW] = useState<number | null>(null)
  const fitRef = useRef(() => {})
  fitRef.current = () => {
    const el = tableBoxRef.current
    const main = el?.closest('main')
    // страница скрыта (другая вкладка, display:none) или ещё не разложена — ничего не мерим
    if (!el || !main || el.getClientRects().length === 0) return
    // «График по товару» открыт — он сам должен прокручивать страницу, окно таблицы не трогаем
    if (product) return
    const mainRect = main.getBoundingClientRect()
    const top = el.getBoundingClientRect().top - mainRect.top + main.scrollTop // верх окна в координатах содержимого <main>
    // всё, что ниже окна: «Показать ещё», подвал и нижний отступ <main> (по реальным блокам, а не scrollHeight — тот не меньше высоты экрана)
    let contentEnd = 0
    for (const c of Array.from(main.children)) if (c.getClientRects().length) contentEnd = Math.max(contentEnd, c.getBoundingClientRect().bottom - mainRect.top + main.scrollTop)
    const below = contentEnd + (parseFloat(getComputedStyle(main).paddingBottom) || 0) - (top + el.offsetHeight)
    const h = Math.max(320, Math.floor(main.clientHeight - top - below))
    setBoxH((prev) => (prev === h ? prev : h))
  }
  useEffect(() => { fitRef.current() }) // после каждой отрисовки (подсказки над таблицей появляются/исчезают)
  useEffect(() => {
    const fit = () => fitRef.current()
    window.addEventListener('resize', fit)
    const main = document.querySelector('main')
    if (!main || typeof ResizeObserver === 'undefined') return () => window.removeEventListener('resize', fit)
    // следим за всем, что лежит в <main> (плашки приложения над страницей, сама страница): их высота сдвигает окно таблицы
    const ro = new ResizeObserver(fit)
    const watch = () => { ro.disconnect(); ro.observe(main); for (const c of Array.from(main.children)) ro.observe(c) }
    watch()
    const mo = new MutationObserver(() => { watch(); fit() })
    mo.observe(main, { childList: true })
    return () => { window.removeEventListener('resize', fit); ro.disconnect(); mo.disconnect() }
  }, [])
  const [openKey, setOpenKey] = useState('') // раскрытая строка таблицы: все поставки по датам (PositionDrill)
  const [q, setQ] = useState('')
  const [supSel, setSupSel] = useState<Set<string>>(new Set())
  const [prodSel, setProdSel] = useState<Set<string>>(new Set()) // фильтр «Товары» (8.12.2026, как «Поставщики»)
  const [trend, setTrend] = useState<'all' | 'up' | 'down' | 'flat' | 'single' | 'stale'>('all')
  // сортировка — кликом по заголовку колонки, как в «Проверке цен» (5.12.2026: выпадающий «Сортировать» был непонятен); по умолчанию — Δ, сильнее выросшие сверху
  const [sort, setSort] = useState<{ key: 'step' | 'rest' | 'product'; dir: 1 | -1 }>({ key: 'step', dir: -1 })
  const toggleSort = (key: 'step' | 'rest' | 'product') => setSort((s) => (s.key === key ? { key, dir: s.dir === 1 ? -1 : 1 } : { key, dir: key === 'step' ? -1 : 1 }))
  const [limit, setLimit] = useState(100)
  // ширина колонок «Позиция» и «Точка» — тянется мышкой за правый край заголовка (8.12.2026, как в «Проверке цен»); запоминается в браузере,
  // двойной клик по краю — вернуть как было
  const [nameW, setNameW] = useState(() => readDynCols()[0])
  const [restW, setRestW] = useState(() => readDynCols()[1])
  const startColResize = (which: 0 | 1, e: React.PointerEvent) => {
    e.preventDefault(); e.stopPropagation()
    const x0 = e.clientX, w0 = which ? restW : nameW, min = DYN_COL_MIN[which]
    let last = w0
    const move = (ev: PointerEvent) => { last = Math.min(600, Math.max(min, Math.round(w0 + ev.clientX - x0))); (which ? setRestW : setNameW)(last) }
    const up = () => {
      window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up)
      document.body.style.cursor = ''; document.body.style.userSelect = ''
      try { localStorage.setItem(DYN_COLS_KEY, JSON.stringify(which ? [nameW, last] : [last, restW])) } catch { /* не запомнится — не страшно */ }
    }
    document.body.style.cursor = 'col-resize'; document.body.style.userSelect = 'none'
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up)
  }
  const resetColW = () => { setNameW(DYN_COL_DEFAULT[0]); setRestW(DYN_COL_DEFAULT[1]); try { localStorage.removeItem(DYN_COLS_KEY) } catch { /* ignore */ } }
  const colResizer = (which: 0 | 1) => (
    <span onPointerDown={(e) => startColResize(which, e)} onDoubleClick={(e) => { e.stopPropagation(); resetColW() }} onClick={(e) => e.stopPropagation()}
      title="Потяните, чтобы изменить ширину колонки. Двойной клик — вернуть как было"
      className="group/rs absolute -right-1.5 top-0 z-[3] flex h-full w-3 cursor-col-resize touch-none items-center justify-center">
      <span className="h-1/2 w-px rounded bg-fg-600/60 transition-all group-hover/rs:h-full group-hover/rs:w-0.5 group-hover/rs:bg-brand-400" />
    </span>
  )
  const detailRef = useRef<HTMLDivElement>(null)
  const [loaded, setLoaded] = useState<Loaded[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const cache = useRef(new Map<string, Loaded>())
  // Страница остаётся смонтированной, пока открыта другая: после «Обновить» или фиксации цен данные на сервере меняются, и кэш периодов
  // устаревает. Версия данных (dataVersion) и время последней загрузки (status.lastSync) меняются ровно тогда — тогда кэш сбрасывается и,
  // когда страница открыта, периоды загружаются заново. Если ничего не менялось, возвращение на вкладку ничего не грузит.
  const [reload, setReload] = useState(0)
  const ver = status ? `${dataVersion}|${status.lastSync ?? ''}` : '' // пока статус не пришёл — версии нет
  const verSeen = useRef<string | null>(null)
  useEffect(() => {
    if (!ver || !active) return
    if (verSeen.current === null) { verSeen.current = ver; return } // первая версия — это не изменение
    if (verSeen.current !== ver) { verSeen.current = ver; cache.current.clear(); setReload((n) => n + 1) }
  }, [active, ver])

  // окно по умолчанию — последние ~3 месяца, но целыми загруженными периодами: начало сдвигаем к началу самого раннего периода,
  // который попадает в окно (иначе месяц обрезается и показывается предупреждение «период шире выбранных дат»).
  // Пока человек сам не менял даты, окно пересчитывается при каждом изменении списка периодов.
  const autoWindow = useRef(true)
  useEffect(() => {
    if (!latestEnd || !autoWindow.current) return
    const cut = addDays(latestEnd, -89)
    const starts = allPeriods.filter((p) => periodSpan(p).end >= cut).map((p) => periodSpan(p).start).sort()
    // целыми месяцами — как показывает кнопка периода («Месяцы: Сен – Ноя 2026»)
    const w = snapRange(starts[0] && starts[0] < cut ? starts[0] : cut, latestEnd, 'month')
    setGran('month'); setTo(w.to); setFrom(w.from)
  }, [latestEnd, allPeriods])
  const [pickedDates, setPickedDates] = useState(false) // даты выбраны руками (не пресетом и не окном по умолчанию) — только тогда предупреждаем о незагруженных месяцах
  // byHand=false — кнопка «Показать «по …»» под таблицей: даты меняются вместе с детализацией, но человек их сам не выбирал (без предупреждения о пропусках)
  const userRange = (v: { gran: Granularity; from: string; to: string }, byHand = true) => { autoWindow.current = false; if (byHand) setPickedDates(true); setGran(v.gran); setFrom(v.from); setTo(v.to) }
  const loadedSpans = useMemo(() => allPeriods.map((p) => { const s = periodSpan(p); return [s.start, s.end] as [string, string] }), [allPeriods])

  // «Обновить iiko» грузит ровно выбранный период динамики (полугодие — все 6 месяцев), конец — не позже сегодня, не больше 60 месяцев
  // (последних; 8.12.2026 — было 12, из-за этого «с 2023 по 2026» молча грузился только последний год). Отдельного «Периода загрузки»
  // здесь нет (решение заказчика 2 декабря 2026). Больше 12 месяцев — сначала спрашиваем: каждый месяц iiko отдаёт около минуты.
  const LOAD_MAX = 60
  const loadKey = useMemo(() => {
    if (!from || !to) return ''
    const t = new Date(), today = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`
    const end = to < today ? to : today
    let start = from
    const ey = +end.slice(0, 4), em = +end.slice(5, 7)
    const firstAllowed = (() => { const k = ey * 12 + em - LOAD_MAX; return `${Math.floor(k / 12)}-${String((k % 12) + 1).padStart(2, '0')}-01` })()
    if (start < firstAllowed) start = firstAllowed
    return start <= end ? `${start}..${end}` : ''
  }, [from, to])
  const [updMsg, setUpdMsg] = useState<{ ok: boolean; message: string } | null>(null)
  const updBusy = useRef(false)
  // после загрузки данные меняются (dataVersion) — кэш периодов сбрасывается и динамика пересчитывается сама
  const loadMonths = useMemo(() => { const m = /^(\d{4})-(\d{2})-\d{2}\.\.(\d{4})-(\d{2})-\d{2}$/.exec(loadKey); return m ? (+m[3] * 12 + +m[4]) - (+m[1] * 12 + +m[2]) + 1 : 0 }, [loadKey])
  const runUpdate = async () => {
    if (updBusy.current) return
    if (loadMonths > 12 && !window.confirm(`Загрузить из iiko ${loadMonths} мес. (${periodTitle(loadKey)})?\n\nКаждый месяц iiko отдаёт примерно за минуту — всего около ${loadMonths} мин. Сначала грузятся свежие месяцы; загрузку можно отменить кнопкой «Отменить» под «Обновить iiko», уже загруженное останется.`)) return
    updBusy.current = true; setUpdMsg(null)
    try { setUpdMsg(loadKey ? await updateAll(null, loadKey, LOAD_MAX) : { ok: false, message: 'Выбранный период ещё не наступил — загружать нечего' }) } finally { updBusy.current = false }
  }

  const chosen = useMemo(() => (from && to && from <= to ? pickPeriods(allPeriods, from, to) : []), [allPeriods, from, to])

  useEffect(() => {
    let dead = false
    if (!chosen.length) { setLoaded([]); setLoading(false); setError(null); return }
    // всё уже в кэше — показываем сразу, без «загрузки»
    const cached = chosen.map((p) => cache.current.get(p))
    if (cached.every(Boolean)) { setLoaded(cached as Loaded[]); setLoading(false); setError(null); return }
    setLoading(true); setError(null)
    ;(async () => {
      const out: Loaded[] = []
      let failed = 0
      for (const p of chosen) {
        try { // сбой одного периода не должен обрывать загрузку остальных
          let hit = cache.current.get(p)
          if (!hit) {
            const [data, matching] = await Promise.all([fetchDataset(p), fetchMatching(p)])
            if (!data || !data.restaurants) { failed++; continue }
            hit = { period: p, data, matching }
            if (!dead) cache.current.set(p, hit) // отменённая загрузка не должна класть в кэш устаревшие данные
          }
          out.push(hit)
        } catch { failed++ }
      }
      if (dead) return
      setLoaded(out); setLoading(false)
      if (failed) setError(`Не удалось загрузить периодов: ${failed}`)
    })()
    return () => { dead = true }
  }, [chosen, reload])

  // строки сверки по каждому периоду: те же связи, привязки и план-цены, что в «Проверке цен», но для СВОЕГО периода
  const parsedList = useMemo(() => loaded.map((l) => ({ l, parsed: parseDataset(l.data, undefined, { withProduce: true }) })), [loaded])
  const periodRows: PeriodRows[] = useMemo(() => parsedList.map(({ l, parsed }) => (
    { period: l.period, rows: computeRows(parsed.base, edits, l.matching ?? EMPTY_MATCHING, parsed.restaurants, manual) }
  )), [parsedList, edits, manual])

  const products = useMemo(() => productsIn(periodRows), [periodRows])
  // точки сгруппированы по городам: Астана и Алматы отдельными блоками, в каждом можно выбрать город целиком или любую точку
  const cityOf = useMemo(() => {
    const m = new Map<string, string>()
    for (const r of restaurants) if (r.city) m.set(r.name, r.city)
    for (const d of periodRows) for (const r of d.rows) if (r.city && !m.has(r.restaurant)) m.set(r.restaurant, r.city)
    return m
  }, [restaurants, periodRows])
  const restaurantNames = useMemo(() => {
    const seen = new Set<string>()
    for (const d of periodRows) for (const r of d.rows) seen.add(r.restaurant)
    for (const r of restaurants) seen.add(r.name)
    return [...seen].sort((a, b) => venueLabel(a).localeCompare(venueLabel(b), 'ru'))
  }, [periodRows, restaurants, venueLabel])

  // ---- «все позиции сразу» (основной вид, как в «Проверке цен»): цена по группам периодов, изменение к предыдущей, влияние в ₸ ----
  // window: поставки по дням вне выбранных дат не считаются (у месяцев без раскладки по дням период берётся целиком, как раньше)
  const built = useMemo(() => buildPositions(periodRows, scope, gran, from && to ? { from, to } : undefined), [periodRows, scope, gran, from, to])
  const supplierOptions = useMemo(() => [...new Set(built.positions.map((p) => p.supplier))].sort((a, b) => a.localeCompare(b, 'ru')).map((x) => ({ key: x, label: x })), [built])
  // выбранные поставщики, которых нет в текущей выборке (сменили точки/даты), не стираем из выбора, но и не фильтруем по ним
  const activeSup = useMemo(() => { const ok = new Set(supplierOptions.map((o) => o.key)); return new Set([...supSel].filter((x) => ok.has(x))) }, [supSel, supplierOptions])
  // товары — из позиций выбранных поставщиков (выбрали поставщика — в списке только его товары)
  const productOptions = useMemo(() => [...new Set(built.positions.filter((p) => !activeSup.size || activeSup.has(p.supplier)).map((p) => p.product))].sort((a, b) => a.localeCompare(b, 'ru')).map((x) => ({ key: x, label: x })), [built, activeSup])
  const activeProd = useMemo(() => { const ok = new Set(productOptions.map((o) => o.key)); return new Set([...prodSel].filter((x) => ok.has(x))) }, [prodSel, productOptions])
  const base = useMemo(() => {
    const n = q.trim().toLowerCase()
    return built.positions.filter((p) => (!n || `${p.product} ${p.supplier} ${venueLabel(p.restaurant)}`.toLowerCase().includes(n)) && (!activeSup.size || activeSup.has(p.supplier)) && (!activeProd.size || activeProd.has(p.product)))
  }, [built, q, activeSup, activeProd, venueLabel])
  const counts = useMemo(() => {
    const c = { up: 0, down: 0, flat: 0, single: 0, stale: 0, upSum: 0, downSum: 0 }
    for (const p of base) { const t = trendOf(p); c[t]++; if (p.impact != null && t === 'up') c.upSum += p.impact; if (p.impact != null && t === 'down') c.downSum += p.impact }
    return c
  }, [base])
  const visible = useMemo(() => {
    const list = base.filter((p) => trend === 'all' || trendOf(p) === trend)
    const d = sort.dir
    const cmp = (a: Position, b: Position): number => {
      if (sort.key === 'step') {
        if (a.stepPct == null || b.stepPct == null) return a.stepPct == null ? (b.stepPct == null ? 0 : 1) : -1 // без Δ — всегда в конце
        return d * (a.stepPct - b.stepPct)
      }
      if (sort.key === 'rest') return d * (venueLabel(a.restaurant).localeCompare(venueLabel(b.restaurant), 'ru') || a.product.localeCompare(b.product, 'ru'))
      return d * a.product.localeCompare(b.product, 'ru')
    }
    return [...list].sort((a, b) => cmp(a, b) || a.product.localeCompare(b.product, 'ru'))
  }, [base, trend, sort, venueLabel])
  const restaurantOptions = useMemo(() => {
    const hasCity = restaurantNames.some((n) => cityOf.get(n))
    const rank = (c?: string) => (c === 'Алматы' ? 0 : c === 'Астана' ? 1 : 2)
    return restaurantNames
      .map((n) => ({ key: n, label: venueLabel(n), group: hasCity ? cityOf.get(n) || 'Без города' : undefined }))
      .sort((a, b) => rank(a.group) - rank(b.group) || (a.group ?? '').localeCompare(b.group ?? '', 'ru') || a.label.localeCompare(b.label, 'ru'))
  }, [restaurantNames, venueLabel, cityOf])
  // Подробности открываются по ТЕМ ЖЕ позициям, что в таблице (точка + поставщик + фасовка): так цены в таблице и на графике совпадают
  // (раньше подробности склеивали разных поставщиков и фасовки одного товара в одну цену).
  const series = useMemo<Series[]>(() => {
    if (!product) return []
    const lab = new Map(built.buckets.map((b) => [b.key, b.label]))
    const ps = built.positions.filter((p) => p.product === product && (!activeSup.size || activeSup.has(p.supplier))).sort((a, b) => (a.key === selKey ? -1 : b.key === selKey ? 1 : 0) || b.lastQty - a.lastQty)
    return ps.map((p) => ({
      name: `${venueLabel(p.restaurant)} · ${p.supplier}${p.pack ? ' · ' + p.pack : ''}`,
      points: p.keys.map((k) => { const c = p.cells.get(k)!; return { key: k, label: lab.get(k) ?? k, covers: c.covers, fact: c.fact, plan: c.plan, qty: c.qty } }),
    }))
  }, [built, product, selKey, activeSup, venueLabel])
  const multi = series.length > 1
  const lines = series
  useEffect(() => { setLimit(100); if (tableBoxRef.current) tableBoxRef.current.scrollTop = 0 }, [trend, sort, q, supSel, prodSel, scope, gran, loaded])
  // все периоды сразу (4.12.2026, решение заказчика): не помещаются — таблица прокручивается вбок, «Позиция» прилипает слева
  const shownBuckets = built.buckets

  // Excel: лист «Динамика» — то, что на экране (фильтры, сортировка), но со ВСЕМИ колонками периодов; лист «Поставки по дням» —
  // каждая поставка этих позиций (дата, кол-во, сумма, цена, к прошлой поставке, к плану). Период и детализация — строкой над таблицей.
  const exportExcel = async () => {
    const XLSX = await import('xlsx')
    const gl = GRAN.find((g) => g.id === gran)?.label.toLowerCase() ?? ''
    const title = [`Динамика цен — ${rangeTitle(from, to, gran)} (${gl}). Цена — за единицу, средняя по объёму; Δ — последняя цена к предпоследней`]
    const r2 = (n: number | null | undefined) => (n == null || !isFinite(n) ? '' : Math.round(n * 100) / 100)
    const pc = (n: number | null | undefined) => (n == null || !isFinite(n) ? '' : Math.round(n * 1000) / 10)
    const head = ['Точка', 'Поставщик', 'Товар', 'Фасовка', ...built.buckets.map((b) => b.label), 'Δ, % (последний к предпоследнему)', 'Δ, ₸']
    const lines = visible.map((p) => [venueLabel(p.restaurant), p.supplier, p.product, p.pack, ...built.buckets.map((b) => r2(p.cells.get(b.key)?.fact)),
      pc(p.stepPct), r2(p.stepAbs)])
    const ws = XLSX.utils.aoa_to_sheet([title, head, ...lines])
    ws['!cols'] = [{ wch: 22 }, { wch: 24 }, { wch: 30 }, { wch: 12 }, ...built.buckets.map(() => ({ wch: 12 })), { wch: 16 }, { wch: 12 }]
    const WD = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб']
    const dHead = ['Точка', 'Поставщик', 'Товар', 'Фасовка', 'Дата', 'День недели', 'Кол-во', 'Сумма, ₸', 'Цена, ₸', 'К прошлой поставке, %']
    const dLines = visible.flatMap((p) => p.deliveries.map((d, i) => {
      const prev = i ? p.deliveries[i - 1] : null
      return [venueLabel(p.restaurant), p.supplier, p.product, p.pack, d.daily ? d.start : `${d.start} – ${d.end} (весь период)`,
        d.daily ? WD[new Date(d.start + 'T00:00:00Z').getUTCDay()] : '', r2(d.qty), r2(d.sum), r2(d.unit),
        prev ? pc(d.unit / prev.unit - 1) : '']
    }))
    const ws2 = XLSX.utils.aoa_to_sheet([title, dHead, ...dLines])
    ws2['!cols'] = [{ wch: 22 }, { wch: 24 }, { wch: 30 }, { wch: 12 }, { wch: 24 }, { wch: 6 }, { wch: 9 }, { wch: 11 }, { wch: 10 }, { wch: 12 }, { wch: 10 }, { wch: 10 }]
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, ws, 'Динамика')
    XLSX.utils.book_append_sheet(wb, ws2, 'Поставки по дням')
    const stamp = new Date().toISOString().slice(0, 10)
    XLSX.writeFile(wb, `dinamika-cen-${from}_${to}-${gran}-${stamp}.xlsx`) // как в Проверке цен: латиница, без «..» и пробелов
  }
  const openPosition = (p: Position) => { setProduct(p.product); setSelKey(p.key); setScrollTick((n) => n + 1) }
  useEffect(() => { if (scrollTick) detailRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }) }, [scrollTick])

  const chartData = useMemo(() => {
    const keys = new Map<string, any>()
    series.forEach((s, i) => { for (const p of s.points) {
      const row = keys.get(p.key) ?? { key: p.key, label: p.label }
      row['s' + i] = Math.round(p.fact * 100) / 100
      keys.set(p.key, row)
    } })
    return [...keys.values()].sort((a, b) => a.key.localeCompare(b.key))
  }, [series])
  const pivotCols = useMemo(() => {
    const m = new Map<string, string>()
    series.forEach((srs) => srs.points.forEach((pt) => m.set(pt.key, pt.label)))
    return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  }, [series])

  const blocking = loading && loaded.length === 0 // пока есть что показать, прежние данные остаются на экране, а загрузка — маленькая пометка
  useEffect(() => {
    const el = tableBoxRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => setBoxW(el.clientWidth))
    ro.observe(el); setBoxW(el.clientWidth)
    return () => ro.disconnect()
  }, [blocking, built.positions.length === 0]) // таблица появляется/исчезает — переподписываемся
  const noData = !loading && chosen.length === 0
  // месяцы выбранных дат, за которые в системе нет ни одного загруженного периода
  const missing = useMemo(() => {
    if (!pickedDates || !from || !to || from > to) return [] as string[]
    const out: string[] = []
    let y = +from.slice(0, 4), m = +from.slice(5, 7)
    // после последних загруженных данных — не «пропуск» (период в календаре берётся целыми кварталами/годами и заходит в будущее)
    const now = new Date(), thisMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
    const last = to.slice(0, 7) < thisMonth ? to.slice(0, 7) : thisMonth // будущие месяцы — не пропуск
    for (let guard = 0; guard < 60; guard++) {
      const key = `${y}-${String(m).padStart(2, '0')}`
      if (key > last) break
      const sp = periodSpan(key)
      if (!chosen.some((p) => { const c = periodSpan(p); return c.start <= sp.end && c.end >= sp.start })) out.push(key)
      m++; if (m > 12) { m = 1; y++ }
    }
    // подряд идущие месяцы — одним отрезком: «Январь 2026 – Август 2026», а не восемь названий
    const runs: string[] = []
    for (let i = 0; i < out.length; i++) {
      let j = i
      while (j + 1 < out.length && periodSpan(out[j + 1]).start === addDays(periodSpan(out[j]).end, 1)) j++
      const a = bucketOf(`${out[i]}-01`, 'month').label, b = bucketOf(`${out[j]}-01`, 'month').label
      runs.push(i === j ? a : `${a} – ${b}`)
      i = j
    }
    return runs
  }, [pickedDates, from, to, chosen])
  // период шире выбранных дат: позиции с раскладкой по дням режутся по датам, а без неё берутся целиком — предупреждаем только о таких
  const wider = chosen.filter((p) => {
    const sp = periodSpan(p)
    if (!(sp.start < from || sp.end > to)) return false
    const rows = periodRows.find((x) => x.period === p)?.rows ?? []
    return rows.some((r) => !r.isTotalRow && r.qty > 0 && !(r.days ?? []).some(([, q, m]) => q > 0 && m > 0))
  })

  return (
    <div className="space-y-5">
      {!blocking && built.positions.length > 0 && (
        <div className="grid grid-cols-3 gap-4">
          <DynStat delay={0} tone="slate" label="Позиций в выборке" value={String(base.length)} hint={`показать все · периодов: ${chosen.length}`} active={trend === 'all'} onClick={() => setTrend('all')} />
          <DynStat delay={50} tone="bad" label="Цена выросла" value={String(counts.up)} hint={counts.up ? 'последняя цена выше предпоследней' : 'нет роста'} active={trend === 'up'} onClick={() => setTrend((v) => (v === 'up' ? 'all' : 'up'))} />
          <DynStat delay={100} tone="good" label="Цена снизилась" value={String(counts.down)} hint={counts.down ? 'последняя цена ниже предпоследней' : 'нет снижения'} active={trend === 'down'} onClick={() => setTrend((v) => (v === 'down' ? 'all' : 'down'))} />
        </div>
      )}

      <div className="card p-4">
        <div className="flex flex-nowrap items-center justify-center gap-2">
          <div className="relative w-28 min-w-[88px] shrink">
            <ISearch className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-fg-500" width={16} height={16} />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Поиск" title="Поиск: товар, поставщик, точка"
              className="w-full h-10 rounded-lg border border-ink-600 bg-ink-900/60 pl-9 pr-3 text-sm text-fg-100 placeholder:text-fg-600 focus:border-brand-500 focus:outline-none" />
          </div>
          <MultiSelectFilter allLabel="Вся сеть" options={restaurantOptions} selected={scope} onChange={setScope} />
          <MultiSelectFilter allLabel="Поставщики" options={supplierOptions} selected={supSel} onChange={setSupSel} />
          <MultiSelectFilter allLabel="Товары" options={productOptions} selected={prodSel} onChange={setProdSel} />
          {/* период и детализация — один выбор с календарём нужных единиц (дни, недели, месяцы, кварталы, полугодия, годы) */}
          <DynamicsPeriodPicker gran={gran} from={from} to={to} loaded={loadedSpans} onChange={userRange} />
          {(<>
            <button onClick={runUpdate} disabled={syncing || !!status?.syncing}
              title={`Обновить iiko за выбранный период: ${loadKey ? periodTitle(loadKey) : '—'} (все города, только закупки). Период — в выборе «${GRAN.find((g) => g.id === gran)?.label ?? ''}» слева; после загрузки динамика пересчитается сама.`}
              className="btn h-10 shrink-0 whitespace-nowrap bg-brand-500 text-white hover:bg-brand-600 disabled:opacity-60">
              <ISync width={16} height={16} className={syncing || status?.syncing ? 'animate-spin' : ''} />
              <span>{syncing ? (updateStep || 'Обновляю…') : status?.syncing ? 'Идёт обновление…' : 'Обновить iiko'}</span>
            </button>
          </>)}
          <button onClick={() => void exportExcel()} disabled={!visible.length} title="Скачать в Excel: таблица (все периоды) и каждая поставка по дням"
            className="btn h-10 shrink-0 border border-ink-600 bg-ink-900/60 text-fg-100 hover:border-ink-500 disabled:opacity-50">
            <IDownload width={16} height={16} /> <span className="hidden xl:inline">Excel</span>
          </button>
          {loading && loaded.length > 0 && <span className="text-xs text-fg-500">Обновляю…</span>}
        </div>
        <UpdateProgress />
        {updMsg && !syncing && (
          <div className={`mt-3 chip ${updMsg.ok ? 'border-good/30 bg-good/10 text-good' : 'border-bad/30 bg-bad/10 text-bad'}`}>
            {updMsg.ok ? <ICheck width={13} height={13} /> : <IClose width={13} height={13} />}{updMsg.message}
          </div>
        )}
      </div>

      {missing.length > 0 && !loading && !noData && <div className="rounded-lg border border-warn/30 bg-warn/10 px-4 py-2 text-xs text-warn">В выбранных датах нет загруженных данных за: {missing.join(', ')}. Выберите эти месяцы и нажмите «Обновить iiko» выше — тогда они появятся в таблице.</div>}
      {wider.length > 0 && !loading && <div className="rounded-lg border border-warn/30 bg-warn/10 px-4 py-2 text-xs text-warn">Загруженные периоды шире выбранных дат ({wider.join(', ')}): у части позиций нет цены по дням, для них цена считается по периоду целиком. Месяц можно загрузить заново («Проверка цен» → «Обновить iiko»), тогда появятся дни.</div>}
      {error && <div className="rounded-lg border border-bad/30 bg-bad/10 px-4 py-2 text-xs text-bad">{error}</div>}
      {blocking && <EmptyHint>Загружаю периоды…</EmptyHint>}
      {noData && <EmptyHint>За выбранные даты нет загруженных периодов. Нажмите «Обновить iiko» в «Проверке цен».</EmptyHint>}


      {!loading && !noData && built.positions.length === 0 && <EmptyHint>В выбранных периодах и ресторанах нет закупок с ценой.</EmptyHint>}
      {!blocking && built.positions.length > 0 && (
        <>
          <Section
            title="Динамика цен по всем позициям"
            right={
              <div className="flex items-center gap-2 text-xs text-fg-400">
                <InfoTip text={`Позиция = точка + поставщик + фасовка, цена за единицу, ₸ · «Δ» — последняя цена по сравнению с предпоследней закупкой этой позиции · сортировка — клик по заголовку «Позиция», «Точка» или «Δ» (стрелка — направление) · фильтр «Все / Выросла / Снизилась» — плитки сверху · нажмите на строку — каждая поставка по датам`} />
              </div>
            }
          >
            {built.buckets.length === 1 && (
              // одна колонка — сравнивать не с чем (например, выбрано одно полугодие): подсказываем, как увидеть изменение
              <div className="mb-3 text-xs text-fg-400">В выбранном периоде одна колонка ({built.buckets[0].label}) — сравнивать не с чем. Выберите в «Периоде» две единицы и больше (например, 3 и 4 квартал) или детализацию помельче.</div>
            )}
            {/* как в «Проверке цен»: таблица прокручивается в своём окне (высота — остаток экрана, boxH; до первого замера 70vh),
                шапка колонок прилипает — плитки и фильтры сверху остаются на месте */}
            <div ref={tableBoxRef} style={{ maxHeight: boxH ?? undefined }} onScroll={(e) => { const el = e.currentTarget; if (visible.length > limit && el.scrollTop + el.clientHeight > el.scrollHeight - 300) setLimit((n) => n + 200) }} className={`overflow-auto rounded-lg border border-ink-700/50 ${boxH ? '' : 'max-h-[70vh]'}`}>
              <table className="w-full text-sm">
                <thead className="sticky top-0 z-10 bg-ink-850"><tr className="text-left text-xs text-fg-500 [&>th]:shadow-[inset_0_-1px_0_rgb(var(--brand-500)/0.2)]">
                  {/* 14.12.2026 (решение заказчика): сначала «Точка», потом «Позиция»; обе прилипают слева при прокрутке вбок */}
                  <th style={{ width: restW, minWidth: restW, maxWidth: restW }} className="sticky left-0 z-[2] bg-ink-850 py-2 pl-2 pr-2"><SortHead label="Точка" on={sort.key === 'rest'} dir={sort.dir} onClick={() => toggleSort('rest')} />{colResizer(1)}</th>
                  <th style={{ width: nameW, minWidth: nameW, maxWidth: nameW, left: restW }} className="sticky z-[2] bg-ink-850 px-2.5"><SortHead label="Позиция" on={sort.key === 'product'} dir={sort.dir} onClick={() => toggleSort('product')} />{colResizer(0)}</th>
                  {/* колонки дат разделены вертикальными полосами (8.12.2026: при многих днях цифры сливались), через одну — лёгкая подложка */}
                  {shownBuckets.map((b, i) => <th key={b.key} title={b.label} className={`${COL} text-right whitespace-nowrap ${i % 2 ? COL_ALT : ''}`}>{b.label.replace(/^([А-Яа-я]{3})[А-Яа-я]* (\d{4})$/, '$1 $2').replace(/^Нед\. с (\d{2}\.\d{2})\.\d{4}$/, 'нед. $1').replace(/^(\d{2}\.\d{2})\.\d{4}$/, '$1')}</th>)}
                  <th className={`${COL} text-right whitespace-nowrap`} title="Δ — как изменилась цена последней закупки по сравнению с предпоследней (последний к предпоследнему). Нажмите, чтобы сортировать: ↓ — сильнее выросшие сверху, ↑ — сильнее снизившиеся сверху"><SortHead label="Δ" right on={sort.key === 'step'} dir={sort.dir} onClick={() => toggleSort('step')} /></th>
                </tr></thead>
                <tbody>{visible.slice(0, limit).map((p) => {
                  const t = trendOf(p), tone = t === 'up' ? 'text-bad' : t === 'down' ? 'text-good' : 'text-fg-400'
                  return (
                    <Fragment key={p.key}>
                    <tr tabIndex={0} aria-expanded={openKey === p.key} onClick={() => setOpenKey((k) => (k === p.key ? '' : p.key))} onKeyDown={(e) => { if (e.key === 'Enter') setOpenKey((k) => (k === p.key ? '' : p.key)) }}
                      title="Нажмите, чтобы увидеть каждую поставку" className={`cursor-pointer border-t border-ink-800 text-fg-200 hover:bg-ink-800/40 ${openKey === p.key || (p.key === selKey && p.product === product) ? 'bg-brand-500/10' : ''}`}>
                      <td style={{ width: restW, minWidth: restW, maxWidth: restW }} className={`sticky left-0 z-[1] py-2 pl-2 pr-2 ${openKey === p.key || (p.key === selKey && p.product === product) ? 'bg-ink-800' : 'bg-ink-850'}`} title={venueLabel(p.restaurant)}><div className="flex min-w-0 items-start gap-1"><IChevron width={13} height={13} className={`mt-1 shrink-0 text-fg-500 transition-transform ${openKey === p.key ? 'rotate-90 text-brand-300' : ''}`} /><span className="min-w-0 truncate">{venueLabel(p.restaurant)}</span></div><span className="pointer-events-none absolute inset-y-0 right-0 w-px bg-ink-700/70" /></td>
                      <td style={{ width: nameW, minWidth: nameW, maxWidth: nameW, left: restW }} className={`sticky z-[1] py-2 px-2.5 ${openKey === p.key || (p.key === selKey && p.product === product) ? 'bg-ink-800' : 'bg-ink-850'}`}><div className="min-w-0"><div className="truncate font-medium text-fg-100" title={p.product}>{p.product}</div><div className="truncate text-xs text-fg-500" title={`${p.supplier}${p.pack ? ' · ' + p.pack : ''}`}>{p.supplier}{p.pack ? ` · ${p.pack}` : ''}</div></div><span className="pointer-events-none absolute inset-y-0 right-0 w-px bg-ink-700/70" /></td>
                      {shownBuckets.map((b, i) => {
                        const c = p.cells.get(b.key)
                        if (!c) return <td key={b.key} className={`${COL} text-right text-fg-600 ${i % 2 ? COL_ALT : ''}`}>—</td>
                        const idx = p.keys.indexOf(b.key), pv = idx > 0 ? p.cells.get(p.keys[idx - 1])!.fact : null
                        const d = pv ? (c.fact - pv) / pv : 0
                        return <td key={b.key} title={c.covers} className={`${COL} text-right tabular-nums whitespace-nowrap ${i % 2 ? COL_ALT : ''} ${d > FLAT_EPS ? 'text-bad' : d < -FLAT_EPS ? 'text-good' : ''}`}>{money(c.fact)}</td>
                      })}
                      <td className={`${COL} whitespace-nowrap text-right tabular-nums ${tone}`}>{p.stepPct == null ? '—' : <>{pct(p.stepPct)}<div className="text-xs opacity-80">{signedMoney(p.stepAbs ?? 0)}</div></>}</td>
                    </tr>
                    {openKey === p.key && <tr><td colSpan={shownBuckets.length + 3} className="pb-3 pt-1"><div className="sticky left-0" style={{ width: boxW ? boxW - 2 : undefined }}><PositionDrill key={gran} p={p} gran={gran} onChart={() => openPosition(p)} /></div></td></tr>}
                    </Fragment>)
                })}</tbody>
              </table>
            </div>

            {/* позиции есть, но их прячет выбранная плитка «Цена выросла/снизилась» — говорим об этом прямо (8.12.2026: «набрал вырезка — не выдаёт») */}
            {visible.length === 0 && trend !== 'all' && base.length > 0 && (
              <EmptyHint>
                По поиску и фильтрам найдено позиций: {base.length}, но выбрана плитка «{trend === 'up' ? 'Цена выросла' : trend === 'down' ? 'Цена снизилась' : 'фильтр'}» — среди них таких нет.{' '}
                <button type="button" onClick={() => setTrend('all')} className="font-medium text-brand-400 underline-offset-2 hover:underline">Показать все {base.length}</button>
              </EmptyHint>
            )}
            {visible.length === 0 && !(trend !== 'all' && base.length > 0) && <EmptyHint>Нет позиций под выбранные фильтры.</EmptyHint>}
            {visible.length > limit && <div className="mt-3 text-center"><button onClick={() => setLimit((n) => n + 200)} className="btn border border-ink-700 bg-ink-900 text-fg-300 hover:bg-ink-800">Показать ещё (осталось {visible.length - limit})</button></div>}
          </Section>
        </>
      )}

      {product && (
        <div ref={detailRef} className="space-y-5">
          <div className="card flex flex-wrap items-end justify-between gap-3 p-4">
            <div className="min-w-[260px] flex-1"><ProductPicker value={product} onChange={(v) => { setProduct(v); setSelKey('') }} options={products} /></div>
            <button onClick={() => { setProduct(''); setSelKey('') }} className="btn border border-ink-700 bg-ink-900 text-fg-300 hover:bg-ink-800">Закрыть подробности</button>
          </div>
          {!blocking && !series.length && <EmptyHint>{built.positions.some((p) => p.product === product) ? `Позицию «${product}» скрыл фильтр по поставщику.` : `Позицию «${product}» в выбранных периодах и ресторанах не покупали.`}</EmptyHint>}
      {!blocking && series.length > 0 && (
        <>
          <Section
            title={product}
            subtitle={`Закупочная цена за единицу измерения, ₸ · периодов в выборке: ${chosen.length} · красным — цена выросла к предыдущей дате, зелёным — снизилась`}
            right={<button onClick={() => setShowChart((v) => !v)} className="btn border border-ink-700 bg-ink-900 text-fg-300 hover:bg-ink-800">{showChart ? 'Скрыть график' : 'Показать график'}</button>}
          >
            <div className="overflow-x-auto"><table className="w-full text-sm">
              <thead><tr className="text-left text-xs text-fg-500"><th className="py-2 pr-3">Точка · поставщик · фасовка</th>{pivotCols.map(([k, label]) => <th key={k} className="pr-3 text-right whitespace-nowrap">{label}</th>)}</tr></thead>
              <tbody>{series.map((srs) => (
                <tr key={srs.name} className="border-t border-ink-800 text-fg-200">
                  <td className="py-2 pr-3">{srs.name}</td>
                  {pivotCols.map(([k], ci) => {
                    const pt = srs.points.find((x) => x.key === k)
                    if (!pt) return <td key={k} className="pr-3 text-right text-fg-600">—</td>
                    let prev: number | null = null
                    for (let j = ci - 1; j >= 0 && prev == null; j--) prev = srs.points.find((x) => x.key === pivotCols[j][0])?.fact ?? null
                    const d = prev ? (pt.fact - prev) / prev : 0
                    return <td key={k} title={pt.covers} className={`pr-3 text-right tabular-nums whitespace-nowrap ${d > FLAT_EPS ? 'text-bad' : d < -FLAT_EPS ? 'text-good' : ''}`}>{money(pt.fact)}</td>
                  })}
                </tr>))}</tbody>
            </table></div>
          </Section>

          {showChart && (
          <Section title="График" subtitle={`Закупочная цена за единицу измерения, ₸ · периодов в выборке: ${chosen.length}`}>
            <div className="h-80 w-full">
              <ResponsiveContainer>
                <LineChart data={chartData} margin={{ top: 8, right: 16, bottom: 0, left: 0 }}>
                  <CartesianGrid stroke={C.grid} strokeDasharray="3 3" />
                  <XAxis dataKey="label" stroke={C.axis} tick={{ fontSize: 11 }} />
                  <YAxis stroke={C.axis} tick={{ fontSize: 11 }} width={64} domain={['auto', 'auto']} tickFormatter={(v) => Math.round(v).toLocaleString('ru-RU')} />
                  <Tooltip content={<ChartTip valueFormatter={(v: number) => money(v)} />} />
                  {lines.map((s, i) => <Line key={s.name} type="monotone" dataKey={'s' + i} name={s.name} stroke={SERIES[i % SERIES.length]} strokeWidth={2} dot={{ r: 3 }} connectNulls />)}
                </LineChart>
              </ResponsiveContainer>
            </div>
            {multi && <div className="mt-2 flex flex-wrap gap-3 text-xs text-fg-400">{lines.map((s, i) => <span key={s.name} className="flex items-center gap-1.5"><span className="h-2 w-2 rounded-full" style={{ background: SERIES[i % SERIES.length] }} />{s.name}</span>)}</div>}
          </Section>
          )}

          <Section title="Сводка за период" subtitle="По каждой позиции за выбранные даты: самая низкая и самая высокая цена, средняя (с учётом количества), первая и последняя, и итоговое изменение — последняя цена к первой">
            <div className="overflow-x-auto"><table className="w-full text-sm">
              <thead><tr className="text-left text-xs text-fg-500"><th className="py-2 pr-3">Позиция</th><th className="pr-3 text-right">Мин.</th><th className="pr-3 text-right">Макс.</th><th className="pr-3 text-right">Средняя</th><th className="pr-3 text-right">Первая</th><th className="pr-3 text-right">Последняя</th><th className="text-right">Изменение</th></tr></thead>
              <tbody>{series.map((s) => { const m = summarizeSeries(s.points)!; return (
                <tr key={s.name} className="border-t border-ink-800 text-fg-200">
                  <td className="py-2 pr-3">{s.name}</td>
                  <td className="pr-3 text-right tabular-nums">{money(m.min)}</td><td className="pr-3 text-right tabular-nums">{money(m.max)}</td><td className="pr-3 text-right tabular-nums">{money(m.avg)}</td>
                  <td className="pr-3 text-right tabular-nums">{money(m.first)}</td><td className="pr-3 text-right tabular-nums">{money(m.last)}</td>
                  <td className={`text-right tabular-nums ${m.change > 0.5 ? 'text-bad' : m.change < -0.5 ? 'text-good' : ''}`}>{m.n < 2 ? '—' : `${signedMoney(m.change)}${m.changePct != null ? ` (${pct(m.changePct)})` : ''}`}</td>
                </tr>) })}</tbody>
            </table></div>
          </Section>

          <details className="space-y-5">
            <summary className="cursor-pointer px-1 text-sm text-fg-300 hover:text-fg-100">Подробно по каждому ресторану (изменение к предыдущему, отклонение от плана)</summary>
          {series.map((s) => (
            <Section key={s.name} title={s.name} >
              <div className="overflow-x-auto"><table className="w-full text-sm">
                <thead><tr className="text-left text-xs text-fg-500"><th className="py-2 pr-3">Период</th><th className="pr-3">Данные за</th><th className="pr-3 text-right">Цена закупки</th><th className="pr-3 text-right">К пред., ₸</th><th className="text-right">К пред., %</th></tr></thead>
                <tbody>{s.points.map((p, i) => {
                  const prev = i > 0 ? s.points[i - 1].fact : null
                  const d = prev != null ? p.fact - prev : null
                  const tone = (v: number | null) => (v == null ? '' : v > 0.5 ? 'text-bad' : v < -0.5 ? 'text-good' : '')
                  return (
                    <tr key={p.key} className="border-t border-ink-800 text-fg-200">
                      <td className="py-2 pr-3">{p.label}</td><td className="pr-3 text-fg-500">{p.covers}</td>
                      <td className="pr-3 text-right tabular-nums">{money(p.fact)}</td>
                      <td className={`pr-3 text-right tabular-nums ${tone(d)}`}>{d == null ? '—' : signedMoney(d)}</td>
                      <td className={`text-right tabular-nums ${tone(d)}`}>{d == null || !prev ? '—' : pct(d / prev)}</td>
                    </tr>)
                })}</tbody>
              </table></div>
            </Section>
          ))}
          </details>
          <p className="px-1 text-[11px] text-fg-600">Рост цены выделен красным (платим больше), снижение — зелёным. Периоды в выборке не пересекаются: если за один месяц загружены и месяц, и неделя внутри него, берётся более полный период.</p>
        </>
      )}
        </div>
      )}
    </div>
  )
}


/** Плитка итога: как в «Проверке цен», но с цветной полоской слева и пояснением под числом. */
/** заголовок колонки с сортировкой (как в «Проверке цен»): ⇅ — не выбрано, ↑ — по возрастанию, ↓ — по убыванию */
function SortHead({ label, on, dir, onClick, right = false }: { label: string; on: boolean; dir: 1 | -1; onClick: () => void; right?: boolean }) {
  return (
    <button type="button" onClick={onClick} className={`inline-flex items-center gap-1 hover:text-fg-300 ${right ? 'flex-row-reverse' : ''} ${on ? 'text-fg-200' : ''}`}>
      <span>{label}</span>
      {on ? (dir === 1 ? <IArrowUp width={14} height={14} className="text-brand-300" /> : <IArrowDown width={14} height={14} className="text-brand-300" />) : <ISort width={14} height={14} className="text-fg-500" />}
    </button>
  )
}

/** плитка итогов — она же фильтр таблицы (4.12.2026: чипы «Все / Выросла / Снизилась» над таблицей убраны, выбор — по плитке) */
// «Позиция» и «Точка»: ширина по умолчанию и минимум, px; сохранённые ширины — в этом браузере
const DYN_COLS_KEY = 'pricecheck-dyn-col-widths'
const DYN_COL_DEFAULT: [number, number] = [220, 130]
const DYN_COL_MIN: [number, number] = [140, 80]
function readDynCols(): [number, number] {
  try {
    const v = JSON.parse(localStorage.getItem(DYN_COLS_KEY) || 'null')
    if (Array.isArray(v) && v.length === 2 && v.every((x) => Number.isFinite(x))) return [Math.max(DYN_COL_MIN[0], v[0]), Math.max(DYN_COL_MIN[1], v[1])]
  } catch { /* нет доступа к хранилищу */ }
  return DYN_COL_DEFAULT
}

// колонка даты в таблице «Динамики цен»: полоса слева, отступы с обеих сторон, не уже 76 px; COL_ALT — подложка через одну колонку
const COL = 'border-l border-ink-700/70 px-2.5 min-w-[76px]'
const COL_ALT = 'bg-ink-900/40'

function DynStat({ label, value, hint, tone, delay = 0, active = false, onClick }: { label: string; value: string; hint: string; tone: 'slate' | 'bad' | 'good'; delay?: number; active?: boolean; onClick?: () => void }) {
  // выбранная плитка — полная заливка цветом плитки (8.12.2026, решение заказчика: «чтобы было заметно, что выбрано»)
  const val = active ? 'text-white' : tone === 'bad' ? 'text-bad' : tone === 'good' ? 'text-good' : 'text-fg-50'
  const bar = active ? 'bg-white/60' : tone === 'bad' ? 'bg-bad' : tone === 'good' ? 'bg-good' : 'bg-fg-600'
  const fill = tone === 'bad' ? 'bg-bad' : tone === 'good' ? 'bg-good' : 'bg-brand-500'
  const sub = active ? 'text-white/85' : 'text-fg-500'
  return (
    <button type="button" onClick={onClick} aria-pressed={active} title={active ? 'Выбрано — показано в таблице (нажмите ещё раз, чтобы показать все)' : 'Показать в таблице'}
      className={`card animate-fade-up relative overflow-hidden py-3 pl-5 pr-4 text-left transition-colors ${active ? `${fill} border-transparent shadow-lg [text-shadow:0_1px_2px_rgb(0_0_0/0.3)]` : 'card-hover'}`} style={{ animationDelay: `${delay}ms` }}>
      <span className={`absolute inset-y-3 left-0 w-1 rounded-r-full ${bar}`} />
      <div className={`text-[11px] ${sub}`}>{label}</div>
      <div className={`mt-1 text-lg font-bold tabnum ${val}`}>{value}</div>
      <div title={hint} className={`mt-0.5 line-clamp-2 text-[11px] leading-snug ${sub}`}>{hint}</div>
    </button>
  )
}
