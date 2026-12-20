import { Fragment, MouseEvent as ReactMouseEvent, ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { useAuth, levelOf, can } from '../lib/auth'
import { createPortal } from 'react-dom'
import { Row, ROW_COLORS, Status, STATUS_META, AmbiguousVariant, money, signedMoney, pct, fmt, fmt1, summarize, norm, capitalize } from '../lib/data'
import { useEdits } from '../lib/edits'
import { COLUMN_RESIZE } from '../lib/features'
import { useClickOutside } from '../lib/hooks'
import { StatusBadge, InfoTip } from '../components/ui'
import HoverName from '../components/HoverName'
import PeriodPicker, { periodTitle } from '../components/PeriodPicker'
import UpdateProgress from '../components/UpdateProgress'
import MultiSelectFilter, { FilterOption } from '../components/MultiSelectFilter'
import { ISearch, ISort, ISync, IDownload, IArrowUp, IArrowDown, IEdit, IClose, ICheck, IChevron } from '../components/icons'

type SortKey = 'product' | 'restaurant' | 'supplier' | 'plan' | 'sum' | 'diff'

// Что показываем в колонках План/Факт/Δ — два режима, переключатель
// "Деньги / ₸ за кг" в тулбаре (временно, для показа заказчику обеих
// версий сразу). "За кг" — старое поведение: цена за единицу матрицы, на
// мелких фасовках (банка 16г за 2000₸) даёт пугающие "125 000₸/кг", хотя
// реально заплатили 2000₸. "Деньги" — новое: Факт — сколько реально
// заплатили за эту закупку (qty*цена), План — сколько ожидали заплатить за
// ТО ЖЕ количество (план-цена*qty). Если позицию вообще не покупали
// (r.unit === null, строка из матрицы "не закупали") — в обоих режимах
// показываем план-цену за единицу как есть, умножать её не на что.
function factMoneyOf(r: Row): number | null { return r.unit != null ? r.qty * r.unit : null }
function planMoneyOf(r: Row): number | null {
  if (r.plan == null) return null
  return r.unit != null ? r.plan * r.qty : r.plan
}
// Δ = План − Факт (попросили явно развернуть знак): положительная разница —
// заплатили МЕНЬШЕ плана (экономия), отрицательная — БОЛЬШЕ плана (переплата).
// «Нет в матрице» тоже минусует: плана нет (0), факт есть — Δ = 0 − факт,
// например купили пюре на 3500₸, которого вообще нет в матрице → −3500.
// (Позиции «не по матрице» не трогаем: у них план есть в designatedPlan и
// дельта считается на Обзоре; здесь бы считалась от нуля и зашумляла.)
function diffMoneyOf(r: Row): number | null {
  const f = factMoneyOf(r)
  if (r.status === 'nomatrix') return f != null ? -f : null
  const p = planMoneyOf(r)
  return f != null && p != null ? p - f : null
}
function factUnitOf(r: Row): number | null { return r.unit }
function planUnitOf(r: Row): number | null { return r.plan }
function diffUnitOf(r: Row): number | null {
  if (r.status === 'nomatrix') return r.unit != null ? -r.unit : null
  return r.unit != null && r.plan != null ? r.plan - r.unit : null
}

// План и разница варианта (Row.variants) с той же закупкой — один расчёт для
// экрана и для Excel, чтобы они не расходились.
function variantPlanDiff(r: Row, price: number, moneyMode: boolean): { plan: number; diff: number | null } {
  const plan = moneyMode && r.unit != null ? price * r.qty : price
  const fact = moneyMode ? factMoneyOf(r) : factUnitOf(r)
  return { plan, diff: fact != null ? plan - fact : null }
}

const STATUS_FILTERS: { id: Status; label: string }[] = [
  { id: 'ok', label: 'По матрице' },
  { id: 'wrongSupplier', label: 'Заказ не по матрице' },
  { id: 'nomatrix', label: 'Нет в матрице' },
  { id: 'notPurchased', label: 'Не закупали' },
]

/** Фасовка, под которой привезли, — для подписи под названием из iiko («название - фасовка»): показываем ВСЁ, что записано в фасовке
 *  (кг, шт, л, «банка 400г», «1*0,500» и любой другой текст) — для любого товара, не только для ассортиментов. */
const packLabel = (r: { pack?: string }) => String(r.pack ?? '').trim()

export default function PriceCheck({ rows, city, noData, headerSlot }: { rows: Row[]; active?: boolean; city?: string | null; noData?: boolean; headerSlot?: HTMLElement | null }) {
  const { setRowComment, setRowColor, setAmbiguousChoice, ackMarkChange, keepNoteDraft, edits, rows: allRows, allPeriodsMode, period, venueLabel, updateAll, updateStep, syncing, status, reloadStatus, reloadData, periods, periodKey, setPeriod } = useEdits()
  // роль 4: только смотреть — покраска строк, заметки и выбор варианта недоступны (их ставят роли 5 и 6), фильтры и «Обновить iiko» — можно
  const canEdit = can.edit(levelOf(useAuth().user))
  const [updMsg, setUpdMsg] = useState<{ ok: boolean; message: string } | null>(null)
  const updBusy = useRef(false)
  // Ширина колонок таблицы: пока не трогали — как раньше (проценты от ширины); потянули за край заголовка — колонки в пикселях,
  // запоминаются в этом браузере (localStorage), двойной клик по краю — вернуть как было
  const COLS_KEY = 'pricecheck-col-widths'
  // минимальная ширина каждой колонки (ресторан, поставщик, товар, цена матрицы, цена iiko, дельта, статус, заметка): меньше — заголовок
  // со значком сортировки и значок статуса не помещаются, колонки начинают наезжать друг на друга
  const MIN_COLS = [116, 128, 124, 96, 96, 96, 116, 90]
  const [colW, setColW] = useState<number[] | null>(() => {
    if (!COLUMN_RESIZE) return null
    try { const v = JSON.parse(localStorage.getItem(COLS_KEY) ?? 'null'); return Array.isArray(v) && v.length === 8 && v.every((x) => typeof x === 'number' && x > 0) ? v.map((x: number, j: number) => Math.max(MIN_COLS[j], x)) : null /* старые ширины меньше минимума подтягиваем */ } catch { return null }
  })
  const headRowRef = useRef<HTMLTableRowElement>(null)
  const startResize = (i: number, e: React.PointerEvent) => {
    e.preventDefault(); e.stopPropagation()
    const ths = [...(headRowRef.current?.children ?? [])] as HTMLElement[]
    const base = colW ?? ths.map((th) => Math.round(th.getBoundingClientRect().width))
    if (base.length !== 8) return
    const x0 = e.clientX
    let last = base, moved = false
    const move = (ev: PointerEvent) => { moved = true; last = base.map((w, j) => (j === i ? Math.max(MIN_COLS[j], Math.round(w + ev.clientX - x0)) : w)); setColW(last) }
    const up = () => {
      window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up)
      document.body.style.cursor = ''; document.body.style.userSelect = ''
      if (moved) try { localStorage.setItem(COLS_KEY, JSON.stringify(last)) } catch { /* браузер не даёт сохранить — ширина просто не запомнится */ }
    }
    document.body.style.cursor = 'col-resize'; document.body.style.userSelect = 'none'
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up)
  }
  const resetCols = () => { setColW(null); try { localStorage.removeItem(COLS_KEY) } catch { /* нет доступа к хранилищу */ } }
  // последняя колонка (7, «Заметка») — ручка внутри ячейки, чтобы не вылезать за край таблицы
  const resizer = (i: number) => !COLUMN_RESIZE ? null : (
    <span onPointerDown={(e) => startResize(i, e)} onDoubleClick={(e) => { e.stopPropagation(); resetCols() }} onClick={(e) => e.stopPropagation()}
      title="Потяните, чтобы изменить ширину колонки. Двойной клик — вернуть ширину всех колонок как было"
      className={`group/rs absolute ${i === 7 ? 'right-0 justify-end' : '-right-1.5 justify-center'} top-0 z-10 flex h-full w-3 cursor-col-resize touch-none items-center`}>
      {/* видимая граница столбца: за неё и тянут; при наведении подсвечивается на всю высоту заголовка */}
      <span className="h-1/2 w-px rounded bg-fg-600/60 transition-all group-hover/rs:h-full group-hover/rs:w-0.5 group-hover/rs:bg-brand-400" />
    </span>
  )
  const [updRunning, setUpdRunning] = useState(false)
  // даты загрузки из iiko; не выбирали — открытый месяц
  const [loadPeriod, setLoadPeriod] = useState<string | null>(null)
  // сменили месяц проверки в шапке — даты загрузки снова «этот месяц» (иначе «Обновить iiko» грузил бы старые даты)
  const keepLoad = useRef(false) // месяц в шапке сменили мы сами (по датам загрузки) — даты загрузки не сбрасываем
  useEffect(() => { if (keepLoad.current) { keepLoad.current = false; return } setLoadPeriod(null) }, [periodKey])
  // выбрали даты загрузки (например 1–3 декабря) — «Загрузки (матрицы)» в шапке сразу переходит на их месяц. Если открытый месяц
  // и так внутри дат — остаётся он; иначе — месяц конца отрезка (28 ноя – 3 дек → декабрь)
  const chooseLoadPeriod = (p: string) => {
    setLoadPeriod(p)
    const a = /^(\d{4}-\d{2})/.exec(p)?.[1], b = (/\.\.(\d{4}-\d{2})/.exec(p) ?? /^(\d{4}-\d{2})/.exec(p))?.[1]
    if (!a || !b || (periodKey >= a && periodKey <= b)) return
    keepLoad.current = true; setPeriod(b)
  }
  const runUpdate = async () => { if (updBusy.current) return; updBusy.current = true; setUpdRunning(true); setUpdMsg(null); try { setUpdMsg(await updateAll(city, loadPeriod ?? periodKey)) } finally { updBusy.current = false; setUpdRunning(false) } }
  useEffect(() => { setUpdMsg(null) }, [period, city])
  // Обновление может запустить другой пользователь: пока страница открыта, раз в 6 секунд смотрим статус (кнопка тогда показывает «идёт
  // обновление»), а когда чужое обновление закончилось — сами перечитываем данные
  const serverBusy = !!status?.syncing
  const wasBusy = useRef(false)
  useEffect(() => {
    const t = setInterval(() => { if (document.visibilityState === 'visible' && !updBusy.current) void reloadStatus() }, 6000)
    return () => clearInterval(t)
  }, [reloadStatus])
  const [q, setQ] = useState('')
  const [active, setActive] = useState<Set<Status>>(new Set())
  // «С заметкой» — строки, где уже есть свой комментарий или цветовая
  // метка (любая из них, не обе сразу) — быстро найти то, что уже
  // разбирали/помечали вручную, без поиска по тексту.
  const [onlyNoted, setOnlyNoted] = useState(false)
  // «Только расхождения» (фильтр нулей) — скрыть строки, где Δ ровно 0:
  // факт точно совпал с планом, проверять там нечего, а по сумме такие
  // строки только засоряют список между настоящими расхождениями (прямой
  // запрос — "убрать нули, чтобы видеть только расхождения"). Строки БЕЗ
  // дельты вообще (Δ === null — "Заказ не по матрице", "Не закупали") не
  // трогаем — это не "ноль", а отдельная проблема. "Нет в матрице" теперь
  // минусует (Δ = −факт), поэтому под этот фильтр попадает только случай
  // с нулевой закупкой.
  const [onlyDiff, setOnlyDiff] = useState(false)
  // "Скрыть пустые" — прямой запрос: отдельная, самостоятельная кнопка для
  // строк без факта вообще ("Не закупали" — ни Факта, ни Δ, сравнивать не
  // с чем) — ровно то, что "Только расхождения" сознательно НЕ трогает
  // (см. комментарий выше). Было бы и так уже возможно через чипы статуса
  // (снять "Не закупали"), но отдельная кнопка быстрее для частого случая
  // "просто сократить список до того, что реально закупили".
  const [hideEmpty, setHideEmpty] = useState(false)
  // Поставщик/Товар — отдельные фильтры с множественным выбором и поиском
  // внутри самого списка (см. MultiSelectFilter) — прямой запрос: обычный
  // <select> не позволял ни выбрать несколько значений сразу, ни набрать
  // текст, чтобы сузить длинный список. Пустое множество — фильтр не
  // применяется.
  const [supplierFilter, setSupplierFilter] = useState<Set<string>>(new Set())
  const [productFilter, setProductFilter] = useState<Set<string>>(new Set())
  // По умолчанию — по поставщику (см. key === 'supplier' в filtered ниже:
  // ресторан по алфавиту, внутри — порядок поставщиков как на вкладке
  // этого ресторана в самой матрице) — попросили явно: открывается список
  // уже сгруппированным по поставщику, а не раскиданным по сумме закупки.
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: 'supplier', dir: 1 })
  // Переключатель двух версий расчёта Плана/Факта/Δ (см. комментарий у
  // factMoneyOf выше) — временно, чтобы показать заказчику обе сразу без
  // пересборки/переключения веток. По умолчанию — «тенге за 1кг».
  const [moneyMode, setMoneyMode] = useState(false) // по умолчанию «тенге за 1кг» (решение заказчика 1.12.2026); «Общ. сумма закупки» — переключателем
  const factOf = moneyMode ? factMoneyOf : factUnitOf
  const planOf = moneyMode ? planMoneyOf : planUnitOf
  const diffOf = moneyMode ? diffMoneyOf : diffUnitOf
  // Открытый попап "заметка/цвет" — по rowKey строки, не по id (id меняется
  // между парсингами, а попап открыт как раз пока пользователь печатает).
  const [openNoteFor, setOpenNoteFor] = useState<string | null>(null)
  // окно «накладную в iiko поправили» (значок «!») — по rowKey строки
  const [openChangeFor, setOpenChangeFor] = useState<string | null>(null)
  const [changeRect, setChangeRect] = useState<{ top: number; bottom: number; right: number } | null>(null)
  useEffect(() => {
    if (!openChangeFor) return
    const close = () => setOpenChangeFor(null)
    window.addEventListener('scroll', close, true); window.addEventListener('resize', close)
    return () => { window.removeEventListener('scroll', close, true); window.removeEventListener('resize', close) }
  }, [openChangeFor])
  // Перечитать данные, когда чужое обновление закончилось ИЛИ сменилось время последней загрузки (ночное автообновление, чужой «Обновить
  // iiko», пока вкладка была скрыта — «идёт обновление» мы тогда не видели): иначе отметки ставились бы на строки старой загрузки.
  // Одно перечитывание на событие
  const lastSyncSeen = useRef<string | null | undefined>(undefined)
  const reloadPending = useRef(false)
  useEffect(() => {
    const ls = status?.lastSync ?? null
    const finished = wasBusy.current && !serverBusy
    const changed = !!status && lastSyncSeen.current !== undefined && ls !== lastSyncSeen.current
    wasBusy.current = serverBusy
    if (status) lastSyncSeen.current = ls
    if (finished || changed) reloadPending.current = true // перечитаем, как только освободимся (своя загрузка / чужая)
    if (reloadPending.current && !serverBusy && !updBusy.current) { reloadPending.current = false; void reloadData() }
  }, [status, serverBusy, reloadData])
  const [draft, setDraft] = useState('')

  // Голый текст вида "1.5", "1 шт 20 гр", "0.056 сикс" — это ФАСОВКА, а не
  // название товара. Берётся из "их собственного описания" в самой матрице
  // (столбец I) — иногда туда вписан вес/тара вместо настоящего названия
  // (путаница в самой Google-таблице, не у нас), а для строк "Не закупали"
  // Row.product вообще может оказаться именно этим описанием (см.
  // addPlanOnlyRow в data.ts). Прямой запрос — "надо видеть что это за
  // товар", а не фасовку.
  const looksLikePack = (s: string) => {
    let t = s.trim().toLowerCase()
    if (!t) return false
    t = t.replace(/\d+([.,]\d+)?/g, '') // числа (целые и дробные)
    t = t.replace(/(кг|гр|г|мл|л|шт|уп|бан(?:ка)?|кор|пач|сикс)/g, '') // частые единицы/тара
    t = t.replace(/[\s*/x.,-]/g, '') // соединители
    return t.length === 0
  }
  // Настоящее название товара для ЭТОЙ строки — если то, что обычно
  // показываем (их описание или уже решённое название), на поверку просто
  // фасовка, пробуем более надёжные поля по очереди: для "Не закупали" —
  // само iiko-название из ключа матрицы (Row.matchedKey, 3-й сегмент,
  // пока ещё не подменено их описанием); для настоящих закупок — сырое
  // название из iiko (Row.productRaw), которое их описание как раз и могло
  // заслонить. Если и это не помогло — показываем как есть, хоть что-то
  // лучше пустой строки.
  const productNameFor = (r: Row): string => {
    const primary = r.unit == null ? r.product : (r.productLabel ?? r.product)
    if (!looksLikePack(primary)) return primary
    if (r.unit == null && r.matchedKey) {
      const seg = r.matchedKey.split('::')[2]
      if (seg && !looksLikePack(seg)) return capitalize(seg)
    }
    if (r.productRaw && !looksLikePack(r.productRaw)) return r.productRaw
    return primary
  }
  // Поставщик — ключ сам по себе уже однозначен (их же название). Товар —
  // НЕТ: даже настоящее название может повторяться у разных поставщиков
  // (разные компании возят один и тот же "Сыр моцарелла") — пока не видно,
  // у какого именно поставщика он встретился, не всегда понятно, тот ли
  // это товар. Поэтому ключ товара — ПАРА товар+поставщик (sublabel
  // показывает поставщика под названием в самом списке).
  const supplierKeyOf = (r: Row) => r.supplierLabel ?? r.supplier
  const productKeyOf = (r: Row) => `${productNameFor(r)}::${r.supplierLabel ?? r.supplier}`

  // Варианты для фильтров — считаем по ВСЕМ rows (не по filtered), иначе
  // список сужался бы вместе с результатом, и снять уже выбранный фильтр,
  // чтобы найти другой, было бы неочевидно.
  const supplierOptions = useMemo(() => {
    const seen = new Map<string, FilterOption>()
    for (const r of rows) { const label = supplierKeyOf(r); if (!seen.has(label)) seen.set(label, { key: label, label }) }
    return [...seen.values()].sort((a, b) => a.label.localeCompare(b.label))
  }, [rows])
  const productOptions = useMemo(() => {
    const seen = new Map<string, FilterOption>()
    for (const r of rows) {
      const key = productKeyOf(r)
      if (!seen.has(key)) seen.set(key, { key, label: productNameFor(r), sublabel: r.supplierLabel ?? r.supplier })
    }
    return [...seen.values()].sort((a, b) => a.label.localeCompare(b.label) || a.sublabel!.localeCompare(b.sublabel!))
  }, [rows])

  // Звёздочки — тот же товар у того же поставщика в том же ресторане может
  // встретиться несколько раз под разной фасовкой (банка 400гр и банка
  // 250гр и т.п.) — без отметки такие строки выглядели бы как случайно
  // задвоенные. По всем статусам сразу (не только "Нет в матрице"/"Заказ не
  // по матрице" — попросили везде), считаем по ВСЕМ rows (не по filtered) —
  // чтобы номер звезды не прыгал при поиске/фильтрах, и по тому же
  // принципу, что и в Обзоре (см. Dashboard.tsx): номер — по алфавиту
  // фасовки, стабильно. Вынесено НАД filtered — groupStarsAdjacent ниже
  // использует эту же карту при сортировке.
  const starGroupKey = (r: Row) => `${norm(r.restaurant)}::${norm(r.supplier)}::${norm(r.productLabel ?? r.product)}`
  const starByRowKey = useMemo(() => {
    const map = new Map<string, number>()
    const groups = new Map<string, Row[]>()
    for (const r of rows) {
      const k = starGroupKey(r)
      if (!groups.has(k)) groups.set(k, [])
      groups.get(k)!.push(r)
    }
    for (const group of groups.values()) {
      // Звезда — за РАЗЛИЧНУЮ фасовку, не за отдельную строку: если этот же
      // товар+поставщик+фасовку купили дважды отдельными закупками за
      // период, это не два разных "варианта", это одна и та же позиция —
      // им обеим достаётся один и тот же номер.
      const packs = [...new Set(group.map((r) => norm(r.pack)))].sort((a, b) => a.localeCompare(b))
      if (packs.length < 2) continue
      const starByPack = new Map(packs.map((p, i) => [p, i + 1]))
      for (const r of group) map.set(r.rowKey, starByPack.get(norm(r.pack))!)
    }
    return map
  }, [rows])

  // Строки одной "звёздной" группы (тот же товар+поставщик+ресторан, разные
  // фасовки — например "Табаско 60мл ★1" и "Табаско 150мл ★2") попросили
  // держать РЯДОМ друг с другом, а не вразнобой там, где их поставит
  // основная сортировка (по факту/плану/разнице — у разных фасовок обычно
  // разные суммы). Группа встаёт на место своего первого (по основной
  // сортировке) представителя, а внутри — по номеру звезды; порядок строк
  // без звезды не трогаем вообще.
  function groupStarsAdjacent(sorted: Row[]): Row[] {
    const groups = new Map<string, Row[]>()
    for (const r of sorted) {
      if (!starByRowKey.has(r.rowKey)) continue
      const k = starGroupKey(r)
      if (!groups.has(k)) groups.set(k, [])
      groups.get(k)!.push(r)
    }
    for (const list of groups.values()) list.sort((a, b) => starByRowKey.get(a.rowKey)! - starByRowKey.get(b.rowKey)!)
    const placed = new Set<string>()
    const out: Row[] = []
    for (const r of sorted) {
      if (!starByRowKey.has(r.rowKey)) { out.push(r); continue }
      const k = starGroupKey(r)
      if (placed.has(k)) continue
      placed.add(k)
      out.push(...groups.get(k)!)
    }
    return out
  }

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase()
    let r = rows
    if (active.size) r = r.filter((x) => active.has(x.status))
    if (onlyNoted) r = r.filter((x) => x.userComment || x.rowColor)
    if (onlyDiff) r = r.filter((x) => { const d = diffOf(x); return d == null || Math.abs(d) >= 0.5 })
    if (hideEmpty) r = r.filter((x) => x.status !== 'notPurchased')
    if (supplierFilter.size) r = r.filter((x) => supplierFilter.has(supplierKeyOf(x)))
    if (productFilter.size) r = r.filter((x) => productFilter.has(productKeyOf(x)))
    if (needle) {
      r = r.filter((x) =>
        x.product.toLowerCase().includes(needle) || x.supplier.toLowerCase().includes(needle) ||
        x.restaurant.toLowerCase().includes(needle) || venueLabel(x.restaurant).toLowerCase().includes(needle) || x.pack.toLowerCase().includes(needle) ||
        // ...и по "их" названиям из матрицы — можно искать "Тамаки" даже
        // когда основное поле показывает общее iiko-название "Соус ореховый".
        (x.productLabel ?? '').toLowerCase().includes(needle) || (x.supplierLabel ?? '').toLowerCase().includes(needle) ||
        // ...и по брендам привязанных вариантов (см. Row.variants).
        (x.variants ?? []).some((v) => (v.label ?? '').toLowerCase().includes(needle)),
      )
    }
    const dir = sort.dir
    const key = sort.key
    const sorted = [...r].sort((a, b) => {
      if (key === 'sum') return ((factOf(a) ?? 0) - (factOf(b) ?? 0)) * dir
      if (key === 'plan') return ((planOf(a) ?? -Infinity) - (planOf(b) ?? -Infinity)) * dir
      if (key === 'diff') return ((diffOf(a) ?? -Infinity) - (diffOf(b) ?? -Infinity)) * dir
      // Поставщик — не просто алфавит: сортируем так, чтобы все позиции
      // одного поставщика шли подряд в том же порядке, что и на вкладке
      // этого ресторана в самой матрице (Row.matrixOrder), а не вразнобой —
      // прямой запрос, упрощает ручную сверку с таблицей построчно.
      // Группировка по ресторану — всегда по алфавиту, направление (dir)
      // меняет только порядок поставщиков внутри ресторана, не сам список
      // ресторанов, иначе "перевернуть сортировку" путало бы ещё и их.
      if (key === 'supplier') {
        const rCmp = venueLabel(a.restaurant).localeCompare(venueLabel(b.restaurant))
        if (rCmp !== 0) return rCmp
        const oCmp = (a.matrixOrder - b.matrixOrder) * dir
        if (oCmp !== 0) return oCmp
        return a.supplier.localeCompare(b.supplier) * dir
      }
      const av = a[key], bv = b[key]
      return av.localeCompare(bv) * dir
    })
    return groupStarsAdjacent(sorted)
  }, [rows, q, active, sort, moneyMode, onlyNoted, onlyDiff, hideEmpty, supplierFilter, productFilter, starByRowKey, venueLabel])
  // строка окна заметки пропала из данных (перечитали — кол-во/сумма изменились): окно закрываем, набранный текст — в жёлтую плашку
  // (только при перечитывании того же месяца: строки нет во ВСЕХ строках месяца, а не скрыта фильтром/городом; заметка — та, что была при
  // открытии окна)
  const noteOrig = useRef<{ key: string; text: string; period: string } | null>(null)
  useEffect(() => { noteOrig.current = openNoteFor ? { key: openNoteFor, text: edits.rowComments[openNoteFor] ?? '', period: periodKey } : null }, [openNoteFor])  // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const o = noteOrig.current
    if (!openNoteFor || !o || o.period !== periodKey || allPeriodsMode || !allRows.length || allRows.some((r) => r.rowKey === openNoteFor)) return
    if (draft.trim() && draft.trim() !== o.text.trim()) keepNoteDraft(openNoteFor, draft)
    setOpenNoteFor(null)
  }, [allRows])  // eslint-disable-line react-hooks/exhaustive-deps

  const s = useMemo(() => summarize(filtered), [filtered])
  // Раньше была ручная кнопка "Показать ещё" (убрана — не работала как
  // ожидалось), а рендер вообще без пагинации тормозит на ~1000+ строк —
  // подгружаем партиями АВТОМАТИЧЕСКИ по приближению к низу списка
  // (IntersectionObserver на невидимый сентинел ниже таблицы), без ручного
  // клика.
  const PAGE_SIZE = 80
  const [limit, setLimit] = useState(PAGE_SIZE)
  useEffect(() => { setLimit(PAGE_SIZE) }, [q, active, onlyNoted, onlyDiff, supplierFilter, productFilter])
  const shown = filtered.slice(0, limit)
  // root — сам скроллящийся div (см. ниже), а не окно браузера. Таблица
  // скроллится ВНУТРИ своего бокса (max-h-[70vh] overflow-auto), а не
  // страницей целиком — без явного root IntersectionObserver сравнивает
  // положение сентинела с окном браузера, а не с видимой областью этого
  // бокса, и почти никогда не "видит" его, когда скроллишь именно внутри
  // таблицы (итог — подгрузка молча не срабатывает, список выглядит
  // оборванным на PAGE_SIZE, хотя дальше есть ещё строки).
  const containerRef = useRef<HTMLDivElement>(null)
  const sentinelRef = useRef<HTMLDivElement>(null)
  // Сентинел рендерится только пока есть что подгружать — следим именно
  // за этим условием (а не пустым deps-массивом), иначе при его
  // размонтировании/перемонтировании (например, после смены фильтра)
  // старый наблюдатель остаётся висеть на уже отсоединённом узле, а новый
  // вообще не создаётся. useEffect (не callback-ref) — он гарантированно
  // срабатывает уже после того, как ПОЛНОСТЬЮ смонтированы оба узла,
  // включая containerRef, который иначе на момент коммита ref'а сентинела
  // мог ещё быть null.
  const hasMore = shown.length < filtered.length
  useEffect(() => {
    const el = sentinelRef.current, root = containerRef.current
    if (!hasMore || !el || !root) return
    const obs = new IntersectionObserver(
      (entries) => { if (entries[0].isIntersecting) setLimit((l) => l + PAGE_SIZE) },
      { root, rootMargin: '800px' },
    )
    obs.observe(el)
    return () => obs.disconnect()
  }, [hasMore])

  const toggle = (st: Status) => {
    const n = new Set(active)
    n.has(st) ? n.delete(st) : n.add(st)
    setActive(n)
  }
  const setSortKey = (key: SortKey) =>
    setSort((s) => (s.key === key ? { key, dir: (s.dir * -1) as 1 | -1 } : { key, dir: -1 }))

  // xlsx — тяжёлая библиотека (основной вес чанка этой страницы), а нужна
  // только по клику на "Excel" — грузим её именно в этот момент, а не сразу
  // при заходе на Проверку цен, чтобы сама страница открывалась быстро.
  const exportExcel = async () => {
    const XLSX = await import('xlsx')
    // Период — отдельной строкой НАД заголовками (не просто в имени файла):
    // имя файла легко потерять/переименовать при скачивании нескольких
    // периодов подряд (ровно так один раз перепутали июнь/июль), а строка
    // внутри самой таблицы остаётся видна, даже если файл переименовали.
    const modeLabel = moneyMode ? 'деньги' : 'тенге за 1кг'
    const title = [`Проверка цен — ${period} (${modeLabel}). Строки «└» — варианты из матрицы к строке выше, в итоги не входят`]
    const head = ['Ресторан', 'Поставщик', 'Товар', 'Фасовка', 'Количество', `План (${modeLabel})`, `Факт (${modeLabel})`, 'Δ', 'Статус', 'Должны у', 'Заметка']
    // Варианты одной пары (Row.variants) — отдельными строками "└" сразу под
    // основной, как и на экране: тот же бренд/цена/разница, в итоги не входят.
    const lines = filtered.flatMap((r) => {
      const main = [
        venueLabel(r.restaurant), r.supplier, r.product, r.pack, r.qty,
        planOf(r) ?? '', factOf(r) ?? '', diffOf(r) ?? '',
        STATUS_META[r.status].label, r.designatedSuppliers.join(', '), r.userComment ?? '',
      ]
      const vs = r.variants && r.variants.length > 1 ? r.variants : []
      const sub = vs.map((v, i) => {
        const { plan, diff } = variantPlanDiff(r, v.price, moneyMode)
        return [venueLabel(r.restaurant), r.supplier, `└ ${v.label ?? 'вариант без описания'}`, '', '', plan, '', diff ?? '', `вариант ${i + 1} из ${vs.length}`, '', '']
      })
      return [main, ...sub]
    })
    const ws = XLSX.utils.aoa_to_sheet([title, head, ...lines])
    ws['!cols'] = [{ wch: 22 }, { wch: 22 }, { wch: 28 }, { wch: 14 }, { wch: 12 }, { wch: 10 }, { wch: 10 }, { wch: 8 }, { wch: 16 }, { wch: 24 }, { wch: 28 }]
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, ws, 'Проверка цен')
    // Период, режим, точка (если выбрана ровно одна — см. rows, уже
    // отфильтрованные по ScopePicker выше) и дата самой выгрузки — всё в
    // имени файла, чтобы отличать скачивания друг от друга без открытия
    // каждого (разные месяцы, деньги/₸ за кг, разные точки, повторные
    // выгрузки в один день).
    const safe = (s: string) => s.replace(/\s+/g, '_').replace(/[\\/:*?"<>|]/g, '')
    const restaurantNames = [...new Set(rows.map((r) => venueLabel(r.restaurant)))]
    const restaurantPart = restaurantNames.length === 1 ? `-${safe(restaurantNames[0])}` : ''
    const todayStr = new Date().toISOString().slice(0, 10)
    XLSX.writeFile(wb, `proverka-cen-${safe(period)}-${moneyMode ? 'money' : 'per-kg'}${restaurantPart}-${todayStr}.xlsx`)
  }

  return (
    <div className="space-y-4">
      {/* mini KPIs for current filter */}
      <div className="grid grid-cols-4 gap-4">
        <MiniStat delay={0} label="Позиций в срезе" value={fmt(filtered.length)} tone="slate" />
        <MiniStat delay={50} label="Совпадает с матрицей" value={pct(s.matchRate).replace('+', '')} tone="slate" />
        <MiniStat delay={100} label="Заказ не по матрице" value={fmt(s.wrongSupplierCount)} tone="bad" />
        <MiniStat delay={150} label="Нет в матрице" value={fmt(s.noMatrixCount)} tone="bad" />
      </div>

      {/* toolbar */}
      <div className="card p-4">
        <div className="flex flex-nowrap items-center justify-center gap-2">
          <div className="relative w-28 min-w-[88px] shrink">
            <ISearch className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-fg-500" width={16} height={16} />
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Поиск"
              title="Поиск: товар, поставщик, ресторан…"
              className="w-full h-10 rounded-lg border border-ink-600 bg-ink-900/60 pl-9 pr-3 text-sm text-fg-100 placeholder:text-fg-600 focus:border-brand-500 focus:outline-none"
            />
          </div>
          {/* Отдельные фильтры с множественным выбором и поиском внутри
              списка (см. MultiSelectFilter) — в отличие от общего поиска
              выше (тот ищет по подстроке сразу везде), тут выбирается один
              или несколько конкретных поставщиков/товаров из уже известных
              в этом срезе. У товара под названием — поставщик, иначе
              голый текст фасовки вместо названия (их собственное описание
              в матрице) ничего не говорит сам по себе. */}
          <MultiSelectFilter allLabel="Поставщики" options={supplierOptions} selected={supplierFilter} onChange={setSupplierFilter} />
          <MultiSelectFilter allLabel="Товары" options={productOptions} selected={productFilter} onChange={setProductFilter} />
          <FiltersMenu
            active={active}
            onToggleStatus={toggle}
            onResetStatuses={() => setActive(new Set())}
            onlyNoted={onlyNoted}
            setOnlyNoted={setOnlyNoted}
            onlyDiff={onlyDiff}
            setOnlyDiff={setOnlyDiff}
            hideEmpty={hideEmpty}
            setHideEmpty={setHideEmpty}
          />
          <button
            onClick={() => setMoneyMode((m) => !m)}
            title="Переключить, как считаются План/Факт/Δ: реальные деньги за закупку, или цена за единицу матрицы (кг и т.п.)"
            className={`btn h-10 shrink-0 whitespace-nowrap border transition-colors ${moneyMode ? 'border-brand-500 bg-brand-500/15 text-brand-300' : 'border-ink-600 bg-ink-900/60 text-fg-100 hover:border-ink-500'}`}
          >
            <span className={`h-1.5 w-1.5 rounded-full ${moneyMode ? 'bg-brand-400' : 'bg-slate-600'}`} />
            {moneyMode ? 'Общ. сумма закупки' : 'тенге за 1кг'}
          </button>
          {/* даты загрузки из iiko (только «Свои даты», подтверждение «ОК»): что загрузит «Обновить iiko»; месяц в шапке переходит на месяц этих дат */}
          <PeriodPicker periods={periods} value={loadPeriod ?? periodKey} onChange={chooseLoadPeriod} only="days" compact prefix="Выбрать период:" applyLabel="ОК"
            title={`За какие даты загрузить данные из iiko кнопкой «Обновить iiko»: ${periodTitle(loadPeriod ?? periodKey)}. Месяц проверки в шапке переключится на месяц этих дат.`} />
            <button onClick={runUpdate} disabled={syncing} title={`Обновить iiko: ${city || 'все города'}, ${periodTitle(loadPeriod ?? periodKey)}. Только закупки из iiko (матрица из Google-таблицы обновляется в «Сохранении матрицы»). Даты — слева, город и месяц проверки — в шапке.`}
              className="btn h-10 shrink-0 whitespace-nowrap bg-brand-500 text-white hover:bg-brand-600 disabled:opacity-60">
              <ISync width={16} height={16} className={syncing ? 'animate-spin' : ''} /> {syncing ? (updateStep || (updRunning ? 'Обновляю…' : 'Идёт обновление…')) : 'Обновить iiko'}
            </button>
          {/* Excel — в шапке страницы (рядом с матрицей, городом и точками), через портал */}
          {(() => {
            const excelBtn = (
              <button onClick={exportExcel} title="Скачать в Excel" className="btn h-10 shrink-0 border border-ink-600 bg-ink-900/60 text-fg-100 hover:border-ink-500">
                <IDownload width={16} height={16} /> Excel
              </button>
            )
            // места в шапке нет (первый рендер / другая страница) — кнопка остаётся здесь, чтобы Excel не пропадал
            return headerSlot ? createPortal(excelBtn, headerSlot) : excelBtn
          })()}
        </div>
        <UpdateProgress />
        {updMsg && !syncing && (
          <div className={`mt-3 chip ${updMsg.ok ? 'border-good/30 bg-good/10 text-good' : 'border-bad/30 bg-bad/10 text-bad'}`}>
            {updMsg.ok ? <ICheck width={13} height={13} /> : <IClose width={13} height={13} />}{updMsg.message}
          </div>
        )}
        <div className="mt-3 flex flex-wrap gap-2">
          {(active.size > 0 || onlyNoted || onlyDiff || hideEmpty || supplierFilter.size > 0 || productFilter.size > 0) && (
            <button
              onClick={() => { setActive(new Set()); setOnlyNoted(false); setOnlyDiff(false); setHideEmpty(false); setSupplierFilter(new Set()); setProductFilter(new Set()) }}
              className="chip border-ink-600 text-fg-500 hover:text-fg-300"
            >
              сбросить
            </button>
          )}
        </div>
      </div>

      {/* table — свой скролл-контейнер (max-h в vh, не завязан на пиксели
          шапки), чтобы шапка колонок надёжно прилипала внутри него; коробка
          занимает почти весь экран, так что внешняя страница обычно не
          скроллится сама и второго скролла на глаз не видно. */}
      <div className="card overflow-hidden p-0">
        <div ref={containerRef} className={`max-h-[70vh] overflow-y-auto ${colW ? 'overflow-x-auto' : 'overflow-x-hidden'}`}>
          <table className={`table-fixed ${colW ? '' : 'w-full max-w-[1060px]'}`} style={colW ? { width: colW.reduce((a, b) => a + b, 0) } : undefined}>
            {colW && <colgroup>{colW.map((w, i) => <col key={i} style={{ width: w }} />)}</colgroup>}
            <thead className="sticky top-0 z-10 border-b border-brand-500/20 bg-ink-850">
              <tr ref={headRowRef}>
                <Th onClick={() => setSortKey('restaurant')} sort={sort} k="restaurant" width={colW ? undefined : 'w-[8%]'} tight center resizer={resizer(0)}>Ресторан</Th>
                <Th onClick={() => setSortKey('supplier')} sort={sort} k="supplier" width={colW ? undefined : 'w-[13%]'} tight center resizer={resizer(1)}>Поставщик</Th>
                <Th onClick={() => setSortKey('product')} sort={sort} k="product" width={colW ? undefined : 'w-[16%]'} tight center longLabel resizer={resizer(2)}>Наименование/сырьё</Th>
                <Th onClick={() => setSortKey('plan')} sort={sort} k="plan" center width={colW ? undefined : 'w-[11%]'} longLabel resizer={resizer(3)}>Цена в тенге из матрицы сырья</Th>
                <Th onClick={() => setSortKey('sum')} sort={sort} k="sum" center width={colW ? undefined : 'w-[11%]'} longLabel resizer={resizer(4)}>Цена в тенге отчёт о закупках из iiko</Th>
                <Th onClick={() => setSortKey('diff')} sort={sort} k="diff" center width={colW ? undefined : 'w-[10%]'} resizer={resizer(5)}>Дельта</Th>
                <th className={`th relative text-center [overflow-wrap:anywhere] ${colW ? '' : 'w-[11%]'}`}>Статус{resizer(6)}</th>
                <th className={`th relative pl-[6px] pr-2 text-center [overflow-wrap:anywhere] ${colW ? '' : 'w-[6%]'}`}>Заметка{resizer(7)}</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => {
                const planVal = planOf(r), factVal = factOf(r), diffVal = diffOf(r)
                const colorMeta = r.rowColor ? ROW_COLORS.find((c) => c.id === r.rowColor) : null
                // Цветная строка не должна терять свой цвет при наведении —
                // раньше общий hover:bg-ink-800/40 перебивал любую цветовую
                // метку (оба правила бьют в один и тот же background-color,
                // и hover почти всегда побеждал). У цветных строк на ховере
                // усиливаем тот же цвет (rowBgHover), а не нейтральный.
                // >1 прайсованных вариантов одной пары (разные бренды под одним
                // iiko-названием, см. pairVariantsOf) — основная строка несёт
                // СРЕДНИЙ план и единственную закупку (она одна, в итоги идёт
                // один раз), а сами варианты — привязанные строки "└" под ней:
                // каждая со своим брендом, ценой и разницей с той же закупкой.
                // Это только отображение, в rows/итоги они не входят.
                const vs = r.variants && r.variants.length > 1 ? r.variants : null
                const variantRows = vs ? vs.map((v, i) => {
                  const { plan: vPlan, diff: vDiff } = variantPlanDiff(r, v.price, moneyMode)
                  return (
                    <tr key={`${r.id}-v${i}`} className={`text-fg-400 ${colorMeta ? colorMeta.rowBg : 'bg-ink-900/30'}`}>
                      <td className="td" />
                      <td className="td" />
                      <td className="td overflow-hidden px-2 text-[11px]">
                        <span className="flex items-center gap-1.5">
                          <span className="shrink-0 pl-2 text-fg-600">└</span>
                          <HoverName text={v.label ?? 'вариант без описания'} className="min-w-0 flex-1" />
                        </span>
                      </td>
                      <td className="td overflow-hidden whitespace-nowrap text-center text-xs tabnum text-fg-400">{money(vPlan)}</td>
                      <td className="td" />
                      <td className={`td overflow-hidden whitespace-nowrap text-center text-xs tabnum ${vDiff != null && vDiff > 0 ? 'text-good' : 'text-fg-400'}`}>
                        {vDiff != null ? signedMoney(vDiff) : ''}
                      </td>
                      <td className="td overflow-hidden text-center text-[10px] text-fg-600">вариант {i + 1} из {vs.length}</td>
                      <td className="td" />
                    </tr>
                  )
                }) : null
                return (
                <Fragment key={r.id}>
                <tr className={`row-hover ${colorMeta ? `${colorMeta.rowBg} ${colorMeta.rowBgHover}` : 'hover:bg-ink-800/40'} ${r.isTotalRow ? 'opacity-50 hover:opacity-100' : ''}`}>
                  <td className="td overflow-hidden px-2 text-fg-400"><HoverName text={venueLabel(r.restaurant)} /></td>
                  <td className="td overflow-hidden px-2 font-medium text-fg-100">
                    {/* Крупным — название из матрицы (если есть), мелким под ним —
                        как называется в iiko. Тот же порядок, что и у товара ниже. */}
                    <HoverName text={r.supplierLabel ?? r.supplier} />
                    {r.supplierLabel && <HoverName text={r.supplier} className="mt-0.5 block text-[11px] font-normal text-fg-500" />}
                  </td>
                  <td className="td overflow-hidden px-2 font-medium text-fg-100">
                    {r.status === 'nomatrix' || r.status === 'wrongSupplier' ? (
                      // Для этих двух статусов сам статус важнее конкретного
                      // названия — крупным текстом пишем "Нет в матрице"/
                      // "Заказ не по матрице", а что именно купили —
                      // отдельной мелкой серой строкой под ним (то же
                      // название, что раньше было бы крупным).
                      <>
                        <span className={STATUS_META[r.status].color}>{STATUS_META[r.status].label}</span>
                        <span className="mt-0.5 flex items-center gap-1 text-[11px] font-normal text-fg-500">
                          <HoverName text={packLabel(r) ? `${r.productLabel ?? r.product} - ${packLabel(r)}` : (r.productLabel ?? r.product)} className="min-w-0 flex-1" />
                          {starByRowKey.has(r.rowKey) && <FasovkaStar n={starByRowKey.get(r.rowKey)!} pack={r.pack} />}
                        </span>
                      </>
                    ) : r.unit == null ? (
                      // Позиция из матрицы, ещё не купленная в этом периоде — тут
                      // r.product уже и есть их название, отдельного iiko-имени
                      // нет вовсе (не покупали), под ним просто фасовка.
                      <>
                        <span className="flex items-center gap-1">
                          <HoverName text={r.product} className="min-w-0 flex-1" />
                          {starByRowKey.has(r.rowKey) && <FasovkaStar n={starByRowKey.get(r.rowKey)!} pack={r.pack} />}
                        </span>
                        {packLabel(r) && <HoverName text={packLabel(r)} className="mt-0.5 block text-[11px] font-normal text-fg-500" />}
                      </>
                    ) : r.productLabel || r.product !== r.productRaw ? (
                      // Крупным — название из матрицы, если товар с ней совпал,
                      // либо ручное переименование (Справочники → Товары), если
                      // совпадения нет, но название всё равно поправили руками —
                      // до этой правки тут ошибочно не показывалось вообще
                      // ничего, кроме самого переименования, без исходного
                      // iiko-имени под ним. Под названием мелким — как называется
                      // в iiko, и через тире фасовка — только для настоящих
                      // ассортиментов (isPackSensitive, пюре/ягоды в асс), где
                      // фасовка и есть разница между вариантами; для обычных
                      // товаров (например "Бобы Эдамаме фасоль") фасовку в этой
                      // строке не показываем вовсе — она тут просто упаковка,
                      // не различающий признак, попросили явно убрать такой шум.
                      <>
                        <span className="flex items-center gap-1">
                          <HoverName text={r.productLabel ?? r.product} className="min-w-0 flex-1" />
                          {starByRowKey.has(r.rowKey) && <FasovkaStar n={starByRowKey.get(r.rowKey)!} pack={r.pack} />}
                          {canEdit && r.ambiguousOptions && r.ambiguousOptions.length > 0 && (
                            <AmbiguousPicker options={r.ambiguousOptions} onPick={(v) => setAmbiguousChoice(r.rowKey, v)} />
                          )}
                        </span>
                        <HoverName
                          text={packLabel(r) ? `${r.productRaw} - ${packLabel(r)}` : r.productRaw}
                          className="mt-0.5 block text-[11px] font-normal text-fg-500"
                        />
                      </>
                    ) : (
                      // Ни совпадения с матрицей, ни ручного названия — обычно
                      // "голую" фасовку (кг/шт/л) тут не показываем, она ничего
                      // не уточняет. НО если это категория-ассортимент, голая
                      // фасовка означает, что iiko вообще не записал, какой
                      // именно вкус/вариант купили (например "Ягода в асс" —
                      // просто "кг", без ягоды) — это и есть причина, почему
                      // товар не сопоставился, так что лучше показать даже
                      // такую фасовку, чем молча скрыть саму неопределённость.
                      <>
                        <span className="flex items-center gap-1">
                          <HoverName text={r.product} className="min-w-0 flex-1" />
                          {starByRowKey.has(r.rowKey) && <FasovkaStar n={starByRowKey.get(r.rowKey)!} pack={r.pack} />}
                          {canEdit && r.ambiguousOptions && r.ambiguousOptions.length > 0 && (
                            <AmbiguousPicker options={r.ambiguousOptions} onPick={(v) => setAmbiguousChoice(r.rowKey, v)} />
                          )}
                        </span>
                        {packLabel(r) && <HoverName text={packLabel(r)} className="mt-0.5 block text-[11px] font-normal text-fg-500" />}
                      </>
                    )}
                  </td>
                  <td className="td overflow-hidden whitespace-nowrap text-center text-xs tabnum text-fg-400">
                    {planVal != null ? money(planVal) : '—'}
                    {vs && <span className="block text-[10px] text-fg-600">среднее из {vs.length}</span>}
                  </td>
                  <td className="td overflow-hidden whitespace-nowrap text-center text-xs tabnum text-fg-200">{factVal != null ? money(factVal) : <span className="text-fg-600">—</span>}</td>
                  <td className={`td overflow-hidden whitespace-nowrap text-center text-xs tabnum font-semibold ${diffVal != null && diffVal > 0 ? 'text-good' : 'text-fg-300'}`}>
                    {diffVal != null ? signedMoney(diffVal) : <span className="text-fg-600">—</span>}
                  </td>
                  {/* Статус — всегда одна строка (бейдж, без второй строки с
                      подсказкой под ним, как было раньше): высота строки
                      таблицы иначе гуляла от ряда к ряду (есть системная
                      подсказка/нет), и соседние колонки в той же строке
                      визуально "съезжали" друг с другом. Сама подсказка
                      никуда не делась — она теперь в Заметке, рядом со своей
                      же ручной заметкой, одним и тем же по смыслу значком. */}
                  <td className="td overflow-hidden text-center">
                    <StatusBadge status={r.status} className="!text-[10px] !px-2 !py-0.5" />
                  </td>
                  <td className="td relative overflow-visible px-1.5 text-center">
                    <span className="inline-flex items-center gap-1">
                      {edits.markChanges?.[r.rowKey] && (
                        // 20.12.2026: цвет/заметку перенесли сюда после правки накладной в iiko (другие кол-во/сумма) — «перепроверьте»;
                        // клик открывает окно «было → сейчас» с кнопкой «Проверено»
                        <button onClick={(e) => { const b = e.currentTarget.getBoundingClientRect(); setChangeRect({ top: b.top, bottom: b.bottom, right: b.right }); setOpenChangeFor(openChangeFor === r.rowKey ? null : r.rowKey); setOpenNoteFor(null) }}
                          title="Накладную в iiko поправили — нажмите, чтобы посмотреть, что изменилось" className="inline-flex shrink-0 text-warn hover:opacity-80"><WarnDot /></button>
                      )}
                      {r.note && <InfoTip text={r.note} align="left" />}
                      <NoteHoverTip text={r.userComment}>
                        {canEdit ? <button
                          onClick={() => { setOpenChangeFor(null); setOpenNoteFor(openNoteFor === r.rowKey ? null : r.rowKey); setDraft(r.userComment ?? '') }}
                          className={`inline-flex items-center gap-1 rounded-md px-1 py-1 hover:bg-ink-750 ${r.userComment || r.rowColor ? 'text-brand-300' : 'text-fg-500'}`}
                          // Не дублируем текст заметки нативным title — его
                          // уже показывает NoteHoverTip (мгновенно, без
                          // браузерной задержки в 1.5-2с), а родной title с
                          // ТЕМ ЖЕ текстом всё равно всплывал бы следом,
                          // выглядя как вторая, "запоздавшая" подсказка.
                          title={r.userComment ? undefined : 'Добавить заметку'}
                        >
                          {colorMeta && <span className={`h-2 w-2 rounded-full ${colorMeta.dot}`} />}
                          <IEdit width={13} height={13} />
                        </button> : (r.userComment || colorMeta) ? (
                          // только просмотр: заметку видно при наведении, изменить нельзя
                          <span className="inline-flex cursor-default items-center gap-1 px-1 py-1 text-fg-400">
                            {colorMeta && <span className={`h-2 w-2 rounded-full ${colorMeta.dot}`} />}
                            {r.userComment && <IEdit width={13} height={13} />}
                          </span>
                        ) : <span />}
                      </NoteHoverTip>
                    </span>
                    {canEdit && openNoteFor === r.rowKey && (
                      <div className="absolute right-2 top-full z-20 mt-1 w-64 rounded-xl border border-ink-600 bg-ink-800 p-3 text-left shadow-card">
                        <div className="mb-2 flex items-center justify-between">
                          <span className="text-xs font-medium text-fg-300">Заметка к строке</span>
                          <button onClick={() => setOpenNoteFor(null)} className="text-fg-500 hover:text-fg-300"><IClose width={14} height={14} /></button>
                        </div>
                        <textarea
                          autoFocus
                          rows={3}
                          value={draft}
                          onChange={(e) => setDraft(e.target.value)}
                          placeholder="Свой комментарий к этой закупке…"
                          className="w-full rounded-lg border border-ink-600 bg-ink-900/60 px-2 py-1.5 text-xs text-fg-100 placeholder:text-fg-600 focus:border-brand-500 focus:outline-none"
                        />
                        <div className="mt-2 flex items-center gap-1.5">
                          {ROW_COLORS.map((c) => (
                            <button
                              key={c.id}
                              onClick={() => setRowColor(r.rowKey, r.rowColor === c.id ? null : c.id)}
                              title={c.label}
                              className={`h-5 w-5 rounded-full ${c.dot} ${r.rowColor === c.id ? 'ring-2 ring-offset-2 ring-offset-ink-800 ring-fg-50' : 'opacity-70 hover:opacity-100'}`}
                            />
                          ))}
                          {r.rowColor && (
                            <button onClick={() => setRowColor(r.rowKey, null)} className="ml-1 text-[11px] text-fg-500 hover:text-fg-300">убрать</button>
                          )}
                        </div>
                        <div className="mt-2.5 flex justify-end gap-2">
                          <button
                            onClick={() => { setRowComment(r.rowKey, draft); setOpenNoteFor(null) }}
                            className="btn bg-brand-500 px-2.5 py-1 text-xs text-white hover:bg-brand-600"
                          >
                            Сохранить
                          </button>
                        </div>
                      </div>
                    )}
                  </td>
                </tr>
                {variantRows}
                </Fragment>
              )})}
            </tbody>
          </table>
          {shown.length === 0 && <div className="py-12 text-center text-sm text-fg-500">{noData ? 'За этот период данных ещё нет — выберите даты в «Выбрать период» и нажмите «Обновить iiko», чтобы загрузить закупки.' : 'Ничего не найдено по заданным фильтрам.'}</div>}
          {/* Невидимый сентинел для автоподгрузки по скроллу — рендерится, только
              пока есть что ещё подгружать, иначе IntersectionObserver продолжал
              бы наблюдать несуществующий "низ списка" без всякой нужды. */}
          {shown.length < filtered.length && <div ref={sentinelRef} className="h-px" />}
        </div>
      </div>
      {openChangeFor && changeRect && edits.markChanges?.[openChangeFor] && createPortal((() => {
        const key = openChangeFor
        const was = edits.markChanges![key].split('::')
        const now = key.split('::')
        const line = (k: string[]) => `${fmt1(Number(k[5]))} · ${fmt(Number(k[6]))} ₸`
        const H = 190
        const below = changeRect.bottom + 6 + H < window.innerHeight
        const top = below ? changeRect.bottom + 6 : Math.max(8, changeRect.top - 6 - H)
        const left = Math.max(8, Math.min(window.innerWidth - 264, changeRect.right - 256))
        return (
          <div className="fixed z-50 w-64 rounded-xl border border-ink-600 bg-ink-800 p-3 text-left shadow-card" style={{ top, left }}>
            <div className="mb-2 flex items-center justify-between">
              <span className="flex items-center gap-1.5 text-xs font-medium text-warn"><WarnDot /> Накладную в iiko поправили</span>
              <button onClick={() => setOpenChangeFor(null)} className="text-fg-500 hover:text-fg-300"><IClose width={14} height={14} /></button>
            </div>
            <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
              <span /><span className="text-fg-500">кол-во · сумма</span>
              <span className="text-fg-500">Было</span><span className="text-fg-400 line-through">{line(was)}</span>
              <span className="text-fg-500">Сейчас</span><span className="font-medium text-fg-100">{line(now)}</span>
            </div>
            <p className="mt-2 text-[11px] text-fg-500">Цвет и заметка остались. Перепроверьте строку.</p>
            {canEdit && (
              <button onClick={() => { ackMarkChange(key); setOpenChangeFor(null) }}
                className="mt-3 h-8 w-full rounded-lg bg-brand-500 text-xs font-medium text-white hover:bg-brand-400">Проверено</button>
            )}
          </div>
        )
      })(), document.body)}
    </div>
  )
}

