import { ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { fmt, norm, normPack, matchRestaurant, linkTargets, capitalize, scopedMatching, withSupplierLinks, ProductLink, SupplierLink, parseDataset, computeRows, anySupplierAlias, supplierAliasFor, isExcludedPair } from '../lib/data'
import { useEdits, CatalogChange } from '../lib/edits'
import { useAuth, levelOf, can } from '../lib/auth'
import { fetchPeriods, fetchDataset } from '../lib/api'
import { rankSimilar } from '../lib/fuzzy'
import { Section, InfoTip, Checkbox } from '../components/ui'
import { EditableText } from '../components/EditableCell'
import ProductLabelSuggest from '../components/ProductLabelSuggest'
import HoverName from '../components/HoverName'
import { ISearch, IFilter, IChevron, IReset, IStore, IDatabase, IPin, ICheck, IAlert } from '../components/icons'
import { UnsavedBar, ChangesDialog } from '../components/UnsavedChanges'

type Tab = 'suppliers' | 'products' | 'venues'
type SupplierFilter = 'all' | 'new' | 'changed'

/**
 * Мгновенная подсказка по наведению (портал, та же механика, что у InfoTip/
 * HoverName) — вместо нативного title: тот почти наверняка ВСЕ РАВНО
 * всплывёт следом, с задержкой браузера в 1.5-2с, и будет выглядеть второй,
 * запоздавшей подсказкой поверх уже показанной (ровно так однажды и
 * спутало в Проверке цен — см. заметку к строке там же).
 */
function HoverTip({ text, children }: { text: string; children: ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null)
  const [tip, setTip] = useState<{ left: number; top: number; below: boolean } | null>(null)
  const TIP_WIDTH = 260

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

export default function DataEditor() {
  const {
    edits, rows, renameSupplier, setVenue,
    acknowledgeSupplier, unacknowledgeSupplier, setProductLink, setProductLinks, pendingProductLinks, stageProductLink,
    suppliers: suppliersBase, restaurants, matching: matchingBase, setSupplierLinks, manualMode, enableManualMode, status,
    catalogDirty, catalogChanges, savingCatalog, saveCatalog, revertCatalog, revertAllCatalog, lastSavedAt,
  } = useEdits()
  // матрица + ручные привязки поставщиков из программы (см. withSupplierLinks в lib/data.ts)
  const matching = useMemo(() => withSupplierLinks(matchingBase, edits, manualMode), [matchingBase, edits.supplierLinks, edits.venueOverrides, manualMode])
  // Несохранённые правки: окно «было → станет» (UnsavedChanges.tsx) и индекс «какие строки таблиц они задевают» —
  // для пометки «изменено · отменить» прямо в строке и для фильтра «Изменённые»
  const [reviewOpen, setReviewOpen] = useState(false)
  const changeIdx = useMemo(() => {
    const sup = new Map<string, CatalogChange[]>(), ven = new Map<string, CatalogChange[]>(), unm = new Map<string, CatalogChange[]>(), tgt = new Map<string, CatalogChange[]>()
    const add = (m: Map<string, CatalogChange[]>, k: string, c: CatalogChange) => { const a = m.get(k) ?? []; if (!a.includes(c)) a.push(c); m.set(k, a) }
    for (const c of catalogChanges) {
      for (const r of c.refs) {
        if (r.field === 'supplierRenames' || r.field === 'acknowledgedSuppliers') add(sup, norm(r.key), c)
        else if (r.field === 'supplierLinks') add(sup, r.key.split('::').slice(1).join('::'), c)
        else if (r.field === 'venueOverrides' || r.field === 'newVenues') add(ven, r.key, c)
        else add(unm, r.key, c)
      }
      for (const t of c.targets ?? []) add(tgt, t, c)
    }
    return { sup, ven, unm, tgt }
  }, [catalogChanges])
  // правки компании; при выбранной точке — только привязки этой точки (иначе «отменить» задело бы и другие точки)
  const supplierChanged = (name: string): CatalogChange['refs'] => {
    const pre = editorRestaurant ? `${norm(matchRestaurant(edits, editorRestaurant))}::` : ''
    return (changeIdx.sup.get(norm(name)) ?? []).flatMap((c) => c.refs).filter((r) =>
      r.field === 'supplierLinks' ? r.key.split('::').slice(1).join('::') === norm(name) && (!pre || r.key.startsWith(pre))
        : (r.field === 'supplierRenames' || r.field === 'acknowledgedSuppliers') && norm(r.key) === norm(name))
  }
  // правки одной строки «Закупки нет в матрице» — только её ключ (массовая правка на сотни привязок целиком не откатывается)
  const unmatchedChanged = (key: string): CatalogChange['refs'] => (changeIdx.unm.get(key) ?? []).flatMap((c) => c.refs).filter((r) => r.key === key)
  const rowTargetKey = (r: { restaurantNorm: string; supplierNorm: string; productSegment: string }) => `${r.restaurantNorm}::${r.supplierNorm}::${r.productSegment}`
  // «изменено · отменить» — отменяет только несохранённые изменения этой строки
  const ChangedMark = ({ refs }: { refs: CatalogChange['refs'] }) => refs.length ? (
    <button onClick={() => revertCatalog(refs)} disabled={savingCatalog} title="Отменить несохранённое изменение этой строки"
      className="mt-1 inline-flex items-center gap-1.5 text-[11px] text-brand-300 hover:text-bad">
      <span className="h-1.5 w-1.5 rounded-full bg-brand-400" />изменено · отменить
    </button>
  ) : null
  const changedBar = (on: boolean) => on ? <span className="absolute inset-y-1.5 left-0 w-[3px] rounded-r bg-brand-400" /> : null
  // Подсказки автопоиска (Компании/Товары) должны предлагать то, что уже
  // реально известно, даже когда включён тестовый режим "без матрицы" —
  // там `matching` подменяется на пустую специально, чтобы показать
  // приложение так, будто матрицы вообще нет, но подсказки при этом не
  // должны исчезать: печатаем "лос" — ищем среди уже известных названий
  // (настоящей матрицы), а не среди пустоты теста.
  // настоящая (синканная с Google-таблицей) матрица, а при её отсутствии — вшитая; раньше тут всегда брали вшитую,
  // из-за чего вкладки Астаны и подписи вкладок из таблицы в Справочниках не появлялись
  const realMatching = matchingBase
  const [tab, setTab] = useState<Tab>('suppliers')
  // Товары — не вкладка по умолчанию (открывается Компании), а расчёт
  // "уже известных названий за все периоды" (см. otherPeriodsRows ниже) —
  // самая дорогая часть Справочников; не считаем её, пока реально не
  // открыли Товары, чтобы заход на Справочники не платил эту цену просто
  // так. once true — остаётся true, дальше кэш живёт независимо от того,
  // переключаются ли обратно на другие вкладки.
  const [productsVisited, setProductsVisited] = useState(tab === 'products')
  useEffect(() => { if (tab === 'products') setProductsVisited(true) }, [tab])
  const [q, setQ] = useState('')
  const [limit, setLimit] = useState(60)
  const [sFilter, setSFilter] = useState<SupplierFilter>('all')
  // Выбор точки — верхнеуровневый фильтр, общий для Компаний и Товаров (в
  // т.ч. «Нет в матрице»), не только для Товаров, как было раньше. Пусто —
  // вся сеть, как и было. При выборе точки список Компаний показывает
  // только тех, кто реально привозит что-то именно в неё (со своим счётом
  // позиций), а клик по компании переключает на Товары с поиском по этой
  // же компании — так видно сразу и что она везёт в эту точку, и что из
  // этого «нет в матрице» именно здесь.
  const [editorRestaurant, setEditorRestaurant] = useState('')

  // Фильтр Товаров (значок слева от строки поиска). Название и Фасовка — оба
  // чек-лист с поиском внутри, как в Google Sheets (значений в каждом не
  // так много, чтобы это было неудобно). Каждая категория — раскрывающаяся
  // секция (открыта максимум одна), а то чек-листы сами по себе длинные и
  // раздували бы панель целиком.
  const [filterOpen, setFilterOpen] = useState(false)
  // «Нет в матрице» свёрнута по умолчанию — список может быть длинным
  // (десятки закупок), а внимания требует не постоянно, только когда
  // реально нужно кого-то привязать.
  const [unmatchedOpen, setUnmatchedOpen] = useState(false)
  // «Без названия в iiko» — тоже свёрнута по умолчанию, по тем же причинам.
  const [noNameOnly, setNoNameOnly] = useState(false)  // «Без названия в iiko» — показать только строки с пустой колонкой E
  const [pChangedOnly, setPChangedOnly] = useState(false) // Товары: только строки с несохранёнными изменениями
  const [filterSection, setFilterSection] = useState<'restaurant' | 'name' | 'pack' | null>(null)
  const [excludedRestaurant, setExcludedRestaurant] = useState<Set<string>>(new Set())
  const [excludedName, setExcludedName] = useState<Set<string>>(new Set())
  const [excludedPack, setExcludedPack] = useState<Set<string>>(new Set())
  const filterRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const h = (e: MouseEvent) => { if (filterRef.current && !filterRef.current.contains(e.target as Node)) setFilterOpen(false) }
    document.addEventListener('mousedown', h)
    return () => document.removeEventListener('mousedown', h)
  }, [])

  const needle = q.trim().toLowerCase()

  // Компании для ОДНОЙ выбранной точки (см. editorRestaurant) — suppliersBase
  // (из parseDataset) считает позиции по всей сети сразу, без разбивки по
  // ресторану; здесь считаем заново из уже готовых `rows`, у каждой из
  // которых есть свой restaurant. null — ничего не выбрано, работаем как
  // раньше, по всей сети (suppliersBase).
  const suppliersForRestaurant = useMemo(() => {
    if (!editorRestaurant) return null
    const map = new Map<string, { name: string; count: number; isNew: boolean }>()
    for (const r of rows) {
      if (r.unit == null || r.restaurant !== editorRestaurant) continue
      const s = map.get(r.supplier) ?? { name: r.supplier, count: 0, isNew: anySupplierAlias(matching, r.supplier) == null }
      s.count++
      map.set(r.supplier, s)
    }
    return [...map.values()]
  }, [rows, editorRestaurant, matching])
  const suppliersBaseEffective = suppliersForRestaurant ?? suppliersBase

  // «Нет в справочнике» — учитываем ручную правку: отметили «это новый
  // поставщик» — строка больше не считается нерешённой.
  const isUnresolved = (name: string) =>
    !anySupplierAlias(matching, name) && !edits.acknowledgedSuppliers[name]

  const supplierCounts = useMemo(() => ({
    all: suppliersBaseEffective.length,
    new: suppliersBaseEffective.filter((s) => isUnresolved(s.name)).length,
  }), [suppliersBaseEffective, edits.acknowledgedSuppliers, matching])

  const suppliers = useMemo(() => {
    let list = needle ? suppliersBaseEffective.filter((s) => s.name.toLowerCase().includes(needle)) : suppliersBaseEffective
    if (sFilter === 'new') list = list.filter((s) => isUnresolved(s.name))
    if (sFilter === 'changed') list = list.filter((s) => supplierChanged(s.name).length > 0)
    return list
  }, [needle, edits.acknowledgedSuppliers, sFilter, suppliersBaseEffective, matching, changeIdx, editorRestaurant, edits.venueOverrides])

  // norm(каноническое название поставщика) -> отображаемое написание — то же
  // сопоставление, что строит computeRows в data.ts, нужно здесь отдельно
  // для показа поставщика человеческим написанием, а не нормализованным
  // куском ключа матрицы.
  const supplierDisplayByNorm = useMemo(() => {
    const map = new Map<string, string>()
    for (const canon of Object.values(realMatching.supplierAlias)) map.set(norm(canon), canon)
    return map
  }, [realMatching])
  const restaurantDisplayByNorm = useMemo(() => {
    const map = new Map<string, string>()
    // ключ — название в МАТРИЦЕ (учитывая привязку точки к вкладке), значение — название точки в приложении
    for (const r of restaurants) map.set(norm(matchRestaurant(edits, r.name)), r.name)
    return map
  }, [restaurants, edits.venueOverrides])

  // Вкладки/рестораны матрицы, которые можно выбрать для привязки точки из
  // iiko: norm-имя -> основное название. Матрица читает ВСЕ вкладки
  // таблицы (см. syncMatrix) — новая вкладка сразу появляется в списке. У
  // ранее синканной матрицы (без restaurantNames) список собираем по ключам.
  const matrixNames = useMemo(() => {
    const out = new Map<string, string>()
    for (const [n, d] of Object.entries(realMatching.restaurantNames ?? {})) out.set(n, d)
    if (out.size === 0) {
      for (const k of [...Object.keys(realMatching.planPairs), ...Object.keys(realMatching.planPairsByPack), ...Object.keys(realMatching.noPriceExact)]) {
        const n = k.split('::')[0]
        if (!out.has(n)) out.set(n, capitalize(n))
      }
      // без restaurantNames (матрицу ещё не синкали после обновления) настоящий регистр
      // известен только у точек приложения — подставляем их написание вместо «Ле дом»/«Цфк»
      for (const r of restaurants) if (out.has(norm(r.name))) out.set(norm(r.name), r.name)
    }
    return out
  }, [realMatching, restaurants])

  // вкладки матрицы для выбранного города: только вкладки таблицы этого города
  // (tabsByTarget пишет синк); без этих данных или для чужого города — все
  const tabOptions = (city: string, current: string) => {
    const t = realMatching.tabsByTarget
    const byCity = city === 'Астана' ? t?.astana : city === 'Алматы' ? t?.almaty : undefined
    const all = [...matrixNames.values()]
    const list = byCity && byCity.length ? all.filter((n) => byCity.some((x) => norm(x) === norm(n))) : all
    return [...new Set([...list, ...(current ? [current] : [])])].sort((a, b) => a.localeCompare(b))
  }

  // таблица с план-ценами ещё не синхронизирована — списка вкладок нет, выбирать нечего
  const noTabsYet = matrixNames.size === 0

  // Товары — теперь строятся ОТ МАТРИЦЫ, а не от закупок iiko: раньше шли
  // от факта покупки и искали его в матрице по точному совпадению текста;
  // источник истины теперь сама матрица (лист «Сырьё F»), а название из
  // iiko — то, что мы САМИ назначаем конкретной строке (см. Edits.
  // productLinks в data.ts) — одна компания может привезти два разных
  // товара под одним и тем же iiko-названием, различить их по голому
  // тексту нельзя. Одна строка — restaurant+supplier+товар матрицы (+
  // фасовка, если матрица прайсует её отдельно); дедуп "с фасовкой
  // побеждает плоскую запись" — та же логика, что уже строит computeRows
  // для строк "план есть, ещё не куплено" в Проверке цен.
  interface MatrixRow {
    key: string; restaurantNorm: string; restaurant: string
    supplierNorm: string; supplier: string
    productSegment: string; matrixLabel: string
    pack: string; plan: number | null
    noName: boolean  // колонка E в таблице пуста — название из iiko ещё не вписано (поле показываем пустым)
  }
  const matrixRows = useMemo(() => {
    // scopedMatching — та же матрица, но обрезанная до точек в
    // RESTAURANT_SCOPE (кэшируется по ссылке на matching, см. data.ts):
    // без этого ниже шёл полный проход по ~4000 ключам всей сети ради
    // ~500 реально нужных, и push() всё равно отбрасывал остальное.
    const m = scopedMatching(matching, linkTargets(edits))
    // Все строки матрицы: с ценой (planPairs*) и без цены (noPriceExact) —
    // человек должен видеть и вписывать название из iiko для любой строки
    // таблицы, а не только для прайсованных.
    const allKeys = new Set([...Object.keys(m.planPairsByPack), ...Object.keys(m.planPairs), ...Object.keys(m.noPriceExact)])
    const packBrokenDownPairKeys = new Set(
      Object.keys(m.planPairsByPack).map((k) => k.split('::').slice(0, 3).join('::')),
    )
    const result: MatrixRow[] = []
    for (const key of allKeys) {
      const [restaurantNorm, supplierNorm, productSegment, pack = ''] = key.split('::')
      if (!pack && packBrokenDownPairKeys.has(key)) continue
      const restaurant = restaurantDisplayByNorm.get(restaurantNorm)
      if (!restaurant) continue // ресторан вне текущего охвата приложения — не показываем
      const supplier = supplierDisplayByNorm.get(supplierNorm) ?? supplierNorm
      const matrixLabel = m.productLabels[key] ?? capitalize(productSegment)
      const noName = !!m.noIikoName?.[key]
      // пары, которые приложение сознательно не сверяет (свежие овощи и т.п.), без названия в iiko не предлагаем заполнять
      if (noName && (isExcludedPair(supplier, matrixLabel) || isExcludedPair(supplierNorm, matrixLabel))) continue
      result.push({
        key, restaurantNorm, restaurant, supplierNorm, supplier,
        productSegment, matrixLabel,
        pack, plan: m.planPairsByPack[key] ?? m.planPairs[key] ?? null,
        noName,
      })
    }
    return result
  }, [matching, restaurantDisplayByNorm, supplierDisplayByNorm])

  // «Настоящие» строки матрицы — НЕ зависят от тестового режима "без
  // матрицы" (там `matching` подменяется на пустую, и основной список
  // Товаров искусственно пустеет — так и задумано). Но подсказки для
  // привязки в «Нет в матрице» должны продолжать предлагать реально
  // известные товары даже тогда — тот же принцип, что и у остальных
  // автопоисков в этом файле (см. комментарий у realMatching в начале).
  const realMatrixRows = useMemo(() => {
    if (!productsVisited) return [] // нужно только для подсказок в Товарах — не считаем, пока вкладку не открыли
    const m = scopedMatching(realMatching, linkTargets(edits))
    const packBrokenDownPairKeys = new Set(
      Object.keys(m.planPairsByPack).map((k) => k.split('::').slice(0, 3).join('::')),
    )
    const result: { restaurant: string; supplierNorm: string; supplier: string; productSegment: string; matrixLabel: string }[] = []
    const push = (key: string, restaurantNorm: string, supplierNorm: string, productSegment: string) => {
      const restaurant = restaurantDisplayByNorm.get(restaurantNorm)
      if (!restaurant) return
      result.push({
        restaurant, supplierNorm, supplier: supplierDisplayByNorm.get(supplierNorm) ?? supplierNorm,
        productSegment, matrixLabel: m.productLabels[key] ?? capitalize(productSegment),
      })
    }
    for (const key of Object.keys(m.planPairsByPack)) {
      const [restaurantNorm, supplierNorm, productSegment] = key.split('::')
      push(key, restaurantNorm, supplierNorm, productSegment)
    }
    for (const key of Object.keys(m.planPairs)) {
      if (packBrokenDownPairKeys.has(key)) continue
      const [restaurantNorm, supplierNorm, productSegment] = key.split('::')
      push(key, restaurantNorm, supplierNorm, productSegment)
    }
    return result
  }, [productsVisited, realMatching, restaurantDisplayByNorm, supplierDisplayByNorm])

  // Варианты для назначения "нет в матрице -> товар из матрицы" — не
  // ограничиваем поставщиком: иногда закупка реально записана не за той
  // компанией (перепутали при вводе в iiko, или правда купили не у того,
  // кого назначили) — привязка сама по себе безопасна и в этом случае:
  // supplierCanon для сопоставления всегда берётся из САМОЙ закупки, не
  // из выбранной подсказки, так что если выбранный товар в матрице на
  // самом деле числится за другим поставщиком, после привязки это
  // корректно всплывёт как «заказ не по матрице», а не тихо подменится.
  // Один и тот же поставщик+товар нередко прайсован сразу у нескольких
  // ресторанов (лист «Сырьё F» — общий на всех) — при наведении на
  // подсказку показываем не только поставщика, но и для каких точек он
  // прайсован, чтобы сразу было видно, найдётся ли цена именно для
  // текущего ресторана, или только у других.
  const restaurantsByTarget = useMemo(() => {
    const map = new Map<string, Set<string>>()
    for (const row of realMatrixRows) {
      const key = `${row.supplierNorm}::${row.productSegment}`
      const set = map.get(key) ?? new Set<string>()
      set.add(row.restaurant)
      map.set(key, set)
    }
    return map
  }, [realMatrixRows])
  const allMatrixProductOptions = useMemo(() => {
    const seen = new Map<string, { label: string; targetProduct: string; supplierName: string }>()
    for (const row of realMatrixRows) {
      const dedupeKey = `${row.supplierNorm}::${row.productSegment}`
      if (seen.has(dedupeKey)) continue
      seen.set(dedupeKey, { label: row.matrixLabel, targetProduct: row.productSegment, supplierName: row.supplier })
    }
    // Поставщик дописывается всегда, не только когда текст товара реально
    // задвоен (подтверждено явно человеком) — он подсказывает, какая это
    // компания, даже когда названия у разных поставщиков просто ПОХОЖИ
    // (не идентичны, но легко перепутать на вид), а не только когда они
    // буквально совпадают — раньше в этом случае подсказка ничем не
    // отличалась от обычной, хотя разница ровно в поставщике.
    return [...seen.values()]
      .map((o) => ({ label: `${o.label} — ${o.supplierName}`, targetProduct: o.targetProduct }))
      .sort((a, b) => a.label.localeCompare(b.label))
  }, [realMatrixRows])

  // «Уже известные» названия из iiko — не только из просматриваемого
  // прямо сейчас периода, а из ВСЕХ периодов, что вообще есть в
  // приложении (май и июнь). То же самое название обычно повторяется
  // месяц к месяцу — если сейчас смотрим июнь, а купили только в мае,
  // это всё равно уже известное название, нет причин требовать покупку
  // именно в этом периоде, чтобы его подставить.
  //
  // Считается С EMPTY_EDITS и ОДИН РАЗ (пустые deps), не на каждую правку:
  // здесь нужен только r.productRaw (сырое название из iiko), а его edits
  // не меняют вообще (правки бьют только по отображаемому product/
  // matchedKey, не по productRaw). Раньше это гоняло полный computeRows по
  // всей матрице (buildDesignatedIndex + buildKnownFlatIndex — тысячи
  // ключей) на КАЖДУЮ правку — на реальных данных замерено ~35-85мс
  // синхронной работы за раз, и это и было причиной подвисания вкладки.
  // Дубликаты с "живыми" `rows` за текущий период (см. allKnownRows ниже)
  // не страшны — productRaw у них одинаковый вне зависимости от edits, а
  // Set/Map ниже и так дедуплицируют по значению. Не считаем вовсе, пока
  // не открыли Товары (см. productsVisited) — эта нужна только там.
  // раньше сюда добавлялись вшитые демо-периоды; программа больше не несёт чужих данных — известны строки только текущего периода
  const allKnownRows = rows

  // Автопоиск для колонки «Название из iiko» у строки матрицы — реально
  // встреченные в закупках названия, за оба периода, без ограничения
  // поставщиком (та же логика, что и выше для «Нет в матрице» — привязка
  // сама по себе безопасна, supplierCanon для сопоставления всегда берётся
  // из закупки, а не из подсказки, поставщик тут вообще ни на что не
  // влияет). Дедуп по самому тексту — список только текстов, без
  // поставщика: показывать его (даже во всплывающей табличке) только
  // захламляло список у дженериковых названий вроде "Ягода с/м в асс",
  // которые под тем же текстом привозит добрый десяток разных компаний.
  const allIikoNameOptions = useMemo(() => {
    const seen = new Set<string>()
    for (const r of allKnownRows) {
      if (r.unit == null) continue
      seen.add(r.productRaw)
    }
    return [...seen].sort((a, b) => a.localeCompare(b)).map((label) => ({ label }))
  }, [allKnownRows])

  // Уже НАЗНАЧЕННОЕ вручную название (для очистки старой привязки при
  // замене — см. commitMatrixIikoName) — обратный индекс по edits.
  // productLinks, считаем один раз, а не пересканированием на каждую
  // строку. Ключ — «ресторан::поставщик(канон)::targetProduct::фасовка»;
  // ресторан/поставщик/фасовка всегда берутся из самой строки матрицы
  // (link.restaurant/link.supplier/link.pack), пользователь их не вводит
  // вручную — это просто не даёт одинаковому тексту у разных ресторанов/
  // поставщиков/разных товаров-ассортиментов "слипнуться" в одну привязку
  // (см. Edits.productLinks).
  const linkedRawNameByTarget = useMemo(() => {
    const map = new Map<string, string>()
    for (const link of Object.values(edits.productLinks)) {
      map.set(`${norm(link.restaurant)}::${norm(link.supplier)}::${norm(link.targetProduct)}::${link.pack}`, link.rawProduct)
    }
    return map
  }, [edits.productLinks])

  // Привязки той же пары "ресторан+поставщик+targetProduct", но БЕЗ
  // фасовки в ключе — нужны как запасной путь для linkedRawNameByTarget:
  // привязку для этой же строки матрицы могли завести НЕ отсюда, а через
  // «Нет в матрице» (там в ключ идёт фасовка САМОЙ ЗАКУПКИ, см.
  // stageUnmatchedLink), и эта фасовка совершенно не обязана совпадать с
  // фасовкой строки матрицы (row.pack) — живой случай: матрица прайсует
  // авокадо "за кг", а iiko пишет закупку "1 шт". Раньше из-за этого
  // привязку, заведённую через «Нет в матрице», тут было невозможно ни
  // увидеть, ни снять — точный ключ по row.pack просто не находил её.
  const linksByTargetGroup = useMemo(() => {
    const map = new Map<string, { pack: string; rawProduct: string }[]>()
    for (const link of Object.values(edits.productLinks)) {
      const key = `${norm(link.restaurant)}::${norm(link.supplier)}::${norm(link.targetProduct)}`
      const list = map.get(key) ?? []
      list.push({ pack: link.pack, rawProduct: link.rawProduct })
      map.set(key, list)
    }
    return map
  }, [edits.productLinks])

  // Сколько РАЗНЫХ фасовок матрица вообще знает под этим названием у этого
  // поставщика в этом ресторане. Больше одной — это ассортимент (разные
  // фасовки означают буквально разные товары, см. isAssortment в data.ts),
  // и тогда фасовку в ключе привязки трогать нельзя — только точный
  // запасной путь выше рискует перепутать привязку одной фасовки с другой.
  // Фасовка ровно одна — гадать не с чем, запасной путь безопасен.
  const packCountByTarget = useMemo(() => {
    const map = new Map<string, number>()
    for (const row of matrixRows) {
      const key = `${row.restaurantNorm}::${row.supplierNorm}::${row.productSegment}`
      map.set(key, (map.get(key) ?? 0) + 1)
    }
    return map
  }, [matrixRows])

  // Явная привязка для ЭТОЙ строки матрицы — точный ключ (фасовка строки
  // матрицы) побеждает, если нашёлся; иначе, когда для этого названия в
  // матрице только одна фасовка вообще, берём единственную привязку на эту
  // пару, даже если она хранится под другим текстом фасовки (см. выше).
  // Возвращает фасовку, под которой привязка РЕАЛЬНО лежит — она нужна,
  // чтобы снять её по точно тому же ключу, не выдумывая свой.
  const resolveExplicitLink = (row: MatrixRow): { rawProduct: string; pack: string } | null => {
    const exact = linkedRawNameByTarget.get(`${row.restaurantNorm}::${row.supplierNorm}::${row.productSegment}::${row.pack}`)
    if (exact) return { rawProduct: exact, pack: row.pack }
    const groupKey = `${row.restaurantNorm}::${row.supplierNorm}::${row.productSegment}`
    if ((packCountByTarget.get(groupKey) ?? 1) <= 1) {
      const candidates = linksByTargetGroup.get(groupKey) ?? []
      if (candidates.length === 1) return candidates[0]
    }
    return null
  }

  // Что РЕАЛЬНО подтягивается к этой строке матрицы прямо сейчас — не
  // только явные привязки (linkedRawNameByTarget), но и обычное прямое
  // совпадение текста, которое работает и без всякой привязки. Строим из
  // уже посчитанных `rows`: у каждой купленной позиции есть matchedKey —
  // ключ матрицы, который она реально притянула (см. Row.matchedKey и
  // resolveRowPlan) — тот же самый ключ, что у строки матрицы здесь.
  const matchedRawNamesByKey = useMemo(() => {
    const map = new Map<string, Set<string>>()
    for (const r of allKnownRows) {
      if (r.unit == null || !r.matchedKey || !r.productRaw) continue
      const set = map.get(r.matchedKey) ?? new Set<string>()
      set.add(r.productRaw)
      map.set(r.matchedKey, set)
    }
    return map
  }, [allKnownRows])

  // Отвязана ли строка вручную: для её собственного названия (совпадавшего по тексту) стоит отвязка — поле пустое
  const isDetached = (row: MatrixRow) => {
    const pk = (packCountByTarget.get(`${row.restaurantNorm}::${row.supplierNorm}::${row.productSegment}`) ?? 1) > 1 ? row.pack : ''
    const l = edits.productLinks[`${row.restaurantNorm}::${row.supplierNorm}::${row.productSegment}::${pk}`]
    return !!l && l.targetProduct === ''
  }

  const commitMatrixIikoName = (row: MatrixRow, displayedName: string, nextRaw: string) => {
    const next = nextRaw.trim()
    if (next === displayedName) return
    // То, что сейчас показано в поле, могло быть обычным прямым
    // совпадением текста (без всякой привязки) — тогда снимать нечего.
    // Явную старую привязку (если реально была) ищем отдельно по тому же
    // ключу строки матрицы, а не по тому, что было в поле — иначе при
    // замене названия рискуем не найти, что удалять. resolveExplicitLink
    // находит её, даже если она когда-то была заведена под другой
    // фасовкой (через «Нет в матрице») — и возвращает ИМЕННО тот ключ,
    // под которым она реально лежит, чтобы снять её точно, а не мимо.
    const explicit = resolveExplicitLink(row)
    if (explicit) setProductLink(`${row.restaurantNorm}::${row.supplierNorm}::${norm(explicit.rawProduct)}::${explicit.pack}`, null)
    // Фасовка строки матрицы в ключе привязки нужна, только если у этого
    // названия в матрице их вообще несколько (ассортимент) — а если она
    // одна, привязка без фасовки (плоский ключ) сработает для любой закупки
    // этого названия, независимо от того, как именно iiko у себя записал
    // фасовку (см. комментарий у packCountByTarget).
    const groupKey = `${row.restaurantNorm}::${row.supplierNorm}::${row.productSegment}`
    const packMatters = (packCountByTarget.get(groupKey) ?? 1) > 1
    const linkPack = packMatters ? row.pack : ''
    // ОТВЯЗКА: программа независима от матрицы — убрали/заменили название, и закупки под СТАРЫМ
    // названием больше к этой строке не цепляются, даже если оно совпадает с матрицей по тексту.
    // Отвязка = привязка с пустым targetProduct (см. DETACHED в data.ts). Нужна только для названий,
    // которые совпадали по тексту (иначе без привязки они и так не совпадут).
    const oldNames = new Set<string>([...(matchedRawNamesByKey.get(row.key) ?? []), ...(explicit ? [explicit.rawProduct] : []), displayedName])
    for (const name of oldNames) {
      if (!name || norm(name) === norm(next) || norm(name) !== row.productSegment) continue
      setProductLink(`${row.restaurantNorm}::${row.supplierNorm}::${norm(name)}::${linkPack}`, { targetProduct: '', supplier: row.supplier, rawProduct: name, pack: linkPack, restaurant: row.restaurant })
    }
    if (next) {
      setProductLink(`${row.restaurantNorm}::${row.supplierNorm}::${norm(next)}::${linkPack}`, { targetProduct: row.productSegment, supplier: row.supplier, rawProduct: next, pack: linkPack, restaurant: row.restaurant })
    }
  }

  // «Перейти на ручной режим»: фиксируем текущие привязки товаров И поставщиков (то, что сейчас сопоставляется
  // автоматически — по тексту, алиасам таблицы или похожему названию), сохраняем и выключаем автоматику.
  const [switching, setSwitching] = useState(false)
  const statusLoaded = status != null
  const authUser = useAuth().user
  // роль 4: «Справочники» только смотреть — поля и кнопки правок в таблицах выключены (fieldset disabled), сервер тоже не примет правку
  const readOnly = !can.edit(levelOf(authUser))
  // Однократная «заморозка» связей (версия 2): проходим ВСЕ периоды с сервера в прежнем автоматическом режиме и
  // записываем в программу то, что раньше находилось само — товары (по тексту: «По матрице» и «Заказ не по матрице»)
  // и поставщиков (по алиасам таблицы/похожему названию). Потом включаем флаг. Дальше автоматики нет.
  const goManual = async () => {
    const list = await fetchPeriods()
    if (!list) throw new Error('не получили список периодов')
    const prodItems: { key: string; value: ProductLink }[] = []
    const supItems: { key: string; value: SupplierLink }[] = []
    const seenP = new Set<string>(), seenS = new Set<string>()
    const autoMatching = withSupplierLinks(matchingBase, edits, false) // прежнее автоматическое сопоставление поставщиков
    for (const p of list ?? []) {
      const data = await fetchDataset(p.period)
      if (!data || !data.restaurants) throw new Error(`период ${p.period} не загрузился`)
      const parsedP = parseDataset(data)
      const autoRows = computeRows(parsedP.base, edits, matchingBase, parsedP.restaurants, false)
      for (const r of autoRows) {
        if (!r.supplier || r.unit == null) continue
        const restKey = norm(matchRestaurant(edits, r.restaurant))
        const canon = supplierAliasFor(autoMatching, matchRestaurant(edits, r.restaurant), r.supplier)
        if (canon && (!autoMatching.supplierOrder || autoMatching.supplierOrder[`${restKey}::${norm(canon)}`] != null)) {
          const sk = `${restKey}::${norm(r.supplier)}`
          if (!edits.supplierLinks[sk] && !seenS.has(sk)) { seenS.add(sk); supItems.push({ key: sk, value: { restaurant: r.restaurant, rawSupplier: r.supplier, canon } }) }
        }
        if (!r.productRaw || (r.status !== 'ok' && r.status !== 'wrongSupplier')) continue
        const supNorm = r.matchedKey ? r.matchedKey.split('::')[1] : norm(canon ?? r.supplier)
        const target = r.matchedKey ? r.matchedKey.split('::')[2] : norm(r.productRaw)
        if (!supNorm || !target) continue
        const packKey = r.isPackSensitive && r.pack ? normPack(r.pack) : ''
        const key = `${restKey}::${supNorm}::${norm(r.productRaw)}::${packKey}`
        if (edits.productLinks[key] || seenP.has(key)) continue
        seenP.add(key)
        prodItems.push({ key, value: { targetProduct: target, supplier: supplierDisplayByNorm.get(supNorm) ?? supNorm, rawProduct: r.productRaw, pack: packKey, restaurant: r.restaurant } })
      }
    }
    // Строки матрицы с названием из колонки E, которых ещё ни разу не закупали (привязка «из закупки» их не создаёт):
    // тоже фиксируем — иначе «кому назначен товар» (Заказ не по матрице) потеряет таких поставщиков.
    const haveTriple = new Set<string>()
    for (const k of [...Object.keys(edits.productLinks), ...prodItems.map((i) => i.key)]) {
      const l = edits.productLinks[k] ?? prodItems.find((i) => i.key === k)?.value
      if (l?.targetProduct) haveTriple.add(k.split('::').slice(0, 2).join('::') + '::' + norm(l.targetProduct))
    }
    const names = matchingBase.restaurantNames ?? {}
    const matrixKeys = new Set([...Object.keys(matchingBase.planPairs), ...Object.keys(matchingBase.planPairsByPack), ...Object.keys(matchingBase.noPriceExact)])
    for (const k of matrixKeys) {
      if (matchingBase.noIikoName?.[k]) continue
      const [restN, supN, prodN] = k.split('::')
      if (!restN || !supN || !prodN || !names[restN]) continue
      const triple = `${restN}::${supN}::${prodN}`
      if (haveTriple.has(triple)) continue
      haveTriple.add(triple)
      prodItems.push({ key: `${triple}::`, value: { targetProduct: prodN, supplier: supplierDisplayByNorm.get(supN) ?? supN, rawProduct: prodN.charAt(0).toUpperCase() + prodN.slice(1), pack: '', restaurant: names[restN] } })
    }
    if (prodItems.length) setProductLinks(prodItems)
    if (supItems.length) setSupplierLinks(supItems)
    setSwitching(true)
  }
  // Ручной режим — единственный: при заходе администратора один раз (версия 2) фиксируем текущие связи
  // и включаем флаг. Дальше кнопок нет, всё вручную.
  const autoTried = useRef(false)
  useEffect(() => {
    if (autoTried.current || !statusLoaded || levelOf(authUser) < 6 || (status?.manualFreeze ?? 0) >= 3 || switching) return
    autoTried.current = true
    goManual().catch((e) => console.warn('Заморозка связей не удалась', e))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [statusLoaded, status?.manualFreeze, authUser?.role])
  useEffect(() => {
    if (!switching) return
    ;(async () => {
      const saved = await saveCatalog()
      const ok = saved && await enableManualMode()
      if (!ok) console.warn('Ручной режим не включён (нужны права администратора и сохранение связей)')
      setSwitching(false)
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [switching])

  // «Нет в матрице» — закупки этого периода, для которых ни прямое
  // совпадение текста, ни привязка не нашли ни строки в матрице вообще
  // (см. Row.status в data.ts). Отдельная секция: это либо реально новый
  // товар (предстоит завести в самой Google-таблице), либо просто
  // разошедшееся написание — тогда достаточно привязать эту закупку к уже
  // существующему товару из матрицы прямо здесь.
  interface UnmatchedRow {
    key: string; restaurant: string; supplier: string; supplierNorm: string; product: string; pack: string | null; count: number; note: string | null
  }
  // Раньше эта секция вообще не учитывала ни поиск, ни фильтр по ресторану
  // с Товаров (подтверждено человеком явно, что это мешает) — теперь оба
  // применяются: editorRestaurant (верхнеуровневый выбор точки) и needle
  // (тот же поиск, что и у Товаров) сужают список точно так же, как сами
  // Товары.
  // все закупки «нет в матрице» точки (без поиска) — для плитки «Требует внимания»; поиск — отдельно ниже
  const unmatchedAll = useMemo(() => {
    const groups = new Map<string, UnmatchedRow>()
    const hay = new Map<string, string>()
    for (const r of rows) {
      if (r.unit == null || r.status !== 'nomatrix') continue
      if (editorRestaurant && r.restaurant !== editorRestaurant) continue
      const supplierCanon = supplierAliasFor(matching, matchRestaurant(edits, r.restaurant), r.supplier) ?? r.supplier
      // И сырое название (как в iiko), и каноническое (как в матрице) —
      // переход "Товары →" из Компаний передаёт сюда каноническое, а сам
      // человек может искать и тем и другим текстом.
      const supplierNorm = norm(supplierCanon)
      const key = `${norm(matchRestaurant(edits, r.restaurant))}::${supplierNorm}::${norm(r.productRaw)}::${r.pack ? normPack(r.pack) : ''}`
      let g = groups.get(key)
      // note — та же подсказка, что resolveRowPlan уже готовит (у поставщика
      // есть цена по другой фасовке, но она не совпала) — объясняет, ПОЧЕМУ
      // не сошлось, а не просто "не сошлось". Раньше рядом ещё были кнопки
      // "похоже, это она" (угадывание по клику) — убрали: голая фасовка
      // ("кг" без уточнения) у товара-ассортимента ничего не говорит о
      // конкретном вкусе, и однажды подтверждённая привязка применялась бы
      // ко всем будущим закупкам с тем же текстом, даже если там на самом
      // деле другой вкус — слишком рискованно угадывать одним кликом.
      if (!g) {
        g = { key, restaurant: r.restaurant, supplier: r.supplier, supplierNorm, product: r.productRaw, pack: r.pack, count: 0, note: r.note }
        groups.set(key, g)
      }
      g.count++
      hay.set(key, `${hay.get(key) ?? ''}\n${r.restaurant}\n${r.supplier}\n${supplierCanon}\n${r.productRaw}\n${r.pack || ''}`.toLowerCase())
    }
    return { list: [...groups.values()], hay }
  }, [rows, matching, editorRestaurant, edits.venueOverrides])
  const unmatchedRows = useMemo(() => needle ? unmatchedAll.list.filter((g) => (unmatchedAll.hay.get(g.key) ?? '').includes(needle)) : unmatchedAll.list, [unmatchedAll, needle])

  // Строки матрицы без названия в iiko (столбец E пуст) теперь живут в общем списке Товаров
  // с пустым полем «Название из iiko» (MatrixRow.noName) — человек сам вписывает название.
  const noNameCount = useMemo(() => matrixRows.filter((r) => r.noName && (!editorRestaurant || r.restaurant === editorRestaurant)).length, [matrixRows, editorRestaurant])

  // Черновик, не применяется к rows сразу (см. Ctx.pendingProductLinks) —
  // строка остаётся в «Нет в матрице», пока не нажата общая «Сохранить»
  // (подтверждено явно: раньше привязка срабатывала мгновенно, строка
  // тут же пропадала из вида, и было не разобрать, то ли правда сохранилось,
  // то ли нет — теперь поле сразу показывает выбор, а список обновляется
  // только по кнопке).
  const stageUnmatchedLink = (u: UnmatchedRow, targetProduct: string | undefined) => {
    const pack = u.pack ? normPack(u.pack) : ''
    const key = u.key
    if (!targetProduct) { stageProductLink(key, null); return }
    // link.supplier — то же каноническое написание, что кладёт
    // commitMatrixIikoName (row.supplier = supplierDisplayByNorm...), не
    // сырое u.supplier (как было: iiko-поставщик "ИП Иванов..." вместо
    // канона "Ромашка") — linkedRawNameByTarget (обратный индекс для снятия
    // старой привязки при переименовании на вкладке Товары) ищет именно по
    // канону через row.supplierNorm, а норм(сырого названия) с ним не
    // совпадёт никогда — привязка, заведённая отсюда, просто не находилась
    // бы и оставалась бы висеть в edits.productLinks навсегда.
    const supplier = supplierDisplayByNorm.get(u.supplierNorm) ?? u.supplier
    stageProductLink(key, { targetProduct, supplier, rawProduct: u.product, pack, restaurant: u.restaurant })
  }

  // Значения для чек-листов «Ресторан», «Название» и «Фасовка» — как в
  // Google Sheets, список всех встречающихся значений (независимо от того,
  // что сейчас отфильтровано остальным — иначе список "прыгал" бы при
  // каждом изменении).
  const restaurantValues = useMemo(() => [...new Set(matrixRows.map((r) => r.restaurant))].sort((a, b) => a.localeCompare(b)), [matrixRows])
  const nameValues = useMemo(() => [...new Set(matrixRows.map((r) => r.matrixLabel))].sort((a, b) => a.localeCompare(b)), [matrixRows])
  const packValues = useMemo(() => [...new Set(matrixRows.map((r) => r.pack || '—'))].sort((a, b) => a.localeCompare(b)), [matrixRows])

  // Поиск бьёт и по фасовке, и по тому, что реально подтягивается из iiko
  // (см. matchedRawNamesByKey — прямое совпадение текста тоже считается,
  // не только явная привязка). Фильтр (значок слева от поиска) — ресторан
  // (чек-лист — выбрать одну точку и работать только по ней), название
  // (чек-лист), фасовка (чек-лист). «План» больше не фильтр — цена не
  // редактируется, смотреть диапазон незачем, поправить неверную цену
  // теперь можно только в самой Google-таблице.
  const matrixRowsFiltered = useMemo(() => {
    let list = matrixRows
    if (needle) {
      list = list.filter((r) => {
        const matched = [...(matchedRawNamesByKey.get(r.key) ?? [])].join(' ')
        return r.restaurant.toLowerCase().includes(needle) || r.supplier.toLowerCase().includes(needle) ||
          r.matrixLabel.toLowerCase().includes(needle) || r.pack.toLowerCase().includes(needle) || matched.toLowerCase().includes(needle)
      })
    }
    if (excludedRestaurant.size || excludedName.size || excludedPack.size) {
      list = list.filter((r) =>
        !excludedRestaurant.has(r.restaurant) && !excludedName.has(r.matrixLabel) && !excludedPack.has(r.pack || '—'))
    }
    if (editorRestaurant) list = list.filter((r) => r.restaurant === editorRestaurant)
    if (noNameOnly) list = list.filter((r) => r.noName)
    if (pChangedOnly) list = list.filter((r) => changeIdx.tgt.has(rowTargetKey(r)))
    return list
  }, [needle, noNameOnly, pChangedOnly, changeIdx, matrixRows, excludedRestaurant, excludedName, excludedPack, matchedRawNamesByKey, editorRestaurant])

  const activeFilterDims = (excludedRestaurant.size ? 1 : 0) + (excludedName.size ? 1 : 0) + (excludedPack.size ? 1 : 0)
  const resetAllFilters = () => { setExcludedRestaurant(new Set()); setExcludedName(new Set()); setExcludedPack(new Set()) }

  // Компании без справочника (potentially typos of an existing поставщик,
  // а не реально новый) — предупреждаем, но ничего не делаем автоматически:
  // "Объединить" убрали сознательно, тут только подсказка "проверьте matrix".
  const canonicalSupplierNames = useMemo(() => [...new Set(Object.values(realMatching.supplierAlias))], [realMatching])
  // Раньше это была обычная функция, вызываемая по два раза за строку (один
  // раз на проверку "есть ли подсказка", второй — чтобы её напечатать) и
  // пересчитывающая rankSimilar по всему справочнику заново при каждом
  // рендере DataEditor — даже когда ни список поставщиков, ни справочник не
  // менялись. Считаем один раз на видимую страницу и только для строк, где
  // подсказка реально показывается (нет канона, поставщик не подтверждён).
  const duplicateByName = useMemo(() => {
    const map = new Map<string, string | null>()
    for (const s of suppliers.slice(0, limit)) {
      if (anySupplierAlias(matching, s.name)) continue
      if (edits.acknowledgedSuppliers[s.name] === true) continue
      const top = rankSimilar(s.name, canonicalSupplierNames, (x) => x, 0.45)[0]
      map.set(s.name, top?.item ?? null)
    }
    return map
  }, [suppliers, limit, matching, edits.acknowledgedSuppliers, canonicalSupplierNames])
  // Автопоиск при переименовании — все уже известные названия (из матрицы
  // + уже введённые вручную правки), чтобы не плодить разные написания
  // одного и того же поставщика/товара: набрали "ази" — нашли "Азик Трейд",
  // даже если он уже был переименован кем-то другим, а не только в матрице.
  // Название компании из матрицы в поле «Компании»: если выбран поставщик из матрицы — это РУЧНАЯ ПРИВЯЗКА
  // (хранится в программе, не зависит от колонки D таблицы) для каждой точки, где компанию покупали и где этот
  // поставщик есть в матрице; пустое поле снимает ручные привязки; любой другой текст — как раньше, только подпись.
  const commitSupplierName = (raw: string, v: string) => {
    const value = v.trim()
    const canonical = canonicalSupplierNames.find((c) => c === value)
    const rests = new Set(allKnownRows.filter((r) => r.supplier === raw && (!editorRestaurant || r.restaurant === editorRestaurant)).map((r) => r.restaurant))
    const items: { key: string; value: SupplierLink | null }[] = []
    let linked = 0
    for (const rest of rests) {
      const restNorm = norm(matchRestaurant(edits, rest))
      const key = `${restNorm}::${norm(raw)}`
      if (canonical && matching.supplierOrder?.[`${restNorm}::${norm(canonical)}`] !== undefined) {
        items.push({ key, value: { restaurant: rest, rawSupplier: raw, canon: canonical } }); linked++
      } else if (edits.supplierLinks[key]) items.push({ key, value: null }) // старая привязка там, где нового поставщика нет в матрице, или пустое/иное значение — снимаем
    }
    if (items.length > 0) setSupplierLinks(items)
    if (canonical && linked === 0) window.alert(`«${canonical}» не найден в матрице ни у одной точки, где покупали «${raw}» — сохранено только как подпись.`)
    else if (canonical && linked < rests.size) window.alert(`Привязано в ${linked} из ${rests.size} точек: в остальных такого поставщика нет в матрице.`)
    renameSupplier(raw, canonical && linked > 0 ? '' : v)
  }

  const supplierNameSuggestions = useMemo(
    () => [...new Set([...canonicalSupplierNames, ...Object.values(edits.supplierRenames)])].sort((a, b) => a.localeCompare(b)).map((label) => ({ label })),
    [canonicalSupplierNames, edits.supplierRenames],
  )

  const venues = useMemo(
    () => (needle ? restaurants.filter((r) => r.name.toLowerCase().includes(needle) || (r.alias ?? '').toLowerCase().includes(needle) || r.city.toLowerCase().includes(needle)) : restaurants),
    [needle, restaurants],
  )

  const shown = tab === 'suppliers' ? suppliers.slice(0, limit)
    : tab === 'products' ? matrixRowsFiltered.slice(0, limit)
    : venues.slice(0, limit)
  const total = tab === 'suppliers' ? suppliers.length
    : tab === 'products' ? matrixRowsFiltered.length
    : venues.length

  return (
    <div className="space-y-5">
      {/* intro + actions */}
      <div className="card flex flex-wrap items-center justify-between gap-4 p-4">
        <div className="flex items-start gap-3">
          <span className="grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-brand-500/10 text-brand-300"><IDatabase width={18} height={18} /></span>
          <div>
            <div className="flex items-center gap-2 text-sm font-semibold text-fg-50">
              Справочники
              <InfoTip text="Здесь сверяем названия компаний, товаров и точек: как они приходят из iiko — и как записаны в матрице план-цен." />
            </div>
            <p className="mt-0.5 max-w-2xl text-xs text-fg-500">
              {readOnly ? 'Здесь видно, как названия из iiko связаны с матрицей: компании, товары и точки. У вашей роли — только просмотр.'
                : 'Здесь связываются названия из iiko с матрицей: компании, товары и точки. Изменения видите только вы, пока не нажмёте «Сохранить» внизу страницы.'}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!(realMatching.tabsByTarget?.astana?.length) && (
            <span className="chip border-warn/40 bg-warn/10 text-warn" title="Вкладки таблицы Астаны ещё не прочитаны: нажмите «Обновить матрицу» в «Сохранении матрицы»">Таблица Астаны не загружена</span>
          )}
          {!!realMatching.tabsByTarget && !realMatching.tabTitles && (
            <span className="chip border-warn/40 bg-warn/10 text-warn" title="Нажмите «Обновить матрицу» в «Сохранении матрицы», чтобы названия вкладок стали как в таблице">Названия вкладок устарели</span>
          )}
          {readOnly ? (
            <span className="chip border-ink-600 bg-ink-800/70 text-fg-300" title="У вашей роли «Справочники» только для просмотра: привязки делает роль 5 или 6">Только просмотр</span>
          ) : catalogDirty || savingCatalog ? (
            <button onClick={() => setReviewOpen(true)} className="chip border-warn/40 bg-warn/10 text-warn hover:bg-warn/20" title="Показать, что изменено и не сохранено">
              <span className="h-1.5 w-1.5 rounded-full bg-warn" /> Не сохранено: {fmt(catalogChanges.length)} · посмотреть
            </button>
          ) : (
            <span className="chip border-good/30 bg-good/10 text-good"><ICheck width={12} height={12} /> {lastSavedAt ? `Сохранено в ${new Date(lastSavedAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}` : 'Все изменения сохранены'}</span>
          )}
        </div>
      </div>

      <Section title={undefined} right={undefined}>
        {/* Что требует внимания — плитки ведут на нужную вкладку с уже включённым фильтром */}
        {(() => {
          const tiles = [
            { n: supplierCounts.new, title: 'Компании нет в справочнике', hint: 'Есть приход в iiko, но нет поставщика в матрице', go: () => { setTab('suppliers'); setSFilter('new'); setQ(''); setLimit(60) } },
            { n: unmatchedAll.list.length, title: 'Закупки нет в матрице', hint: 'привязать к товару матрицы', go: () => { setTab('products'); setUnmatchedOpen(true); setQ(''); setLimit(60) } },
            { n: noNameCount, title: 'Строки матрицы без названия из iiko', hint: 'вписать, как товар называется в iiko', go: () => { setTab('products'); setUnmatchedOpen(false); setNoNameOnly(true); setPChangedOnly(false); setQ(''); setLimit(60) } },
          ].filter((t) => t.n > 0)
          return tiles.length ? (
            <div className="mb-4">
              <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-fg-400"><IAlert width={13} height={13} className="text-warn" /> Требует внимания{editorRestaurant ? ` · ${editorRestaurant}` : ''}</div>
              <div className="grid gap-2 sm:grid-cols-3">
                {tiles.map((t) => (
                  <button key={t.title} onClick={t.go} className="group rounded-xl border border-ink-700 bg-ink-900/40 px-3 py-2.5 text-left transition-colors hover:border-warn/40 hover:bg-warn/[0.05]">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="text-sm text-fg-100">{t.title}</span>
                      <span className="tabnum text-lg font-semibold text-warn">{fmt(t.n)}</span>
                    </div>
                    <div className="mt-0.5 flex items-center justify-between gap-2 text-[11px] text-fg-500">{t.hint}<IChevron width={12} height={12} className="shrink-0 text-fg-600 transition-transform group-hover:translate-x-0.5" /></div>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="mb-4 flex items-center gap-2 rounded-xl border border-good/20 bg-good/[0.05] px-3 py-2 text-sm text-good"><ICheck width={14} height={14} /> Всё разобрано: все компании и закупки привязаны{editorRestaurant ? ` в «${editorRestaurant}»` : ''}</div>
          )
        })()}
        {/* вкладки · точка · фильтр · поиск — одна строка */}
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex gap-1 rounded-lg bg-ink-800/70 p-1">
              <button onClick={() => { setTab('suppliers'); setLimit(60) }} className={`btn h-8 px-3 text-xs ${tab === 'suppliers' ? 'bg-ink-700 text-fg-50' : 'text-fg-400'}`}>Компании ({fmt(suppliersBaseEffective.length)})</button>
              <button onClick={() => { setTab('products'); setLimit(60) }} className={`btn h-8 px-3 text-xs ${tab === 'products' ? 'bg-ink-700 text-fg-50' : 'text-fg-400'}`}>Товары ({fmt(matrixRows.length)})</button>
              <button onClick={() => { setTab('venues'); setLimit(60) }} className={`btn h-8 px-3 text-xs ${tab === 'venues' ? 'bg-ink-700 text-fg-50' : 'text-fg-400'}`}>Точки ({fmt(restaurants.length)})</button>
            </div>
            {/* Точка — общий фильтр для Компаний и Товаров (в т.ч. «Нет в матрице») */}
            {tab !== 'venues' && (
              <div className="relative">
                <IPin width={14} height={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-fg-500" />
                <select
                  value={editorRestaurant}
                  onChange={(e) => { setEditorRestaurant(e.target.value); setQ(''); setLimit(60) }}
                  className={`h-10 appearance-none rounded-lg border bg-ink-900/60 pl-8 pr-8 text-sm text-fg-100 focus:border-brand-500 focus:outline-none ${editorRestaurant ? 'border-brand-500/50' : 'border-ink-600'}`}
                  title="Показать только эту точку"
                >
                  <option value="">Все точки</option>
                  {restaurants.map((r) => <option key={r.name} value={r.name}>{r.name}</option>)}
                </select>
                <IChevron width={13} height={13} className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 rotate-90 text-fg-500" />
              </div>
            )}
          </div>
          {/* Поиск — на любой вкладке в одном и том же месте этой группы; на
              Товарах перед ним появляется значок фильтра, слева от поиска. */}
          <div className="flex flex-1 items-center justify-end gap-2">
            {tab === 'products' && (
              <div className="relative" ref={filterRef}>
                <button
                  onClick={() => setFilterOpen((v) => !v)}
                  title="Фильтр по ресторану, названиям и фасовке (как в Google Sheets)"
                  className={`btn h-10 border px-3 text-sm ${filterOpen || activeFilterDims > 0 ? 'border-brand-500/50 bg-brand-500/10 text-brand-300' : 'border-ink-600 bg-ink-900/60 text-fg-100 hover:border-ink-500'}`}
                >
                  <IFilter width={14} height={14} /> Фильтр{activeFilterDims > 0 ? ` (${activeFilterDims})` : ''}
                </button>
                {filterOpen && (
                  <div className="animate-scale-in absolute left-0 z-30 mt-1 w-[320px] rounded-xl border border-ink-700 bg-ink-850 p-2 shadow-card">
                    <FilterSection
                      label="Ресторан" active={excludedRestaurant.size > 0} open={filterSection === 'restaurant'}
                      onToggle={() => setFilterSection((s) => (s === 'restaurant' ? null : 'restaurant'))}
                    >
                      <ValueChecklist values={restaurantValues} excluded={excludedRestaurant} onChange={(next) => { setLimit(60); setExcludedRestaurant(next) }} />
                    </FilterSection>
                    <FilterSection
                      label="Название" active={excludedName.size > 0} open={filterSection === 'name'}
                      onToggle={() => setFilterSection((s) => (s === 'name' ? null : 'name'))}
                    >
                      <ValueChecklist values={nameValues} excluded={excludedName} onChange={(next) => { setLimit(60); setExcludedName(next) }} />
                    </FilterSection>
                    <FilterSection
                      label="Фасовка" active={excludedPack.size > 0} open={filterSection === 'pack'}
                      onToggle={() => setFilterSection((s) => (s === 'pack' ? null : 'pack'))}
                    >
                      <ValueChecklist values={packValues} excluded={excludedPack} onChange={(next) => { setLimit(60); setExcludedPack(next) }} />
                    </FilterSection>
                    <div className="mt-1 flex items-center justify-between px-1 pt-2">
                      <button onClick={resetAllFilters} className="text-xs text-fg-500 hover:text-bad">Сбросить всё</button>
                      <button onClick={() => setFilterOpen(false)} className="text-xs text-brand-300 hover:text-brand-200">Готово</button>
                    </div>
                  </div>
                )}
              </div>
            )}
            <div className="relative min-w-[240px] flex-1 sm:max-w-xs">
              <ISearch className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-fg-500" width={16} height={16} />
              <input
                value={q}
                onChange={(e) => { setQ(e.target.value); setLimit(60) }}
                placeholder={tab === 'products' ? 'Поиск товара, поставщика, ресторана или фасовки…' : tab === 'suppliers' ? 'Поиск компании…' : 'Поиск точки или города…'}
                className="h-10 w-full rounded-lg border border-ink-600 bg-ink-900/60 pl-9 pr-3 text-sm text-fg-100 placeholder:text-fg-600 focus:border-brand-500 focus:outline-none"
              />
            </div>
          </div>
        </div>



        {tab === 'products' && unmatchedRows.length > 0 && (
          <div className="mb-4 overflow-hidden rounded-xl border border-purple/30 bg-purple/[0.04]">
            <button
              onClick={() => setUnmatchedOpen((v) => !v)}
              className="flex w-full items-center gap-1.5 border-b border-purple/20 px-3 py-2 text-left"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-purple" />
              <span className="text-xs font-medium text-purple">Закупки нет в матрице ({fmt(unmatchedRows.length)})</span>
              <InfoTip text="Закупки, для которых нет строки в матрице ни по названию, ни по привязке. Если у iiko просто другое написание — выберите товар матрицы справа. Если это новый товар — его нужно завести в самой Google-таблице." align="left" />
              <IChevron width={13} height={13} className={`ml-auto shrink-0 text-purple/70 transition-transform duration-150 ${unmatchedOpen ? 'rotate-90' : ''}`} />
            </button>
            {unmatchedOpen && (
            <div className="max-h-[50vh] overflow-auto">
              <fieldset disabled={readOnly} className="m-0 min-w-0 border-0 p-0">
              <table className="w-full table-fixed">
                <thead className="sticky top-0 z-10 bg-ink-850">
                  <tr>
                    <th className="th w-[14%]">Ресторан</th>
                    <th className="th w-[18%]">Поставщик</th>
                    <th className="th w-[24%]">Название (iiko)</th>
                    <th className="th w-[12%]">Фасовка</th>
                    <th className="th w-[8%] text-right">Раз</th>
                    <th className="th w-[24%]">Название из матрицы</th>
                  </tr>
                </thead>
                <tbody>
                  {unmatchedRows.map((u) => {
                    const options = allMatrixProductOptions
                    // Обычно после успешной привязки строка сама пропадает из
                    // этого списка (статус перестаёт быть «нет в матрице») —
                    // поле стартует пустым. Но если привязка уже стоит, а
                    // статус всё равно не сошёлся (например, разошлась ещё и
                    // фасовка) — не молчим об этом пустым полем, показываем,
                    // что уже назначено.
                    // Черновик (см. stageUnmatchedLink/pendingProductLinks)
                    // побеждает над уже применённой привязкой, если он есть —
                    // именно он показывает, что реально сейчас стоит в поле,
                    // пока не нажата «Сохранить». has() отличает "явно снят"
                    // (Map хранит null) от "вообще не трогали" (ключа нет).
                    const hasPending = pendingProductLinks.has(u.key)
                    const pendingLink = pendingProductLinks.get(u.key)
                    const storedLink = edits.productLinks[u.key]
                    const currentLink = hasPending ? pendingLink : (storedLink && storedLink.targetProduct ? storedLink : undefined)  // отвязка (пустой target) — не привязка
                    const currentLabel = currentLink
                      ? (options.find((o) => o.targetProduct === norm(currentLink.targetProduct))?.label ?? currentLink.targetProduct)
                      : ''
                    // Привязали, но строка всё равно осталась тут (а не
                    // пропала из списка) — значит, для ЭТОГО ресторана в
                    // матрице всё равно нет цены на выбранный товар, хотя
                    // сам товар+поставщик в Сырьё F есть (просто прайсован
                    // для других точек). Отдельно от «этого товара вообще
                    // нет в матрице» — тут не молчим, а прямо говорим, для
                    // каких точек цена есть.
                    const pricedFor = currentLink ? restaurantsByTarget.get(`${u.supplierNorm}::${norm(currentLink.targetProduct)}`) : null
                    const notPricedHere = currentLink && !pricedFor?.has(u.restaurant)
                    return (
                      <tr key={u.key} className="row-hover hover:bg-ink-800/40">
                        <td className="td relative overflow-hidden text-xs text-fg-400">{changedBar(unmatchedChanged(u.key).length > 0)}<HoverName text={u.restaurant} /></td>
                        <td className="td overflow-hidden text-xs text-fg-400"><HoverName text={u.supplier} lines={2} /></td>
                        <td className="td overflow-hidden text-fg-100"><HoverName text={u.product} lines={2} /></td>
                        <td className="td overflow-hidden text-xs text-fg-400"><HoverName text={u.pack || '—'} /></td>
                        <td className="td text-right tabnum text-fg-500">{fmt(u.count)}</td>
                        <td className="td">
                          <ProductLabelSuggest
                            value={currentLabel}
                            suggestions={options}
                            // matchOnly — тут можно только указать на
                            // существующий товар матрицы, а не вписать новый
                            // текст; см. комментарий у пропса в
                            // ProductLabelSuggest.
                            matchOnly
                            onCommit={(v) => {
                              // Пустое поле — явно снимаем привязку. Любой
                              // другой текст сюда долетает уже только как
                              // точное совпадение с подсказкой (matchOnly).
                              if (!v) { stageUnmatchedLink(u, undefined); return }
                              const picked = options.find((o) => o.label === v)
                              if (picked) stageUnmatchedLink(u, picked.targetProduct)
                            }}
                          />
                          <ChangedMark refs={unmatchedChanged(u.key)} />
                          {notPricedHere && (
                            <div className="mt-1 text-[11px] text-fg-500">
                              В матрице есть у: {[...(pricedFor ?? [])].join(', ') || '—'} — но не у «{u.restaurant}».
                            </div>
                          )}
                          {!currentLink && u.note && (
                            <div className="mt-1 text-[11px] text-fg-500">{u.note}</div>
                          )}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
              </fieldset>
            </div>
            )}
          </div>
        )}

        {tab === 'products' && (
          <div className="mb-3 flex flex-wrap items-center gap-2">
            {([
              ['all', `Все (${fmt(matrixRows.filter((r) => !editorRestaurant || r.restaurant === editorRestaurant).length)})`, !noNameOnly && !pChangedOnly, () => { setNoNameOnly(false); setPChangedOnly(false) }],
              ['noname', `Без названия в iiko (${fmt(noNameCount)})`, noNameOnly, () => { setNoNameOnly(true); setPChangedOnly(false) }],
              ['changed', `Изменённые (${fmt(matrixRows.filter((r) => (!editorRestaurant || r.restaurant === editorRestaurant) && changeIdx.tgt.has(rowTargetKey(r))).length)})`, pChangedOnly, () => { setPChangedOnly(true); setNoNameOnly(false) }],
            ] as [string, string, boolean, () => void][]).map(([id, label, on, go]) => (
              <button key={id} onClick={() => { go(); setLimit(60) }}
                className={`chip transition-colors ${on ? 'border-brand-400 bg-brand-500/10 text-brand-300' : 'border-ink-600 text-fg-400 hover:text-fg-200'}`}>{label}</button>
            ))}
            <InfoTip text="«Без названия в iiko» — у строки матрицы пустая колонка «Наименования как в iiko»: впишите или выберите, как товар приходит из iiko. «Изменённые» — строки с несохранёнными изменениями. Всё это хранится в программе, в саму Google-таблицу ничего не пишется." align="left" />
          </div>
        )}

        {tab === 'suppliers' && (
          <div className="mb-3 flex flex-wrap gap-2">
            {([
              ['all', `Все (${fmt(supplierCounts.all)})`],
              ['new', `Нет в справочнике (${fmt(supplierCounts.new)})`],
              ['changed', `Изменённые (${fmt(suppliersBaseEffective.filter((x) => supplierChanged(x.name).length > 0).length)})`],
            ] as [SupplierFilter, string][]).map(([id, label]) => (
              <button
                key={id}
                onClick={() => { setSFilter(id); setLimit(60) }}
                className={`chip transition-colors ${sFilter === id ? 'border-brand-400 bg-brand-500/10 text-brand-300' : 'border-ink-600 text-fg-400 hover:text-fg-200'}`}
              >
                {label}
              </button>
            ))}
          </div>
        )}

        {/* Собственный скролл-контейнер — прилипание шапки колонок надёжно
            работает только внутри реально скроллящегося бокса. Высота в vh
            (не привязана к пикселям шапки/тулбара) — коробка занимает почти
            весь экран, поэтому внешняя страница обычно вообще не скроллится
            сама, и ощущения "двух скроллов" не возникает. */}
        <div className="max-h-[70vh] overflow-auto rounded-xl border border-ink-700/50">
          <fieldset disabled={readOnly} className="m-0 min-w-0 border-0 p-0">
          <table className="w-full table-fixed">
            <thead className="sticky top-0 z-10 bg-ink-850">
              {tab === 'suppliers' ? (
                <tr>
                  <th className="th w-[42%]">Название (iiko)</th>
                  <th className="th w-[28%]">Название из матрицы <InfoTip text="Название компании, обычно как в матрице — можно поправить вручную, например переименовать ИП. Влияет только на подпись, не на сопоставление. «Нет в справочнике» — этой компании нет в матрице ни под каким известным написанием; если это действительно новый поставщик — нажмите «Подтвердить»." /></th>
                  <th className="th w-[12%] text-right">Позиций</th>
                  <th className="th w-[18%] text-center">Действие</th>
                </tr>
              ) : tab === 'products' ? (
                <tr>
                  <th className="th w-[14%]">Ресторан <InfoTip text="Точка, к которой относится эта позиция — план-цена в матрице обычно своя у каждого ресторана, даже для того же товара и поставщика." /></th>
                  <th className="th w-[18%]">Поставщик</th>
                  <th className="th w-[26%]">Название из матрицы <InfoTip text="Их собственное описание товара (столбец I матрицы) — из самой Google-таблицы, здесь не редактируется." /></th>
                  <th className="th w-[14%]">Фасовка <InfoTip text="Как записана в самой матрице." /></th>
                  <th className="th w-[28%]">Название из iiko <InfoTip text="Что реально подтягивается сюда из закупок — за оба периода, что есть в приложении, не только за просматриваемый сейчас: то же название обычно повторяется месяц к месяцу. Значок «+N» — под этим же товаром матрицы встречаются и другие написания в iiko. Впишите/выберите название сами, чтобы закупки под ним точно сопоставлялись именно с этой строкой." /></th>
                </tr>
              ) : (
                <tr>
                  <th className="th w-[27%]">Название из iiko <InfoTip text="Название склада ровно так, как его прислал iiko (например «Кухня склад Олово(Olovo1-Satpaeva)»). Если у точки несколько складов — через «;». Для данных, загруженных до этого обновления, пока показано название точки — нажмите «Обновить» в «Проверке цен», и появятся складские названия. Здесь не редактируется." /></th>
                  <th className="th w-[27%]">Название в программе <InfoTip text="Как точка будет называться в этом приложении (Обзор, Проверка цен, выбор точек, Excel). Влияет только на подпись — закупки и матрица по-прежнему привязаны к основному названию. Пока не задано — подписью служит название выбранной вкладки матрицы (или основное название, если вкладка не выбрана)." /></th>
                  <th className="th w-[16%]">Город <InfoTip text="Выберите город — в списке «Вкладка матрицы» останутся вкладки таблицы этого города. У уже настроенных точек ничего не меняется." /></th>
                  <th className="th w-[30%]">Вкладка матрицы <InfoTip text="С какой вкладкой Google-таблицы сверяются закупки этой точки. Если название точки из iiko совпало с названием вкладки — выбрана сама. Для нового ресторана выберите его вкладку из списка (все вкладки таблицы читаются при синке матрицы) — дальше закупки и план тянутся по ней, товары и поставщики проставляются во вкладке «Товары»." /></th>
                </tr>
              )}
            </thead>
            <tbody>
              {tab === 'suppliers'
                ? (shown as typeof suppliersBase).map((s) => {
                    const canon = anySupplierAlias(matching, s.name)
                    const acknowledged = edits.acknowledgedSuppliers[s.name] === true
                    const supplierRename = edits.supplierRenames[s.name]
                    const duplicate = duplicateByName.get(s.name)
                    const sChanges = supplierChanged(s.name)
                    return (
                      <tr key={s.name} className="row-hover hover:bg-ink-800/40">
                        <td className="td relative overflow-hidden text-fg-400">
                          {changedBar(sChanges.length > 0)}
                          <span className="flex min-w-0 items-center gap-2">
                            <IStore width={14} height={14} className="shrink-0 text-fg-600" /><HoverName text={s.name} lines={2} />
                            {editorRestaurant && (
                              // ссылка, а не <button>: это только переход, он должен работать и в «только просмотр» (fieldset disabled гасит кнопки)
                              <a
                                href="#" role="button"
                                onClick={(e) => { e.preventDefault(); setTab('products'); setQ(supplierAliasFor(matching, matchRestaurant(edits, editorRestaurant), s.name) ?? s.name); setLimit(60); setUnmatchedOpen(true) }}
                                title={`Товары и «нет в матрице» этой компании в «${editorRestaurant}»`}
                                className="ml-auto shrink-0 rounded-md px-1.5 py-0.5 text-[11px] text-brand-300 hover:bg-brand-500/10"
                              >
                                Товары →
                              </a>
                            )}
                          </span>
                        </td>
                        <td className="td overflow-hidden">
                          <div className="flex items-center gap-1.5">
                            <ProductLabelSuggest
                              value={supplierRename ?? canon ?? ''}
                              suggestions={supplierNameSuggestions}
                              onCommit={(v) => commitSupplierName(s.name, v)}
                              className={supplierRename ? undefined : canon ? 'text-good' : undefined}
                            />
                            {supplierRename && <span className="chip shrink-0 border-transparent bg-brand-500/10 text-[10px] text-brand-300">правка</span>}
                          </div>
                          {!canon && (
                            acknowledged ? (
                              <span className="chip mt-1 w-fit border-transparent bg-ink-700 text-[11px] text-fg-400">новый поставщик</span>
                            ) : (
                              <div className="mt-1 flex min-w-0 flex-col gap-0.5">
                                <span className="chip w-fit border-transparent bg-warn/10 text-[11px] text-warn">нет в справочнике</span>
                                {duplicate && (
                                  <span className="flex items-center gap-1 text-[11px] text-fg-500">
                                    похоже на «{duplicate}»?
                                    <InfoTip text="Это не точное совпадение, а похожее по написанию название, уже занесённое в справочник — возможно, это тот же поставщик, просто иначе записанный в iiko (опечатка, сокращение). Перед «Подтвердить» стоит свериться с матрицей." align="left" />
                                  </span>
                                )}
                              </div>
                            )
                          )}
                        </td>
                        <td className="td text-right tabnum text-fg-400">{fmt(s.count)}</td>
                        <td className="td text-center">
                          {acknowledged ? (
                            <button onClick={() => unacknowledgeSupplier(s.name)} className="btn mx-auto border border-bad/40 bg-bad/10 px-2 py-1 text-xs text-bad hover:bg-bad/20" title="Вернуть — снова считать нерешённым, показывать в «Нет в справочнике»">
                              <IReset width={13} height={13} /> Вернуть
                            </button>
                          ) : !canon ? (
                            <button onClick={() => acknowledgeSupplier(s.name)} className="btn mx-auto border border-ink-600 bg-ink-800/70 px-2 py-1 text-xs text-fg-300 hover:border-good/50 hover:text-good" title="Отметить: это действительно новый поставщик (сохраняется кнопкой «Сохранить» внизу)">
                              <ICheck width={12} height={12} /> Подтвердить
                            </button>
                          ) : null}
                          <div><ChangedMark refs={sChanges} /></div>
                        </td>
                      </tr>
                    )
                  })
                : tab === 'products'
                ? (shown as typeof matrixRowsFiltered).map((row) => {
                    const explicitLink = resolveExplicitLink(row)?.rawProduct
                    // Что реально сейчас подтягивается — не только явная
                    // привязка, но и обычное прямое совпадение текста (см.
                    // matchedRawNamesByKey). Явную привязку показываем в
                    // поле первой, если она есть (это то, что назначили
                    // сами); если совпало ещё что-то (несколько разных
                    // написаний у одного и того же товара) — не молчим,
                    // считаем отдельным значком рядом.
                    const matchedNames = [...(matchedRawNamesByKey.get(row.key) ?? [])]
                    // Явная привязка побеждает; иначе — реально подтверждённое
                    // покупкой название; а если и покупки не было ни разу —
                    // всё равно есть с чем сравнивать: сама строка матрицы уже
                    // хранит iiko-название (то, из чего её когда-то собрали),
                    // просто в нормализованном виде — показываем его как есть
                    // (с заглавной буквы), это буквально то, с чем сверяется
                    // сопоставление прямо сейчас, даже без единой покупки.
                    const fromMatrixKey = capitalize(row.productSegment)
                    const primary = explicitLink && matchedNames.includes(explicitLink) ? explicitLink
                      : matchedNames[0] ?? explicitLink ?? (manualMode || row.noName || isDetached(row) ? '' : fromMatrixKey)
                    const extra = matchedNames.filter((n) => n !== primary)
                    const pChanges = changeIdx.tgt.get(rowTargetKey(row)) ?? []
                    return (
                      <tr key={row.key} className="row-hover hover:bg-ink-800/40">
                        <td className="td relative overflow-hidden text-xs text-fg-400">
                          {changedBar(pChanges.length > 0)}
                          <span className="flex min-w-0 items-center gap-1.5"><IPin width={12} height={12} className="shrink-0 text-fg-600" /><HoverName text={row.restaurant} /></span>
                        </td>
                        <td className="td overflow-hidden text-xs text-fg-400"><HoverName text={row.supplier} lines={2} /></td>
                        <td className="td overflow-hidden"><HoverName text={row.matrixLabel} lines={2} className="font-medium text-fg-100" /></td>
                        <td className="td overflow-hidden text-xs text-fg-400"><HoverName text={row.pack || '—'} /></td>
                        <td className="td">
                          <div className="flex items-center gap-1.5">
                            <ProductLabelSuggest
                              value={primary}
                              suggestions={allIikoNameOptions}
                              placeholder={manualMode || row.noName || isDetached(row) ? 'Выберите название из iiko' : undefined}
                              onCommit={(v) => commitMatrixIikoName(row, primary, v)}
                            />
                            {extra.length > 0 && (
                              <HoverTip text={`Ещё встречается под другим написанием: ${extra.join(', ')}`}>
                                <span className="chip shrink-0 border-transparent bg-ink-700 text-[10px] text-fg-400">
                                  +{extra.length}
                                </span>
                              </HoverTip>
                            )}
                          </div>
                          <ChangedMark refs={pChanges.flatMap((c) => c.refs)} />
                        </td>
                      </tr>
                    )
                  })
                : (shown as typeof venues).map((r) => (
                    <tr key={r.name} className="row-hover hover:bg-ink-800/40">
                      <td className="td relative overflow-hidden text-fg-400">
                        {changedBar(!!changeIdx.ven.get(r.name)?.length)}
                        <span className="flex min-w-0 items-center gap-2">
                          <IPin width={14} height={14} className="shrink-0 text-fg-600" /><HoverName text={r.stores?.length ? r.stores.join('; ') : r.name} className="min-w-0 flex-1" />
                        </span>
                      </td>
                      <td className="td"><EditableText value={r.alias ?? r.name} onCommit={(v) => {
                        const next = v.trim() === r.name ? '' : v.trim()
                        if (next === (r.alias ?? '')) return
                        // Название должно отличать точки друг от друга: не совпадать ни с iiko-названием, ни с чужим своим названием.
                        if (next && restaurants.some((o) => o.name !== r.name && [o.name, o.alias ?? ''].some((x) => norm(x) === norm(next)))) {
                          window.alert(`Название «${next}» уже занято другой точкой — выберите другое.`)
                          return
                        }
                        setVenue(r.name, { alias: next })
                      }} className="w-full" /><ChangedMark refs={(changeIdx.ven.get(r.name) ?? []).flatMap((c) => c.refs).filter((x) => x.key === r.name)} /></td>
                      <td className="td">
                        <select
                          value={r.city}
                          onChange={(e) => {
                            const city = e.target.value
                            const cur = r.matrix ?? ''
                            // привязка к вкладке другого города сбрасывается; у старых точек без привязки ничего не меняется
                            const keep = !cur || tabOptions(city, '').some((n) => norm(n) === norm(cur))
                            setVenue(r.name, keep ? { city } : { city, matrix: '' })
                          }}
                          className="h-9 w-full rounded-md border border-ink-600 bg-ink-900/60 px-2 text-sm text-fg-100 focus:border-brand-500 focus:outline-none"
                        >
                          {!['Алматы', 'Астана'].includes(r.city) && <option value={r.city}>{r.city || '—'}</option>}
                          <option value="Алматы">Алматы</option>
                          <option value="Астана">Астана</option>
                        </select>
                      </td>
                      <td className="td">
                        {(() => {
                          const auto = matrixNames.get(norm(r.name))
                          const value = r.matrix ?? auto ?? ''
                          return (
                            <select
                              value={value}
                              disabled={noTabsYet}
                              onChange={(e) => {
                                const v = e.target.value
                                setVenue(r.name, { matrix: !v || norm(v) === norm(r.name) ? '' : v })
                              }}
                              className={`h-9 w-full rounded-md border bg-ink-900/60 px-2 text-sm text-fg-100 focus:border-brand-500 focus:outline-none disabled:opacity-50 ${value || noTabsYet ? 'border-ink-600' : 'border-warn/60'}`}
                              title={noTabsYet ? 'Таблица ещё не подключена: вкладки появятся после «Обновить матрицу» в «Сохранении матрицы»' : value ? undefined : 'Эта точка пока не привязана ни к одной вкладке матрицы — закупки будут «Нет в матрице»'}
                            >
                              {noTabsYet ? <option value="">Таблица не подключена</option> : !value && <option value="">— выберите вкладку —</option>}
                              {tabOptions(r.city, value).map((n) => <option key={n} value={n}>{realMatching.tabTitles?.[norm(n)] ?? n}</option>)}
                            </select>
                          )
                        })()}
                      </td>
                    </tr>
                  ))}
            </tbody>
          </table>
          </fieldset>
          {shown.length === 0 && (
            <div className="py-12 text-center text-sm text-fg-500">
              {q ? <>Ничего не найдено по «{q}». <button onClick={() => setQ('')} className="text-brand-300 hover:text-brand-200">Сбросить поиск</button></>
                : tab === 'suppliers' && sFilter === 'new' ? 'Все компании разобраны: в справочнике есть каждая.'
                : (tab === 'suppliers' && sFilter === 'changed') || (tab === 'products' && pChangedOnly) ? 'Несохранённых изменений здесь нет.'
                : tab === 'products' && noNameOnly ? 'У всех строк матрицы есть название из iiko.'
                : editorRestaurant ? `У «${editorRestaurant}» здесь пока ничего нет.` : 'Здесь пока пусто: закупки появятся после «Обновить» в Проверке цен, матрица — после «Обновить матрицу» в «Сохранении матрицы».'}
            </div>
          )}
        </div>

        {total > shown.length && (
          <div className="pt-3 text-center">
            <button onClick={() => setLimit((l) => l + 100)} className="btn text-brand-300 hover:text-brand-200">Показать ещё ({fmt(total - shown.length)})</button>
          </div>
        )}
      </Section>

      <UnsavedBar count={catalogChanges.length} saving={savingCatalog} onReview={() => setReviewOpen(true)}
        onRevertAll={() => { if (window.confirm(`Отменить все несохранённые изменения (${catalogChanges.length})? Сохранённое не изменится.`)) revertAllCatalog() }}
        onSave={() => { void saveCatalog() }} />
      <ChangesDialog open={reviewOpen} onClose={() => setReviewOpen(false)} changes={catalogChanges} saving={savingCatalog}
        onRevert={(c) => revertCatalog(c.refs)}
        onRevertAll={() => { if (window.confirm(`Отменить все несохранённые изменения (${catalogChanges.length})? Сохранённое не изменится.`)) revertAllCatalog() }}
        onSave={() => { void saveCatalog() }} />
    </div>
  )
}

/**
 * Раскрывающаяся секция фильтра — заголовок с шевроном, содержимое видно
 * только когда открыта. Открыта максимум одна (сворачивается предыдущая),
 * чтобы длинный чек-лист фасовок не раздувал панель, когда он не нужен.
 * Точка рядом с названием — там сейчас что-то отфильтровано, даже если
 * секция свёрнута и не видно содержимого.
 */
function FilterSection({ label, active, open, onToggle, children }: {
  label: string; active: boolean; open: boolean; onToggle: () => void; children: React.ReactNode
}) {
  return (
    <div className="border-b border-ink-700/50 last:border-b-0">
      <button onClick={onToggle} className="flex w-full items-center justify-between gap-2 rounded-md px-1.5 py-2 text-left text-xs font-medium text-fg-300 transition-colors hover:text-fg-50">
        <span className="flex items-center gap-1.5">
          {label}
          {active && <span className="h-1.5 w-1.5 rounded-full bg-brand-400" />}
        </span>
        <IChevron width={13} height={13} className={`text-fg-500 transition-transform duration-150 ${open ? 'rotate-90' : ''}`} />
      </button>
      {open && <div className="px-1.5 pb-2.5">{children}</div>}
    </div>
  )
}

/**
 * Список значений колонки с чекбоксами — как в фильтре Google Sheets:
 * поиск сужает видимый список (не сами данные), «Выбрать все»/«Очистить»
 * действуют на видимый (отфильтрованный поиском) список. Пусто в
 * excluded = ничего не исключено = все отмечены, как открытый фильтр.
 */
function ValueChecklist({ values, excluded, onChange }: {
  values: string[]; excluded: Set<string>; onChange: (next: Set<string>) => void
}) {
  const [search, setSearch] = useState('')
  const needle = search.trim().toLowerCase()
  const filtered = needle ? values.filter((v) => v.toLowerCase().includes(needle)) : values

  const selectAll = () => { const next = new Set(excluded); for (const v of filtered) next.delete(v); onChange(next) }
  const clearAll = () => { const next = new Set(excluded); for (const v of filtered) next.add(v); onChange(next) }
  const toggle = (v: string) => {
    const next = new Set(excluded)
    if (next.has(v)) next.delete(v); else next.add(v)
    onChange(next)
  }

  return (
    <div>
      <input
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        autoFocus
        placeholder="Поиск значений…"
        className="mb-1.5 w-full rounded-md border border-ink-600 bg-ink-900/60 px-2 py-1.5 text-sm text-fg-100 placeholder:text-fg-600 focus:border-brand-500 focus:outline-none"
      />
      <div className="mb-1.5 flex gap-3 text-[11px]">
        <button onClick={selectAll} className="text-brand-300 hover:text-brand-200">Выбрать все</button>
        <button onClick={clearAll} className="text-fg-500 hover:text-fg-300">Очистить</button>
      </div>
      <div className="max-h-56 space-y-0.5 overflow-y-auto pr-1">
        {filtered.length === 0 && <div className="py-4 text-center text-xs text-fg-600">Ничего не найдено</div>}
        {filtered.map((v) => (
          <label key={v} className="flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-sm text-fg-200 hover:bg-ink-800">
            <Checkbox checked={!excluded.has(v)} onChange={() => toggle(v)} />
            <span className="truncate">{v || '—'}</span>
          </label>
        ))}
      </div>
    </div>
  )
}

