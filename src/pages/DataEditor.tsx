import { ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { fmt, norm, normPack, matchRestaurant, linkTargets, capitalize, scopedMatching, withSupplierLinks, ProductLink, SupplierLink, parseDataset, computeRows, supplierAliasFor, isExcludedPair, STATUS_META, MatchingTable, Row } from '../lib/data'
import { useEdits, CatalogChange } from '../lib/edits'
import { useAuth, levelOf, can } from '../lib/auth'
import { fetchPeriods, fetchDataset, fetchMatching } from '../lib/api'
import { Section, InfoTip, Checkbox } from '../components/ui'
import { EditableText } from '../components/EditableCell'
import ProductLabelSuggest from '../components/ProductLabelSuggest'
import HoverName from '../components/HoverName'
import { ISearch, IFilter, IChevron, IStore, IDatabase, IPin, ICheck } from '../components/icons'
import { UnsavedBar, ChangesDialog } from '../components/UnsavedChanges'

type Tab = 'suppliers' | 'products' | 'venues'
type SupplierFilter = 'all' | 'linked' | 'nolink' | 'changed'
type ProductFilter = 'all' | 'named' | 'noname' | 'changed'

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
    edits, rows, setVenue,
    setProductLink, setProductLinks,
    suppliers: suppliersBase, restaurants, matching: matchingBase, setSupplierLinks, manualMode, enableManualMode, status,
    catalogDirty, catalogChanges, savingCatalog, saveCatalog, revertCatalog, revertAllCatalog, lastSavedAt, allPeriodsLoaded,
    updateAll, syncing,
  } = useEdits()
  // матрица + ручные привязки поставщиков из программы (см. withSupplierLinks в lib/data.ts)
  const matching = useMemo(() => withSupplierLinks(matchingBase, edits, manualMode), [matchingBase, edits.supplierLinks, edits.venueOverrides, manualMode])
  // Несохранённые правки: окно «было → станет» (UnsavedChanges.tsx) и индекс «какие строки таблиц они задевают» —
  // для пометки «изменено · отменить» прямо в строке и для фильтра «Изменённые»
  const [reviewOpen, setReviewOpen] = useState(false)
  const changeIdx = useMemo(() => {
    const ven = new Map<string, CatalogChange[]>(), tgt = new Map<string, CatalogChange[]>()
    const add = (m: Map<string, CatalogChange[]>, k: string, c: CatalogChange) => { const a = m.get(k) ?? []; if (!a.includes(c)) a.push(c); m.set(k, a) }
    for (const c of catalogChanges) {
      for (const r of c.refs) {
        if (r.field === 'venueOverrides' || r.field === 'newVenues') add(ven, r.key, c)
      }
      for (const t of c.targets ?? []) add(tgt, t, c)
    }
    return { ven, tgt }
  }, [catalogChanges])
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
  const [q, setQ] = useState('')
  const [limit, setLimit] = useState(60)
  const [sFilter, setSFilter] = useState<SupplierFilter>('all')
  // Выбор точки — фильтр, общий для Поставщиков и Товаров. Пусто — вся сеть.
  const [editorRestaurant, setEditorRestaurant] = useState('')

  // Фильтр Товаров (значок слева от строки поиска). Название и Фасовка — оба
  // чек-лист с поиском внутри, как в Google Sheets (значений в каждом не
  // так много, чтобы это было неудобно). Каждая категория — раскрывающаяся
  // секция (открыта максимум одна), а то чек-листы сами по себе длинные и
  // раздували бы панель целиком.
  const [filterOpen, setFilterOpen] = useState(false)
  const [pFilter, setPFilter] = useState<ProductFilter>('all') // Товары: все / записано название из iiko / не записано / изменённые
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
  // Set/Map ниже и так дедуплицируют по значению.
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

  // Какое название из iiko показано у строки матрицы: явная привязка (если ей есть покупка), иначе название, под которым реально
  // купили, иначе просто явная привязка. Пусто — «не записано». extra — другие написания, под которыми тоже покупали.
  const rowIikoNames = (row: MatrixRow): { primary: string; extra: string[] } => {
    const explicitLink = resolveExplicitLink(row)?.rawProduct
    const matchedNames = [...(matchedRawNamesByKey.get(row.key) ?? [])]
    const primary = explicitLink && matchedNames.includes(explicitLink) ? explicitLink
      : matchedNames[0] ?? explicitLink ?? '' // ручной режим — единственный: без привязки и без покупки поле пустое
    return { primary, extra: matchedNames.filter((n) => n !== primary) }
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

  // Строки матрицы без названия в iiko (столбец E пуст) теперь живут в общем списке Товаров
  // с пустым полем «Название из iiko» (MatrixRow.noName) — человек сам вписывает название.

  // «Компании» ОТ МАТРИЦЫ (3.12.2026, решение заказчика): строка — поставщик из матрицы (новый поставщик в таблице появляется здесь
  // сам после «Обновить матрицу»), рядом — какие компании из iiko ему соответствуют. Привязки те же, что и раньше (edits.supplierLinks,
  // ключ «вкладка матрицы::компания iiko»), просто смотрим на них со стороны матрицы. Выбрана точка — только её вкладка.
  interface MatrixSupplier {
    key: string; canon: string
    rests: { norm: string; name: string }[]          // точки, где поставщик есть в матрице
    links: { raw: string; key: string; restNorm: string }[]
  }
  // компании, которые реально встречались в закупках iiko (все загруженные месяцы)
  const purchasedSuppliers = useMemo(() => new Set(suppliersBase.map((x) => norm(x.name))), [suppliersBase])
  // точка привязки — как её применяет withSupplierLinks (по названию точки и её «Вкладке матрицы»), а не из сохранённого ключа
  const linkRestNorm = (l: SupplierLink) => norm(matchRestaurant(edits, l.restaurant))
  const matrixSuppliers = useMemo(() => {
    // прямо по ключам матрицы (а не по строкам «Товаров», где часть строк скрыта): поставщик виден, даже если все его строки без
    // названия из iiko или исключены из сверки
    const m = scopedMatching(matching, linkTargets(edits))
    const pairs = new Set<string>()
    for (const k of [...Object.keys(m.planPairs), ...Object.keys(m.planPairsByPack), ...Object.keys(m.noPriceExact), ...Object.keys(m.supplierOrder ?? {})]) {
      const [r, sup] = k.split('::')
      if (r && sup) pairs.add(`${r}::${sup}`)
    }
    const map = new Map<string, MatrixSupplier>()
    for (const pk of pairs) {
      const [restaurantNorm, supplierNorm] = pk.split('::')
      const restaurant = restaurantDisplayByNorm.get(restaurantNorm)
      if (!restaurant) continue // точка вне охвата приложения
      if (editorRestaurant && restaurant !== editorRestaurant) continue
      let s = map.get(supplierNorm)
      if (!s) { s = { key: supplierNorm, canon: supplierDisplayByNorm.get(supplierNorm) ?? capitalize(supplierNorm), rests: [], links: [] }; map.set(supplierNorm, s) }
      if (!s.rests.some((x) => x.norm === restaurantNorm)) s.rests.push({ norm: restaurantNorm, name: restaurant })
    }
    for (const [key, l] of Object.entries(edits.supplierLinks)) {
      if (!l) continue
      const restNorm = linkRestNorm(l)
      // «привязка» название матрицы → то же название матрицы, которого в закупках iiko никогда не было, — это не компания из iiko:
      // такие записи массово создала автоматическая заморозка связей (ноябрь 2026) из колонки C. Не показываем и не считаем.
      // Пока не загружены закупки всех месяцев, не прячем (иначе на миг спрятали бы настоящую привязку).
      if (allPeriodsLoaded && norm(l.rawSupplier) === norm(l.canon) && !purchasedSuppliers.has(norm(l.rawSupplier))) continue
      const s = map.get(norm(l.canon))
      if (s && s.rests.some((x) => x.norm === restNorm)) s.links.push({ raw: l.rawSupplier, key, restNorm })
    }
    for (const s of map.values()) s.rests.sort((a, b) => a.name.localeCompare(b.name, 'ru'))
    return [...map.values()].sort((a, b) => a.canon.localeCompare(b.canon, 'ru'))
  }, [matching, edits.supplierLinks, edits.venueOverrides, edits.productLinks, restaurantDisplayByNorm, supplierDisplayByNorm, editorRestaurant, purchasedSuppliers, allPeriodsLoaded]) // eslint-disable-line react-hooks/exhaustive-deps
  // несохранённые правки привязок этого поставщика матрицы (по названию канона в описании правки, targets «sup:…»)
  const supplierChanged = (s: MatrixSupplier): CatalogChange['refs'] => {
    const pre = s.rests.map((x) => `${x.norm}::`)
    return (changeIdx.tgt.get(`sup:${s.key}`) ?? []).flatMap((c) => c.refs).filter((r) => r.field === 'supplierLinks' && pre.some((p) => r.key.startsWith(p)))
  }
  // «Не записана» — ни одной привязанной компании из iiko (в выбранной точке; без точки — ни в одной)
  const supplierCounts = useMemo(() => ({ all: matrixSuppliers.length, nolink: matrixSuppliers.filter((s) => !s.links.length).length }), [matrixSuppliers])
  const suppliers = useMemo(() => {
    let list = needle ? matrixSuppliers.filter((s) => s.canon.toLowerCase().includes(needle) || s.links.some((l) => l.raw.toLowerCase().includes(needle))) : matrixSuppliers
    if (sFilter === 'linked') list = list.filter((s) => s.links.length > 0)
    if (sFilter === 'nolink') list = list.filter((s) => !s.links.length)
    if (sFilter === 'changed') list = list.filter((s) => supplierChanged(s).length > 0)
    return list
  }, [matrixSuppliers, needle, sFilter, changeIdx]) // eslint-disable-line react-hooks/exhaustive-deps
  // компании из закупок iiko — подсказки для поля (при выбранной точке сначала те, что покупали в ней)
  const [addKey, setAddKey] = useState(0)
  const [addingFor, setAddingFor] = useState<string | null>(null) // строка, где открыто поле «+ ещё»
  useEffect(() => setAddingFor(null), [tab, editorRestaurant])
  const iikoCompanyOptions = useMemo(() => {
    const here = new Set(editorRestaurant ? rows.filter((r) => r.restaurant === editorRestaurant).map((r) => r.supplier) : [])
    return [...new Set(suppliersBase.map((x) => x.name))]
      .sort((a, b) => Number(here.has(b)) - Number(here.has(a)) || a.localeCompare(b, 'ru'))
      .map((label) => ({ label }))
  }, [suppliersBase, rows, editorRestaurant])
  // привязать компанию iiko к поставщику матрицы — во всех точках строки (или только в выбранной). Одна компания в одной точке —
  // один поставщик: если в какой-то точке она уже привязана к ДРУГОМУ поставщику, спрашиваем, заменить ли там привязку
  const linkCompany = (s: MatrixSupplier, rawIn: string) => {
    const raw = rawIn.trim()
    if (!raw) return
    setAddKey((n) => n + 1) // поле «Добавить компанию» очищается после выбора
    const elsewhere: { rest: string; canon: string }[] = []
    const items: { key: string; value: SupplierLink }[] = []
    for (const r of s.rests) {
      const prev = Object.values(edits.supplierLinks).find((l) => l && norm(l.rawSupplier) === norm(raw) && linkRestNorm(l) === r.norm)
      if (prev && norm(prev.canon) !== s.key) elsewhere.push({ rest: r.name, canon: prev.canon })
      items.push({ key: `${r.norm}::${norm(raw)}`, value: { restaurant: r.name, rawSupplier: raw, canon: s.canon } })
    }
    let keep = items
    if (elsewhere.length) {
      const list = elsewhere.map((e) => `• ${e.rest}: «${e.canon}»`).join('\n')
      const replace = window.confirm(`«${raw}» уже привязана к другому поставщику:\n${list}\n\nОК — заменить на «${s.canon}» и там. Отмена — привязать только в остальных точках.`)
      if (!replace) {
        const skip = new Set(elsewhere.map((e) => e.rest))
        keep = items.filter((it) => !skip.has(it.value.restaurant))
      }
    }
    // в той же точке у прежней привязки мог быть другой ключ (точку перепривязали к другой вкладке) — снимаем его, чтобы не было двух
    const stale = Object.entries(edits.supplierLinks)
      .filter(([k, l]) => l && norm(l.rawSupplier) === norm(raw) && keep.some((it) => linkRestNorm(l) === it.key.split('::')[0] && k !== it.key))
      .map(([k]) => ({ key: k, value: null as SupplierLink | null }))
    if (keep.length) setSupplierLinks([...stale, ...keep])
  }
  // «Подставить компании из матрицы»: компании iiko, которые матрица САМА называет для поставщика (колонка D «Названия компаний как в
  // iiko» — `supplierAlias` вида «точка::компания iiko → поставщик»), и только те, что реально покупались в этой точке (закупки всех
  // загруженных месяцев). Сначала — запись D этой же точки; нет её — та же компания в колонке D других вкладок, если она там указывает
  // ровно на одного поставщика и он есть в матрице этой точки. Уже записанные привязки не трогаем (кроме «мёртвых» — поставщика больше
  // нет в матрице этой точки). По товарам НЕ угадываем: закупка у не того поставщика стала бы «По матрице». Всё попадает в
  // несохранённые изменения — человек смотрит и жмёт «Сохранить».
  const [fillNote, setFillNote] = useState('')
  useEffect(() => setFillNote(''), [editorRestaurant])
  useEffect(() => { if (!catalogDirty) setFillNote('') }, [catalogDirty])
  const fillFromMatrix = async () => {
    if (!allPeriodsLoaded) { window.alert('Подождите, пока загрузятся закупки всех месяцев, и нажмите снова.'); return }
    // ТЕКУЩАЯ общая матрица (последнее «Обновить матрицу»), а не объединение со старыми снимками: колонку D, которую в таблице уже
    // исправили, и убранных поставщиков не считаем тем, что «матрица называет»
    const fresh = await fetchMatching().catch(() => null)
    if (!fresh?.supplierAlias) { window.alert('Не удалось загрузить текущую матрицу — попробуйте ещё раз.'); return }
    const m = fresh as MatchingTable
    const disp = new Map<string, string>()
    for (const v of Object.values(m.supplierAlias)) disp.set(norm(v), v)
    const inMatrix = new Map<string, Set<string>>() // точка матрицы → поставщики
    for (const k of Object.keys(m.supplierOrder ?? {})) {
      const [r, c] = k.split('::')
      if (!inMatrix.has(r)) inMatrix.set(r, new Set())
      inMatrix.get(r)!.add(c)
    }
    const net = new Map<string, Set<string>>() // компания iiko → поставщики, к которым её относит колонка D на любых вкладках
    for (const [k, v] of Object.entries(m.supplierAlias)) {
      const raw = k.split('::').slice(1).join('::')
      if (raw === norm(v)) continue // запись «поставщик → он же» — не колонка D
      if (!net.has(raw)) net.set(raw, new Set())
      net.get(raw)!.add(norm(v))
    }
    const current = new Map<string, SupplierLink[]>() // все привязки «точка + компания» (точка — как применяет withSupplierLinks)
    for (const l of Object.values(edits.supplierLinks)) if (l) { const k = `${linkRestNorm(l)}::${norm(l.rawSupplier)}`; current.set(k, [...(current.get(k) ?? []), l]) }
    const seen = new Set<string>()
    const items: { key: string; value: SupplierLink | null }[] = []
    let byPoint = 0, byNet = 0, fixed = 0
    for (const r of rows) {
      if (r.unit == null || !r.supplier) continue
      if (editorRestaurant && r.restaurant !== editorRestaurant) continue
      const R = norm(matchRestaurant(edits, r.restaurant))
      const key = `${R}::${norm(r.supplier)}`
      if (seen.has(key)) continue
      seen.add(key)
      const here = inMatrix.get(R)
      if (!here) continue
      let canon: string | null = null, fromPoint = false
      const d = m.supplierAlias[key]
      // запись этой точки решает сама: и колонка D, и случай, когда компания в iiko называется ровно как поставщик этой вкладки
      if (d) { if (here.has(norm(d))) { canon = norm(d); fromPoint = true } }
      else {
        // другие вкладки — только если по всей матрице колонка D относит компанию к ОДНОМУ поставщику (и он есть в этой точке)
        const c = [...(net.get(norm(r.supplier)) ?? [])]
        if (c.length === 1 && here.has(c[0])) canon = c[0]
      }
      if (!canon) continue
      const cur = current.get(key) ?? []
      if (cur.some((l) => here.has(norm(l.canon)))) continue // есть действующая привязка — не трогаем
      // «мёртвые» привязки этой точки и компании (поставщика больше нет в матрице) снимаем
      for (const [k, l] of Object.entries(edits.supplierLinks)) if (l && k !== key && linkRestNorm(l) === R && norm(l.rawSupplier) === norm(r.supplier)) items.push({ key: k, value: null })
      items.push({ key, value: { restaurant: restaurantDisplayByNorm.get(R) ?? r.restaurant, rawSupplier: r.supplier, canon: disp.get(canon) ?? canon } })
      if (cur.length) fixed++; else if (fromPoint) byPoint++; else byNet++
    }
    if (!items.length) { setFillNote('Новых компаний из матрицы не нашлось — всё, что матрица называет и что реально покупалось, уже записано.'); return }
    setSupplierLinks(items)
    setSFilter('changed'); setLimit(60)
    setFillNote(`Подставлено ${fmt(byPoint + byNet + fixed)}: по колонке «Названия компаний как в iiko» этой точки — ${fmt(byPoint)}, той же компании на других вкладках — ${fmt(byNet)}${fixed ? `, вместо устаревших привязок — ${fmt(fixed)}` : ''}. Проверьте список и нажмите «Сохранить» внизу (или «Отменить всё»).`)
  }
  const unlinkCompany = (s: MatrixSupplier, raw: string) => {
    const items = s.links.filter((l) => norm(l.raw) === norm(raw)).map((l) => ({ key: l.key, value: null }))
    if (items.length) setSupplierLinks(items)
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
        (!!editorRestaurant || !excludedRestaurant.has(r.restaurant)) && !excludedName.has(r.matrixLabel) && !excludedPack.has(r.pack || '—'))
    }
    if (editorRestaurant) list = list.filter((r) => r.restaurant === editorRestaurant)
    if (pFilter === 'named') list = list.filter((r) => rowIikoNames(r).primary !== '')
    if (pFilter === 'noname') list = list.filter((r) => rowIikoNames(r).primary === '')
    if (pFilter === 'changed') list = list.filter((r) => changeIdx.tgt.has(rowTargetKey(r)))
    return list
  }, [needle, pFilter, edits.productLinks, changeIdx, matrixRows, excludedRestaurant, excludedName, excludedPack, matchedRawNamesByKey, editorRestaurant])

  const activeFilterDims = (excludedRestaurant.size && !editorRestaurant ? 1 : 0) + (excludedName.size ? 1 : 0) + (excludedPack.size ? 1 : 0)
  const resetAllFilters = () => { setExcludedRestaurant(new Set()); setExcludedName(new Set()); setExcludedPack(new Set()) }

  // «Товары iiko за год» — Excel со ВСЕМИ закупками за последние 12 месяцев (все точки, оба города), не зависит от выбранной точки
  // и фильтров. Недостающие месяцы можно сначала догрузить из iiko (тем же «Обновить iiko», по одному месяцу).
  const [yearStep, setYearStep] = useState('')
  const exportIikoYear = async () => {
    if (yearStep || syncing) return
    // сверка считается по привязкам — несохранённые правки дали бы отчёт, которого нет ни в «Проверке цен», ни у других
    if (catalogDirty) { window.alert('Сначала сохраните или отмените изменения в Справочниках — отчёт считается по сохранённым привязкам.'); return }
    const monthTitle = (m: string) => { const [y, mo] = m.split('-').map(Number); return new Date(y, mo - 1, 1).toLocaleString('ru-RU', { month: 'long', year: 'numeric' }) }
    const now = new Date()
    const months: string[] = []
    for (let i = 11; i >= 0; i--) { const d = new Date(now.getFullYear(), now.getMonth() - i, 1); months.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`) }
    const problems: string[] = []
    try {
      setYearStep('Проверяю загруженные месяцы…')
      let loaded = new Set(((await fetchPeriods()) ?? []).map((p) => p.period))
      const missing = months.filter((m) => !loaded.has(m))
      if (missing.length && window.confirm(`Из iiko ещё не загружены: ${missing.map(monthTitle).join(', ')}.\n\nОК — загрузить их сейчас (может занять несколько минут на месяц), потом выгрузить.\nОтмена — выгрузить только уже загруженные месяцы.`)) {
        for (const m of missing) {
          setYearStep(`Загружаю из iiko: ${monthTitle(m)}…`)
          const r = await updateAll(null, m, 1)
          if (!r.ok) problems.push(`${monthTitle(m)}: ${r.message}`)
        }
        loaded = new Set(((await fetchPeriods()) ?? []).map((p) => p.period))
      }
      setYearStep('Собираю отчёт…')
      // ОДИН лист: строка = месяц + точка + поставщик + товар + фасовка (как прислал iiko), с ценой, планом и статусом по матрице
      // ЭТОГО месяца (та же сверка, что в «Проверке цен») и поставками по дням в разбираемом виде — по файлу можно восстановить
      // закупки целиком (`ГГГГ-ММ-ДД|кол-во|сумма; …`).
      const head = ['Месяц', 'Город', 'Точка', 'Бренд', 'Юрлицо', 'Категория', 'Склады', 'Поставщик (iiko)', 'Товар (iiko)', 'Фасовка',
        'Кол-во', 'Сумма, ₸', 'Цена за ед., ₸', 'Поставщик в матрице', 'Товар в матрице', 'План-цена, ₸', 'Статус', 'Должны покупать у', 'Поставки по дням (дата|кол-во|сумма)']
      const lines: (string | number)[][] = []
      const used: string[] = []
      const r3 = (x: number) => Math.round(x * 1000) / 1000
      for (const mo of months) {
        if (!loaded.has(mo)) continue
        const ds = await fetchDataset(mo).catch(() => null)
        if (!ds?.restaurants) { problems.push(`${monthTitle(mo)}: не удалось прочитать закупки`); continue }
        if (!ds.restaurants.length) continue
        used.push(mo)
        // сверка с матрицей этого месяца — по тем же правилам и привязкам, что «Проверка цен»
        const byKey = new Map<string, Row>()
        let mm: MatchingTable | null = null
        let scoped = new Set<string>()
        try {
          const m = await fetchMatching(mo)
          if (m?.planPairs) {
            mm = withSupplierLinks(m as MatchingTable, edits, manualMode)
            const parsedM = parseDataset(ds)
            scoped = new Set(parsedM.base.map((b) => b.restaurant))
            for (const r of computeRows(parsedM.base, edits, m as MatchingTable, parsedM.restaurants, manualMode)) {
              if (r.unit == null) continue
              // точный ключ (с кол-вом) — две позиции с одним названием в месяце не должны получить чужой статус/вариант
              const k = `${r.restaurant}::${r.supplier}::${r.productRaw}::${r.pack}`
              if (!byKey.has(`${k}::${r3(r.qty)}`)) byKey.set(`${k}::${r3(r.qty)}`, r)
              if (!byKey.has(k)) byKey.set(k, r)
            }
          }
        } catch { mm = null }
        if (!mm) problems.push(`${monthTitle(mo)}: матрица месяца не загрузилась — у строк статус «матрица не загрузилась»`)
        for (const r of ds.restaurants) for (const it of r.items ?? []) {
          if (!it || typeof it.p !== 'string') continue
          const q = Number(it.q) || 0, sum = Number(it.m) || 0
          const k = `${r.name}::${it.s ?? ''}::${it.p}::${it.k ?? ''}`
          const row = byKey.get(`${k}::${r3(q)}`) ?? byKey.get(k)
          // поставщик матрицы — по привязкам этой точки (как сопоставляет «Проверка цен»), а не подпись-переименование
          const canon = mm ? supplierAliasFor(mm, matchRestaurant(edits, r.name), it.s ?? '') ?? '' : ''
          const matrixProduct = row?.productLabel ?? (row?.variants?.length ? row.variants.map((v) => v.label ?? '').filter(Boolean).join(' / ') : '')
          const status = !mm ? 'матрица не загрузилась' : row ? STATUS_META[row.status].label : !scoped.has(r.name) ? 'точка не включена' : 'не сверяется'
          lines.push([
            mo, r.city ?? '', r.name, r.brand ?? '', r.entity ?? '', r.category ?? '', (r.stores ?? []).join('; '),
            it.s ?? '', it.p, it.k ?? '', r3(q), Math.round(sum * 100) / 100, q ? Math.round((sum / q) * 100) / 100 : '',
            canon, matrixProduct, row?.plan ?? row?.designatedPlan ?? '',
            status, row?.designatedSuppliers?.join(', ') ?? '',
            Array.isArray(it.d) ? it.d.map((d: [string, number, number]) => `${d[0]}|${r3(Number(d[1]) || 0)}|${Math.round((Number(d[2]) || 0) * 100) / 100}`).join('; ') : '',
          ])
        }
      }
      if (!lines.length) { window.alert('За последние 12 месяцев закупок не нашлось — сначала загрузите месяцы из iiko.'); return }
      const XLSX = await import('xlsx')
      const wb = XLSX.utils.book_new()
      const title = [`Закупки из iiko и сверка с матрицей: ${monthTitle(months[0])} – ${monthTitle(months[months.length - 1])}, все точки и города. Есть данные за ${used.length} из 12 мес.: ${used.map(monthTitle).join(', ') || '—'}. «не сверяется» — позиции, которые «Проверка цен» не сверяет (перемещения между складами, рынок, исключённые категории); «точка не включена» — точка выключена в «Точках сети»`]
      const ws = XLSX.utils.aoa_to_sheet([title, head, ...lines])
      ws['!cols'] = [{ wch: 8 }, { wch: 9 }, { wch: 22 }, { wch: 16 }, { wch: 14 }, { wch: 10 }, { wch: 22 }, { wch: 28 }, { wch: 34 }, { wch: 12 },
        { wch: 9 }, { wch: 11 }, { wch: 11 }, { wch: 28 }, { wch: 34 }, { wch: 11 }, { wch: 16 }, { wch: 22 }, { wch: 60 }]
      ws['!autofilter'] = { ref: `A2:S${lines.length + 2}` }
      XLSX.utils.book_append_sheet(wb, ws, 'Отчёт')
      XLSX.writeFile(wb, `otchet-iiko-${months[0]}_${months[months.length - 1]}.xlsx`)
      if (problems.length) window.alert(`Excel выгружен, но есть проблемы:\n${problems.join('\n')}`)
    } catch (e) {
      window.alert(`Не получилось выгрузить: ${(e as Error)?.message || e}`)
    } finally { setYearStep('') }
  }

  // выбранная точка сужает все вкладки, в т.ч. «Точки»
  const venuesInScope = useMemo(() => (editorRestaurant ? restaurants.filter((r) => r.name === editorRestaurant) : restaurants), [restaurants, editorRestaurant])
  const productsInScope = useMemo(() => (editorRestaurant ? matrixRows.filter((r) => r.restaurant === editorRestaurant) : matrixRows), [matrixRows, editorRestaurant])
  const productNamed = useMemo(() => productsInScope.filter((r) => rowIikoNames(r).primary !== '').length, [productsInScope, edits.productLinks, matchedRawNamesByKey]) // eslint-disable-line react-hooks/exhaustive-deps
  const venues = useMemo(
    () => (needle ? venuesInScope.filter((r) => r.name.toLowerCase().includes(needle) || (r.alias ?? '').toLowerCase().includes(needle) || r.city.toLowerCase().includes(needle)) : venuesInScope),
    [needle, venuesInScope],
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
          <button
            onClick={() => void exportIikoYear()}
            disabled={!!yearStep || syncing}
            title="Excel со всеми товарами из закупок iiko за последние 12 месяцев — все точки и оба города. Недостающие месяцы можно сначала загрузить из iiko."
            className="chip border-brand-500/40 bg-brand-500/10 text-brand-300 hover:bg-brand-500/20 disabled:opacity-60"
          >
            {yearStep || 'Отчёт iiko за год (Excel)'}
          </button>
        </div>
      </div>

      <Section title={undefined} right={undefined}>
        {/* вкладки · точка · фильтр · поиск — всегда одна строка, точка — постоянной ширины и на одном месте на всех вкладках */}
        <div className="mb-3 flex flex-nowrap items-center gap-2">
            <div className="flex shrink-0 gap-1 rounded-lg bg-ink-800/70 p-1">
              <button onClick={() => { setTab('suppliers'); setLimit(60) }} className={`btn h-8 whitespace-nowrap px-3 text-xs ${tab === 'suppliers' ? 'bg-ink-700 text-fg-50' : 'text-fg-400'}`}>Поставщики ({fmt(matrixSuppliers.length)})</button>
              <button onClick={() => { setTab('products'); setLimit(60) }} className={`btn h-8 whitespace-nowrap px-3 text-xs ${tab === 'products' ? 'bg-ink-700 text-fg-50' : 'text-fg-400'}`}>Товары ({fmt(productsInScope.length)})</button>
              <button onClick={() => { setTab('venues'); setLimit(60) }} className={`btn h-8 whitespace-nowrap px-3 text-xs ${tab === 'venues' ? 'bg-ink-700 text-fg-50' : 'text-fg-400'}`}>Точки ({fmt(venuesInScope.length)})</button>
            </div>
            {/* Точка — общий фильтр для всех вкладок */}
            <div className="relative w-[200px] shrink-0">
              <IPin width={14} height={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-fg-500" />
              <select
                value={editorRestaurant}
                onChange={(e) => { setEditorRestaurant(e.target.value); setQ(''); setLimit(60) }}
                className={`h-10 w-full appearance-none truncate rounded-lg border bg-ink-900/60 pl-8 pr-8 text-sm text-fg-100 focus:border-brand-500 focus:outline-none ${editorRestaurant ? 'border-brand-500/50' : 'border-ink-600'}`}
                title="Показать только эту точку"
              >
                <option value="">Все точки</option>
                {restaurants.map((r) => <option key={r.name} value={r.name}>{r.name}</option>)}
              </select>
              <IChevron width={13} height={13} className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 rotate-90 text-fg-500" />
            </div>
          {/* Поиск — на любой вкладке в одном и том же месте этой группы; на
              Товарах перед ним появляется значок фильтра, слева от поиска. */}
          <div className="flex min-w-0 flex-1 items-center justify-end gap-2">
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
                    {!editorRestaurant && (
                      <FilterSection
                        label="Ресторан" active={excludedRestaurant.size > 0} open={filterSection === 'restaurant'}
                        onToggle={() => setFilterSection((s) => (s === 'restaurant' ? null : 'restaurant'))}
                      >
                        <ValueChecklist values={restaurantValues} excluded={excludedRestaurant} onChange={(next) => { setLimit(60); setExcludedRestaurant(next) }} />
                      </FilterSection>
                    )}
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
            <div className="relative min-w-0 flex-1 sm:max-w-xs">
              <ISearch className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-fg-500" width={16} height={16} />
              <input
                value={q}
                onChange={(e) => { setQ(e.target.value); setLimit(60) }}
                placeholder={tab === 'products' ? 'Поиск товара или поставщика…' : tab === 'suppliers' ? 'Поиск поставщика или компании…' : 'Поиск точки или города…'}
                className="h-10 w-full rounded-lg border border-ink-600 bg-ink-900/60 pl-9 pr-3 text-sm text-fg-100 placeholder:text-fg-600 focus:border-brand-500 focus:outline-none"
              />
            </div>
          </div>
        </div>



        {tab === 'products' && (
          <div className="mb-3 flex flex-wrap items-center gap-2">
            {([
              ['all', `Все (${fmt(productsInScope.length)})`, pFilter === 'all', () => setPFilter('all')],
              ['named', `Записано название из iiko (${fmt(productNamed)})`, pFilter === 'named', () => setPFilter('named')],
              ['noname', `Не записано (${fmt(productsInScope.length - productNamed)})`, pFilter === 'noname', () => setPFilter('noname')],
              ['changed', `Изменённые (${fmt(productsInScope.filter((r) => changeIdx.tgt.has(rowTargetKey(r))).length)})`, pFilter === 'changed', () => setPFilter('changed')],
            ] as [string, string, boolean, () => void][]).map(([id, label, on, go]) => (
              <button key={id} onClick={() => { go(); setLimit(60) }}
                className={`chip transition-colors ${on ? 'border-brand-400 bg-brand-500/10 text-brand-300' : 'border-ink-600 text-fg-400 hover:text-fg-200'}`}>{label}</button>
            ))}
            <InfoTip text="«Записано» — у товара матрицы указано, как он называется в iiko. «Не записано» — названия из iiko ещё нет: выберите его в поле справа. «Изменённые» — несохранённые изменения. Всё хранится в программе, в Google-таблицу ничего не пишется." align="left" />
          </div>
        )}

        {tab === 'suppliers' && (
          <div className="mb-3 flex flex-wrap gap-2">
            {([
              ['all', `Все (${fmt(supplierCounts.all)})`],
              ['linked', `Записана компания из iiko (${fmt(supplierCounts.all - supplierCounts.nolink)})`],
              ['nolink', `Не записана (${fmt(supplierCounts.nolink)})`],
              ['changed', `Изменённые (${fmt(matrixSuppliers.filter((x) => supplierChanged(x).length > 0).length)})`],
            ] as [SupplierFilter, string][]).map(([id, label]) => (
              <button
                key={id}
                onClick={() => { setSFilter(id); setLimit(60) }}
                className={`chip transition-colors ${sFilter === id ? 'border-brand-400 bg-brand-500/10 text-brand-300' : 'border-ink-600 text-fg-400 hover:text-fg-200'}`}
              >
                {label}
              </button>
            ))}
            {!readOnly && (
              <button
                onClick={() => void fillFromMatrix()}
                title="Подставить компании из iiko, которые названы в матрице (колонка «Названия компаний как в iiko») и реально покупались в точке. Уже записанное не меняется. Сохраняется кнопкой «Сохранить» внизу."
                className="chip ml-auto border-brand-500/40 bg-brand-500/10 text-brand-300 hover:bg-brand-500/20"
              >
                Подставить компании из матрицы{editorRestaurant ? ` · ${editorRestaurant}` : ''}
              </button>
            )}
          </div>
        )}
        {tab === 'suppliers' && fillNote && (
          <div className="mb-3 flex items-start justify-between gap-3 rounded-lg border border-brand-500/30 bg-brand-500/[0.06] px-3 py-2 text-xs text-fg-300">
            <span>{fillNote}</span>
            <button onClick={() => setFillNote('')} className="shrink-0 text-fg-500 hover:text-fg-200" title="Скрыть">×</button>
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
                  <th className="th w-[40%]">Поставщик из матрицы <InfoTip text="Все поставщики из матрицы (Google-таблицы). Новый поставщик в таблице появится здесь после «Обновить матрицу»." /></th>
                  <th className="th w-[60%]">Компания из iiko <InfoTip text="Как этот поставщик называется в закупках iiko. Выберите из списка — привязка запишется во все точки, где поставщик есть в матрице (или только в выбранную точку). × — отвязать. Сохраняется кнопкой «Сохранить» внизу." /></th>
                </tr>
              ) : tab === 'products' ? (
                <tr>
                  {!editorRestaurant && (
                    <th className="th w-[14%]">Ресторан <InfoTip text="Точка, к которой относится эта позиция — план-цена в матрице обычно своя у каждого ресторана, даже для того же товара и поставщика." /></th>
                  )}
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
                ? (shown as MatrixSupplier[]).map((s) => {
                    const sChanges = supplierChanged(s)
                    const raws = [...new Map(s.links.map((l) => [norm(l.raw), l.raw])).values()]
                    return (
                      <tr key={s.key} className="row-hover hover:bg-ink-800/40">
                        <td className="td relative overflow-hidden">
                          {changedBar(sChanges.length > 0)}
                          <span className="flex min-w-0 items-center gap-2">
                            <IStore width={14} height={14} className="shrink-0 text-fg-600" /><HoverName text={s.canon} lines={2} className="font-medium text-fg-100" />
                            {/* ссылка, а не <button>: переход должен работать и в «только просмотр» (fieldset disabled гасит кнопки) */}
                            <a
                              href="#" role="button"
                              onClick={(e) => { e.preventDefault(); setTab('products'); setQ(s.canon); setLimit(60) }}
                              title="Товары этого поставщика в матрице"
                              className="ml-auto shrink-0 rounded-md px-1.5 py-0.5 text-[11px] text-brand-300 hover:bg-brand-500/10"
                            >
                              Товары →
                            </a>
                          </span>
                        </td>
                        <td className="td overflow-hidden">
                          {raws.length > 0 && (
                            <div className="flex flex-wrap items-center gap-1.5">
                              {raws.map((r) => (
                                <span key={r} className="chip max-w-full gap-1 border-ink-600 bg-ink-800/60 text-[11px] text-fg-200">
                                  <span className="truncate" title={r}>{r}</span>
                                  {!readOnly && (
                                    <button onClick={() => unlinkCompany(s, r)} className="shrink-0 text-fg-500 hover:text-bad" title="Отвязать эту компанию из iiko">×</button>
                                  )}
                                </span>
                              ))}
                              {!readOnly && addingFor !== s.key && (
                                <button onClick={() => { setAddingFor(s.key); setTimeout(() => (document.querySelector(`[data-add="${CSS.escape(s.key)}"] input`) as HTMLInputElement | null)?.focus(), 0) }} className="text-[11px] text-brand-300 hover:text-brand-200" title="Привязать ещё одно написание из iiko">+ ещё</button>
                              )}
                            </div>
                          )}
                          {!readOnly && (raws.length === 0 || addingFor === s.key) && (
                            <div
                              data-add={s.key}
                              className={raws.length ? 'mt-1.5' : ''}
                              onKeyDown={(e) => { if (e.key === 'Escape') setAddingFor(null) }}
                              onBlur={(e) => { const v = (e.target as HTMLInputElement).value; if (!v && raws.length) setTimeout(() => setAddingFor((k) => (k === s.key ? null : k)), 150) }}
                            >
                              <ProductLabelSuggest
                                key={`add-${addKey}`}
                                value=""
                                suggestions={iikoCompanyOptions}
                                placeholder="Выберите компанию из iiko"
                                matchOnly
                                onCommit={(v) => { if (v.trim()) { linkCompany(s, v.trim()); setAddingFor(null) } }}
                              />
                            </div>
                          )}
                          {readOnly && raws.length === 0 && <span className="text-xs text-fg-500">—</span>}
                          <ChangedMark refs={sChanges} />
                        </td>
                      </tr>
                    )
                  })
                : tab === 'products'
                ? (shown as typeof matrixRowsFiltered).map((row) => {
                    const { primary, extra } = rowIikoNames(row)
                    const pChanges = changeIdx.tgt.get(rowTargetKey(row)) ?? []
                    return (
                      <tr key={row.key} className="row-hover hover:bg-ink-800/40">
                        {!editorRestaurant && (
                          <td className="td relative overflow-hidden text-xs text-fg-400">
                            {changedBar(pChanges.length > 0)}
                            <span className="flex min-w-0 items-center gap-1.5"><IPin width={12} height={12} className="shrink-0 text-fg-600" /><HoverName text={row.restaurant} /></span>
                          </td>
                        )}
                        <td className="td relative overflow-hidden text-xs text-fg-400">{editorRestaurant && changedBar(pChanges.length > 0)}<HoverName text={row.supplier} lines={2} /></td>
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
                : tab === 'suppliers' && sFilter === 'nolink' ? 'У всех поставщиков матрицы записана компания из iiko.'
                : (tab === 'suppliers' && sFilter === 'changed') || (tab === 'products' && pFilter === 'changed') ? 'Несохранённых изменений здесь нет.'
                : tab === 'products' && pFilter === 'noname' ? 'У всех товаров матрицы записано название из iiko.'
                : (tab === 'suppliers' && sFilter === 'linked') || (tab === 'products' && pFilter === 'named') ? 'Здесь пока ничего не записано.'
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