function MiniStat({ label, value, tone, delay = 0 }: { label: string; value: string; tone: 'slate' | 'bad' | 'good'; delay?: number }) {
  const cls = tone === 'bad' ? 'text-bad' : tone === 'good' ? 'text-good' : 'text-fg-50'
  return (
    <div className="card card-hover animate-fade-up px-4 py-3" style={{ animationDelay: `${delay}ms` }}>
      <div className="text-[11px] text-fg-500">{label}</div>
      <div className={`mt-1 text-lg font-bold tabnum ${cls}`}>{value}</div>
    </div>
  )
}

/**
 * «Фильтры» — статусы (По матрице/Заказ не по матрице/Нет в матрице/Не
 * закупали) и три переключателя (С заметкой/Только расхождения/Скрыть
 * пустые), раньше всегда видимые отдельными чипами, прямой запрос — убрать
 * их из вечно занятого места под поиском и вызывать из одного выпадающего
 * меню, как и Поставщика/Товар (MultiSelectFilter) рядом, именно под этим
 * названием.
 */
function FilterCheckRow({ on, onClick, dot, label, title }: { on: boolean; onClick: () => void; dot: string; label: string; title?: string }) {
  return (
    <button
      onClick={onClick}
      title={title}
      className={`flex w-full items-start gap-2 px-3 py-1.5 text-left hover:bg-ink-800 ${on ? 'text-fg-50' : 'text-fg-300'}`}
    >
      <span className={`mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded border ${on ? 'border-brand-400 bg-brand-500/20' : 'border-ink-600'}`}>
        {on && <ICheck className="text-brand-300" width={11} height={11} />}
      </span>
      <span className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${dot}`} />
      <span className="min-w-0 flex-1 text-sm">{label}</span>
    </button>
  )
}

function FiltersMenu({
  active, onToggleStatus, onResetStatuses, onlyNoted, setOnlyNoted, onlyDiff, setOnlyDiff, hideEmpty, setHideEmpty,
}: {
  active: Set<Status>
  onToggleStatus: (s: Status) => void
  onResetStatuses: () => void
  onlyNoted: boolean
  setOnlyNoted: (v: boolean) => void
  onlyDiff: boolean
  setOnlyDiff: (v: boolean) => void
  hideEmpty: boolean
  setHideEmpty: (v: boolean) => void
}) {
  const [open, setOpen] = useState(false)
  const ref = useClickOutside(() => setOpen(false))

  const count = active.size + (onlyNoted ? 1 : 0) + (onlyDiff ? 1 : 0) + (hideEmpty ? 1 : 0)

  return (
    <div className="relative min-w-0 shrink" ref={ref}>
      <button
        onClick={() => setOpen((o) => !o)}
        className={`btn h-10 max-w-full justify-between gap-2 border text-sm ${count > 0 ? 'border-brand-500 bg-brand-500/10 text-brand-200' : 'border-ink-600 bg-ink-900/60 text-fg-100'} hover:border-ink-500`}
      >
        <span className="truncate">{count > 0 ? `Фильтры: ${count}` : 'Фильтры'}</span>
        <IChevron width={13} height={13} className={`shrink-0 text-fg-500 transition-transform ${open ? '-rotate-90' : 'rotate-90'}`} />
      </button>

      {open && (
        <div className="animate-scale-in absolute left-0 z-30 mt-2 w-72 origin-top-left overflow-hidden rounded-xl border border-ink-700 bg-ink-850 shadow-card">
          {count > 0 && (
            <button
              onClick={() => { onResetStatuses(); setOnlyNoted(false); setOnlyDiff(false); setHideEmpty(false) }}
              className="flex w-full items-center gap-1.5 border-b border-ink-700/60 px-3 py-2 text-left text-xs text-brand-300 hover:bg-ink-800"
            >
              <IClose width={12} height={12} /> сбросить ({count})
            </button>
          )}
          <div className="py-1">
            {STATUS_FILTERS.map((f) => (
              <FilterCheckRow key={f.id} on={active.has(f.id)} onClick={() => onToggleStatus(f.id)} dot={STATUS_META[f.id].dot} label={f.label} />
            ))}
          </div>
          <div className="border-t border-ink-700/60 py-1">
            <FilterCheckRow
              on={onlyNoted}
              onClick={() => setOnlyNoted(!onlyNoted)}
              dot="bg-brand-400"
              label="С заметкой"
              title="Только строки, где уже есть свой комментарий или цветовая метка"
            />
            <FilterCheckRow
              on={onlyDiff}
              onClick={() => setOnlyDiff(!onlyDiff)}
              dot="bg-brand-400"
              label="Убрать все 0"
              title="Скрыть строки, где дельта равна 0 (факт совпал с планом) — останутся только строки с реальной разницей"
            />
            <FilterCheckRow
              on={hideEmpty}
              onClick={() => setHideEmpty(!hideEmpty)}
              dot="bg-brand-400"
              label="Скрыть пустые"
              title="Скрыть позиции без факта вообще — «Не закупали» (сравнивать не с чем) — чтобы сократить список до того, что реально закупили"
            />
          </div>
        </div>
      )}
    </div>
  )
}

/** ★N рядом с названием товара — тот же товар+поставщик+ресторан встретился под другой фасовкой (см. starByRowKey). */
function FasovkaStar({ n, pack }: { n: number; pack: string }) {
  return (
    <span className="shrink-0 font-semibold text-brand-300" title={`Та же позиция у этого поставщика, но другая фасовка: ${pack || '—'}`}>★{n}</span>
  )
}

/**
 * ⚠ рядом с названием товара — Google-таблица сама записала под этой парой
 * поставщик+товар[+фасовка] НЕСКОЛЬКО разных вариантов (разную цену и/или
 * название), и синк не может угадать, какой из них реально купили в этом
 * периоде (iiko не различает бренд/вариант — см. matching.ambiguous,
 * sheets.js). Клик открывает список вариантов; выбор — ИМЕННО на эту
 * закупку (setAmbiguousChoice по rowKey), не навсегда и не на всю пару:
 * та же пара в другой закупке/другом месяце показывает ⚠ заново, пока не
 * выбрана отдельно (прямое требование — решать прямо на строке, по
 * периоду, а не общим правилом в Справочниках).
 */
function AmbiguousPicker({ options, onPick }: { options: AmbiguousVariant[]; onPick: (v: AmbiguousVariant) => void }) {
  const ref = useRef<HTMLButtonElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)

  useEffect(() => {
    if (!pos) return
    const close = () => setPos(null)
    document.addEventListener('mousedown', close)
    window.addEventListener('scroll', close, true)
    return () => { document.removeEventListener('mousedown', close); window.removeEventListener('scroll', close, true) }
  }, [pos])

  const toggle = (e: ReactMouseEvent) => {
    e.stopPropagation()
    if (pos) { setPos(null); return }
    const el = ref.current
    if (!el) return
    const r = el.getBoundingClientRect()
    const m = 10, WIDTH = 260
    const left = Math.max(m + WIDTH / 2, Math.min(window.innerWidth - m - WIDTH / 2, r.left + r.width / 2))
    setPos({ left, top: r.bottom + 6 })
  }

  return (
    <button
      ref={ref}
      type="button"
      onClick={toggle}
      title="В таблице несколько вариантов этого товара — неизвестно, какой купили. Нажмите, чтобы выбрать."
      className="shrink-0 rounded px-1 text-xs font-semibold leading-none text-amber-400 hover:bg-ink-750"
    >
      ⚠
      {pos && createPortal(
        <div
          onMouseDown={(e) => e.stopPropagation()}
          style={{ position: 'fixed', left: pos.left, top: pos.top, width: 260, transform: 'translateX(-50%)' }}
          className="z-[100] rounded-xl border border-ink-600 bg-ink-800 p-2 text-left shadow-xl"
        >
          <div className="mb-1.5 px-1 text-[11px] text-fg-400">В таблице несколько вариантов — какой купили?</div>
          {options.map((o, i) => (
            <button
              key={i}
              type="button"
              onClick={() => { onPick(o); setPos(null) }}
              className="block w-full rounded-lg px-2 py-1.5 text-left text-xs text-fg-100 hover:bg-ink-700"
            >
              {o.label ?? '(без названия)'} — {money(o.price)}
            </button>
          ))}
        </div>,
        document.body,
      )}
    </button>
  )
}

/**
 * Показывает свою заметку по наведению (портал, та же механика, что и у
 * InfoTip) — раньше её можно было прочитать только кликом (открыть
 * редактор) или browser-тайтлом (медленный, без переносов строк). Без
 * текста — просто прозрачная обёртка, ничего не добавляет.
 */
function NoteHoverTip({ text, children }: { text: string | null; children: ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null)
  const [tip, setTip] = useState<{ left: number; top: number; below: boolean } | null>(null)
  if (!text) return <>{children}</>

  const TIP_WIDTH = 240
  const open = () => {
    const el = ref.current
    if (!el) return
    const r = el.getBoundingClientRect()
    const m = 10
    const left = Math.max(m + TIP_WIDTH / 2, Math.min(window.innerWidth - m - TIP_WIDTH / 2, r.left + r.width / 2))
    const below = r.bottom + 100 < window.innerHeight
    const top = below ? r.bottom + 8 : r.top - 8
    setTip({ left, top, below })
  }
  const close = () => setTip(null)

  return (
    <span ref={ref} className="inline-flex" onMouseEnter={open} onMouseLeave={close}>
      {children}
      {tip && createPortal(
        <div
          style={{
            position: 'fixed', left: tip.left, top: tip.top, width: TIP_WIDTH,
            transform: `translateX(-50%) ${tip.below ? '' : 'translateY(-100%)'}`,
          }}
          className="pointer-events-none z-[100] whitespace-pre-wrap rounded-lg border border-ink-600 bg-ink-800 px-3 py-2 text-xs font-normal leading-relaxed text-fg-200 shadow-xl"
        >
          {text}
        </div>,
        document.body,
      )}
    </span>
  )
}

// longLabel — для заголовков-фраз в несколько слов (не просто "Товар"/
// "План", а "Цена в тенге из матрицы сырья" и т.п.): сплошные ЗАГЛАВНЫЕ +
// широкий трекинг (обычный .th) на трёх свёрнутых строках читаются плохо и
// выглядят неряшливо — попросили сделать "красивее". Для таких заголовков
// отключаем uppercase/tracking-wider и даём более плотный межстрочный
// интервал, оставляя обычным коротким подписям (Ресторан, Статус…) прежний
// вид без изменений.
function Th({ children, onClick, sort, k, right, center, width, tight, longLabel, resizer }: { children: React.ReactNode; onClick: () => void; sort: { key: string; dir: number }; k: string; right?: boolean; center?: boolean; width?: string; tight?: boolean; longLabel?: boolean; resizer?: ReactNode }) {
  const on = sort.key === k
  return (
    <th className={`th relative hover:text-fg-300 ${right ? 'text-right' : center ? 'text-center' : ''} ${tight ? 'px-2' : ''} ${longLabel ? 'normal-case tracking-normal leading-snug' : ''} ${width ?? ''}`}>
      {/* узкая колонка: текст переносится по любому месту, значок сортировки не наезжает на соседнюю колонку */}
      <span className={`inline-flex max-w-full cursor-pointer items-center gap-1.5 ${right ? 'flex-row-reverse' : ''}`} onClick={onClick}>
        <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
        {on ? (
          sort.dir === 1
            ? <IArrowUp width={15} height={15} className="shrink-0 text-brand-300" />
            : <IArrowDown width={15} height={15} className="shrink-0 text-brand-300" />
        ) : <ISort width={15} height={15} className="shrink-0 text-fg-400" />}
      </span>
      {resizer}
    </th>
  )
}

/** Жёлтый кружок с «!» ровно по центру (картинкой, а не буквой — буква в шрифте сидит не по центру) */
function WarnDot() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="8" fill="currentColor" />
      <rect x="7" y="3.5" width="2" height="6" rx="1" fill="#1a1206" />
      <circle cx="8" cy="12" r="1.1" fill="#1a1206" />
    </svg>
  )
}
