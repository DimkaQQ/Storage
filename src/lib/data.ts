// Приложение НЕ несёт в себе ничьих данных (ни закупок, ни матрицы, ни названий точек): всё приходит с сервера организации —
// из iiko и из подключённой Google-таблицы. Пока их нет, показываются пустые состояния. BUNDLED_* — только «пустышки» для
// начального состояния и параметров по умолчанию.
export const BUNDLED_PERIODS: { period: string; periodLabel: string }[] = []

/**
 * The plan matrix — the same справочник (supplier alias dictionary) and
 * restaurant-scoped price table the client keeps in Excel. Bundled straight
 * into the app so matching runs entirely client-side.
 *
 * Prices are keyed per RESTAURANT, not just per supplier+product — the same
 * поставщик+товар can have a different negotiated price at different points
 * (confirmed straight from their matrix: one item priced differently across
 * three restaurant tabs for the same supplier).
 *
 * The matrix itself is versioned per period too, same as the facts — prices
 * genuinely move month to month (verified: 244 pack-level prices differ
 * between the May and June exports), so May's facts must be checked against
 * May's matrix, not whichever month was uploaded last.
 */
export interface MatchingTable {
  supplierAlias: Record<string, string>       // "restaurant::iiko supplier name" (norm) -> canonical supplier name — ресторан в ключе, потому что одна и та же D-колонка (iiko-алиас) реально писалась по-разному в разных вкладках таблицы для одного и того же поставщика
  planPairs: Record<string, number>           // "restaurant::supplier::product" (norm) -> plan price
  planPairsByPack: Record<string, number>     // "restaurant::supplier::product::pack" (norm) -> plan price
  productLabels: Record<string, string>       // same keys as planPairs/planPairsByPack -> их собственное "Наименование товара" (колонка I)
  noPriceExact: Record<string, true>          // same keys as planPairs/planPairsByPack -> связь с iiko прописана точно, но цены (H) просто нет
  // same keys as planPairs/planPairsByPack -> ВСЕ различимые варианты цена+название, что реально встретились в таблице под этим ключом, когда их больше одного (см. syncMatrix в server/src/sheets.js) — опционально, старые вшитые демо-матрицы (src/data/matching-*.json) его не содержат вовсе.
  ambiguous?: Record<string, { price: number; label: string | null }[]>
  // "restaurant::supplier" (norm) -> порядковый номер, по которому этот
  // поставщик впервые встретился на вкладке ЭТОГО ресторана в самой
  // Google-таблице (сверху вниз) — см. syncMatrix в server/src/sheets.js.
  // Нужен только для сортировки "Проверки цен" в том же порядке, что и
  // сама матрица (попросили явно: так проще сверять вручную, когда все
  // позиции одного поставщика идут подряд, как в таблице, а не вразнобой
  // по алфавиту). Опционально — старые вшитые демо-матрицы (src/data/
  // matching-*.json) его не содержат, тогда сортировка по этому полю
  // просто не работает (все поставщики равны между собой), без ошибок.
  supplierOrder?: Record<string, number>
  // РУЧНОЙ РЕЖИМ (см. withSupplierLinks): сопоставление только по привязкам из программы, без совпадения по тексту и подбора по похожему названию
  manual?: boolean
  manualAlias?: Record<string, string>  // только ручные привязки поставщиков: `ресторан::iiko-текст` -> канон
  // same keys as planPairs/planPairsByPack -> true, если у этой строки
  // матрицы пустая колонка E ("Наименования как в iiko") — строку всё
  // равно не пропускаем (см. syncMatrix в server/src/sheets.js, nameBasis),
  // вместо E временно используется их собственное описание (I), но это
  // НАШЕ решение за них, не факт, что потом совпадёт с тем, что реально
  // пришлёт iiko. Явно помечаем такие ключи — прямой запрос: не гадать
  // молча, а показать в Справочниках "допишите название в iiko", раз мы
  // не можем писать обратно в саму Google-таблицу (сервисный аккаунт —
  // только чтение).
  noIikoName?: Record<string, true>
  // norm-имя -> основное название вкладки/ресторана матрицы (только вкладки, где нашлись строки) — список для привязки точки из iiko в Справочниках → Точки. Опционально: у ранее синканной матрицы его нет до следующего синка.
  restaurantNames?: Record<string, string>
  // norm-имя -> название вкладки ровно как в таблице (у известных вкладок основное название может отличаться: 'Renee' -> 'Рене') и список вкладок по таблицам (Алматы/Астана) — подписи и фильтр выбора вкладки в Справочниках → Точки; ставит синк матрицы.
  tabTitles?: Record<string, string>
  tabsByTarget?: { almaty?: string[]; astana?: string[] }
  // все листы таблицы по городам (включая не взятые) — для выбора в Настройки iiko → «Листы таблицы»; ставит синк матрицы
  allTabsByTarget?: { almaty?: string[]; astana?: string[] }
}
/** Пустая матрица — пока таблица с план-ценами не подключена. */
export const EMPTY_MATCHING: MatchingTable = { supplierAlias: {}, planPairs: {}, planPairsByPack: {}, productLabels: {}, noPriceExact: {} }

// Схлопываем повторяющиеся пробелы (не только обрезаем края) — иначе
// задвоенный пробел в самом iiko-тексте ("судака  с/м." вместо "судака
// с/м.", живой кейс) делает ключ сопоставления другой строкой, чем тот же
// товар в матрице, и точный матч молча теряется. sheets.js на сервере уже
// делает это при сборке матрицы (её norm) — здесь та же нормализация
// нужна и для текста самой закупки, иначе их ключи просто разные строки.
export const norm = (s: string) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase()

/**
 * supplierAlias теперь ключи "ресторан::iiko-имя" (см. MatchingTable) —
 * для мест, где известен КОНКРЕТНЫЙ ресторан закупки (resolveRowPlan,
 * показ названия строки), нужен именно его канон, не чей-то чужой.
 *
 * Вшитые демо-датасеты (src/data/matching-*.json) собраны отдельным
 * скриптом ДО этого изменения и всё ещё хранят supplierAlias плоским
 * (без ресторана в ключе) — пересобрать их здесь нечем (исходной Excel-
 * таблицы под рукой нет). Фолбэк на старый плоский ключ держит демо-режим
 * рабочим: у живых (синканных через sheets.js) данных плоского ключа
 * просто не существует, так что для них фолбэк — no-op.
 */
/**
 * Убирает форму юрлица (ИП/ТОО) и кавычки — остаётся только содержательная
 * часть названия, по которой и имеет смысл искать совпадение (см.
 * fuzzySupplierMatch). "ИП \" Pelagia KZ \"" -> "pelagia kz".
 */
function coreSupplierText(s: string): string {
  return norm(s).replace(/["«»']/g, '').replace(/^(ип|тоо|ao|ip|too)\s+/, '').trim()
}

// matching.supplierAlias хранит каноническое "полное" название поставщика
// (их же колонка C — "Название поставщика основного") — одно и то же
// физическое юрлицо иногда ведёт закупки под НЕСКОЛЬКИМИ разными именами
// (живой случай: "Семь морей ТОО Семь морей Алматы Своя коптильня / ИП
// PELAGIA KZ" — для одних точек в матрице записан iiko-алиас "Семь морей",
// для других — "Pelagia KZ", сама канонiческая строка содержит оба).
// Кэш различных канонических значений — тот же принцип, что у
// designatedIndexCache ниже: строится один раз на пару (matching, restaurant)
// (сам matching неизменяемый), а не на каждый вызов fuzzySupplierMatch.
//
// Скоуп строго по ресторану (ключи supplierAlias теперь "ресторан::..." —
// см. комментарий у MatchingTable) — ЖИВОЙ случай: "Токуев Руслан" из
// закупки одного ресторана однозначно фуззи-матчился на "ИП Токуев...", а
// добавление в матрицу СОВСЕМ ДРУГОГО ресторана канона, чей кусок тоже
// содержал похожий текст, делало matches.size > 1 — подошли бы ОБА, и
// находка откатывалась на null ("не сопоставлено") для ОБОИХ ресторанов,
// хотя для каждого по отдельности совпадение было однозначным. Раньше тут
// бралось Object.values() по всей сети сразу, без разбора ресторана.
const canonicalValuesCache = new WeakMap<MatchingTable, Map<string, string[]>>()
function canonicalValues(matching: MatchingTable, restaurant: string): string[] {
  let byRestaurant = canonicalValuesCache.get(matching)
  if (!byRestaurant) { byRestaurant = new Map(); canonicalValuesCache.set(matching, byRestaurant) }
  const cached = byRestaurant.get(restaurant)
  if (cached) return cached
  const prefix = `${restaurant}::`
  const scoped = Object.entries(matching.supplierAlias).filter(([k]) => k.startsWith(prefix)).map(([, v]) => v)
  // Вшитые демо-датасеты (src/data/matching-*.json) собраны ДО того, как
  // ключи supplierAlias стали "ресторан::..." — там ключ плоский (без
  // ресторана вообще), scoped всегда будет пуст, и различить своё/чужое
  // нечем — используем все значения как раньше, иначе демо-режим вообще
  // перестал бы фуззи-матчить.
  const result = scoped.length > 0
    ? [...new Set(scoped)]
    : [...new Set(Object.entries(matching.supplierAlias).filter(([k]) => !k.includes('::')).map(([, v]) => v))]
  byRestaurant.set(restaurant, result)
  return result
}

// Канонические строки — это "/"-разделённый список альтернативных имён
// одного и того же поставщика (их же колонка C) — разбиваем на отдельные
// содержательные куски (без ИП/ТОО/кавычек) один раз на (matching,
// restaurant), тот же принцип кэша, что у canonicalValues выше.
const canonicalPartsCache = new WeakMap<MatchingTable, Map<string, Map<string, string[]>>>()
function canonicalParts(matching: MatchingTable, restaurant: string): Map<string, string[]> {
  let byRestaurant = canonicalPartsCache.get(matching)
  if (!byRestaurant) { byRestaurant = new Map(); canonicalPartsCache.set(matching, byRestaurant) }
  const cached = byRestaurant.get(restaurant)
  if (cached) return cached
  const result = new Map<string, string[]>()
  for (const c of canonicalValues(matching, restaurant)) {
    result.set(c, c.split('/').map(coreSupplierText).filter((p) => p.length >= 3))
  }
  byRestaurant.set(restaurant, result)
  return result
}

/**
 * Обратный поиск — когда точного совпадения iiko-алиаса нет (см.
 * supplierAliasFor/anySupplierAlias выше). Сверяем содержательную часть
 * raw-названия (без ИП/ТОО/кавычек) с каждым отдельным именем внутри
 * канонической строки — не одной большой строкой целиком, а по кускам
 * (см. canonicalParts), и в ОБЕ стороны:
 *  - raw короче канона ("Pelagia KZ" у "...Семь морей... / ИП PELAGIA
 *    KZ") — кусок канона содержит raw;
 *  - raw длиннее канона ("Токуев Руслан" у "ИП Токуев / ИП Мит...") —
 *    сам raw содержит кусок канона (имя+фамилия в закупке, в матрице
 *    записана только фамилия).
 * Совпадение засчитывается только если оно ОДНОЗНАЧНО (ровно один канон
 * подошёл) — та же осторожность, что и везде в этом файле: лучше оставить
 * "не сопоставлено", чем угадать неверно. Канонические варианты берутся
 * строго из матрицы ЭТОГО ресторана (restaurant уже норм'нут вызывающим
 * кодом) — см. комментарий у canonicalValues про риск чужого ресторана.
 */
function fuzzySupplierMatch(matching: MatchingTable, restaurant: string, rawSupplier: string): string | null {
  const core = coreSupplierText(rawSupplier)
  if (core.length < 3) return null // слишком короткий кусок — риск случайных совпадений
  const matches = new Set<string>()
  for (const [canonical, parts] of canonicalParts(matching, restaurant)) {
    if (parts.some((p) => core.includes(p) || p.includes(core))) matches.add(canonical)
  }
  return matches.size === 1 ? [...matches][0] : null
}

export function supplierAliasFor(matching: MatchingTable, restaurant: string, rawSupplier: string): string | null {
  const r = norm(restaurant)
  if (matching.manual) return matching.manualAlias?.[`${r}::${norm(rawSupplier)}`] ?? null // ручной режим: только привязки из программы
  return matching.supplierAlias[`${r}::${norm(rawSupplier)}`]
    ?? matching.supplierAlias[norm(rawSupplier)]
    ?? fuzzySupplierMatch(matching, r, rawSupplier)
    ?? null
}

const supplierLinksCache = new WeakMap<MatchingTable, { links: Record<string, SupplierLink>; venueOverrides: Edits['venueOverrides']; manual: boolean; out: MatchingTable }>()
/**
 * Матрица + ручные привязки поставщиков из программы: те же ключи, что у колонки D (`ресторан::iiko-текст` → канон),
 * поэтому supplierAliasFor/anySupplierAlias и всё сопоставление работают без изменений. Ручная привязка побеждает.
 * manual (ручной режим) — автоматика выключена полностью: поставщик определяется ТОЛЬКО по привязкам из программы
 * (matching.manualAlias), товар — только по productLinks (см. resolveRowPlan); матрица даёт названия и цены.
 * Кэш по ссылке на матрицу и на карту привязок, чтобы не пересобирать матрицу на каждый пересчёт.
 */
export function withSupplierLinks(matching: MatchingTable, edits: Pick<Edits, 'supplierLinks' | 'venueOverrides'>, manual = false): MatchingTable {
  const links = edits.supplierLinks ?? {}
  if (!manual && Object.keys(links).length === 0) return matching
  const hit = supplierLinksCache.get(matching)
  if (hit && hit.links === links && hit.venueOverrides === edits.venueOverrides && hit.manual === manual) return hit.out
  const manualAlias: Record<string, string> = {}
  for (const l of Object.values(links)) manualAlias[`${norm(matchRestaurant(edits, l.restaurant))}::${norm(l.rawSupplier)}`] = l.canon
  const out: MatchingTable = manual
    ? { ...matching, manual: true, manualAlias }
    : { ...matching, supplierAlias: { ...matching.supplierAlias, ...manualAlias } }
  supplierLinksCache.set(matching, { links, venueOverrides: edits.venueOverrides, manual, out })
  return out
}

/**
 * Для мест БЕЗ привязки к конкретной закупке (Справочники → Компании,
 * счётчик "новых" поставщиков, автоподсказки при переименовании) — тот же
 * raw iiko-текст мог оказаться с разным каноном в разных ресторанах;
 * здесь это не угадывается, просто берётся первый найденный — для
 * информационного списка/подсказки этого достаточно, в отличие от
 * сопоставления закупки с планом (там нужен supplierAliasFor с точным
 * рестораном). Тот же фолбэк на плоский ключ для вшитых демо-датасетов,
 * что и в supplierAliasFor.
 */
// Глобальный (без скоупа по ресторану) фуззи-поиск — только для
// anySupplierAlias, которая сознательно не различает рестораны (см. её
// комментарий выше). fuzzySupplierMatch (restaurant-scoped) тут не
// подходит: один общий кэш на весь matching, без привязки к конкретному
// ресторану.
const canonicalPartsAnyCache = new WeakMap<MatchingTable, Map<string, string[]>>()
function canonicalPartsAny(matching: MatchingTable): Map<string, string[]> {
  const cached = canonicalPartsAnyCache.get(matching)
  if (cached) return cached
  const values = [...new Set(Object.values(matching.supplierAlias))]
  const result = new Map<string, string[]>()
  for (const c of values) result.set(c, c.split('/').map(coreSupplierText).filter((p) => p.length >= 3))
  canonicalPartsAnyCache.set(matching, result)
  return result
}
function fuzzySupplierMatchAny(matching: MatchingTable, rawSupplier: string): string | null {
  const core = coreSupplierText(rawSupplier)
  if (core.length < 3) return null
  const matches = new Set<string>()
  for (const [canonical, parts] of canonicalPartsAny(matching)) {
    if (parts.some((p) => core.includes(p) || p.includes(core))) matches.add(canonical)
  }
  return matches.size === 1 ? [...matches][0] : null
}

export function anySupplierAlias(matching: MatchingTable, rawSupplier: string): string | null {
  const flat = norm(rawSupplier)
  if (matching.manual) {
    const suffix = `::${flat}`
    for (const k in matching.manualAlias) if (k.endsWith(suffix)) return matching.manualAlias[k]
    return null
  }
  if (matching.supplierAlias[flat] != null) return matching.supplierAlias[flat]
  const suffix = `::${flat}`
  for (const k in matching.supplierAlias) if (k.endsWith(suffix)) return matching.supplierAlias[k]
  return fuzzySupplierMatchAny(matching, rawSupplier)
}

/**
 * Фасовка в отчёте iiko и в матрице иногда набрана по-разному для одного и
 * того же веса: запятая вместо точки в дроби ("1*0,500" vs "1*0.500"),
 * лишняя точка-сокращение в конце ("500гр." vs "500гр"). Без этого такие
 * пары не совпадают как строки — реальный матч теряется (тот же класс
 * проблемы, что был у Ayakaz, только тут виновато форматирование текста,
 * а не сборка данных). matching.json уже собран с этой же нормализацией
 * фасовки, так что она обязана совпадать с extract.py дословно.
 */
export const normPack = (s: string) => {
  let p = norm(s)
  p = p.replace(/(?<=\d),(?=\d)/g, '.')
  p = p.replace(/\.$/, '')
  return p
}

/**
 * Их же описание товара (столбец I) — просто человекочитаемый текст и
 * иногда расходится по формулировке с названием из iiko (D/E): например
 * факт "Оливки б/к." (без косточки), а их описание — "с косточкой". Привязка
 * (D/E) при этом точная, план верный — а название из iiko в приложении и
 * так везде на последнем месте, после поставщика/фасовки/цены: сам iiko
 * нередко заводит один артикул на несколько разных реальных товаров сразу
 * (та же история, что с "Пюре в асс"/"Ягода с/м в асс"), так что его текст
 * не показатель. Их собственное описание (то, что реально привезли) —
 * доверенное, показываем всегда как есть, не сверяя с текстом из iiko.
 */
function safeLabel(_product: string, label: string | null | undefined): string | null {
  return label || null
}

/** Raw purchase fact as extracted from the iiko report. */
interface RawItem {
  s: string  // supplier (as in iiko)
  p: string  // product (as in iiko)
  k: string  // packaging
  q: number  // quantity
  m: number  // total sum, тг
  c?: string // их же комментарий к этой строке закупки в iiko-отчёте (если есть)
  d?: DayQty[] // раскладка по дням (сервер кладёт, только если сумма по дням сошлась с итогом), см. buildDataset
  v?: 1      // свежие овощи/фрукты (категория iiko «Овощи/Зелень/Фрукты/Ягоды») — только для «Динамики цен», см. parseDataset
}
/** [ГГГГ-ММ-ДД, количество, сумма ₸] — закупка позиции за один день (несколько накладных в один день — сложены) */
export type DayQty = [string, number, number]
interface RawRestaurant {
  name: string
  stores?: string[]
  entity: string
  brand: string
  city: string
  category: string
  items: RawItem[]
}
interface RawDataset {
  period: string
  periodLabel: string
  city: string
  category: string
  restaurants: RawRestaurant[]
}

export type Status = 'ok' | 'wrongSupplier' | 'nomatrix' | 'notPurchased'

export interface Row {
  id: string
  restaurant: string
  brand: string
  city: string
  entity: string
  category: string
  supplier: string
  supplierLabel: string | null  // их название компании из матрицы (колонка C), когда отличается от того, что пишет iiko
  product: string
  productRaw: string  // название товара как в iiko, без переименований/подмены — нужно для setPackAlias (Row.product может быть подменён на их название)
  productLabel: string | null  // их собственное "Наименование товара" из матрицы (только когда status === 'ok')
  isAssortment: boolean  // true, если под этим iiko-названием у этого поставщика в матрице реально несколько разных товаров (категория-ассортимент, например "Пюре в асс") — различить их можно только по фасовке
  isPackSensitive: boolean  // true только для реальных категорий-ассортиментов (пюре/ягоды в асс, см. isPackSensitiveProduct) — НЕ то же самое, что isAssortment: тот становится true у любой пары, которая в матрице прайсована только с фасовкой и ни разу без (живой случай — "Бобы Эдамаме фасоль" никогда не продаётся россыпью, но это один конкретный товар, а не "вкус из нескольких"). Явно просили не показывать мелкую подпись с фасовкой под названием для таких обычных товаров — только там, где фасовка и есть разница между вариантами.
  pack: string
  qty: number
  days?: DayQty[]      // закупки по дням внутри периода (см. BaseRow.days)
  unit: number | null  // null для позиции из матрицы, которую в этом периоде вообще не покупали (status при этом всё ещё 'ok' — она есть в плане)
  plan: number | null
  diffPct: number | null   // (unit - plan)/plan — informational only, no overpay/saving concept
  status: Status
  designatedSuppliers: string[]  // only set for status === 'wrongSupplier' — who it should have been bought from
  designatedPriced?: string[]  // те из designatedSuppliers, чья цена реально вошла в designatedPlan (у остальных в матрице цены на эту фасовку нет)
  designatedPlan: number | null  // план-цена (за единицу) назначенного поставщика из designatedSuppliers, когда она известна — самая низкая среди назначенных и их строк этого товара (с 9.12.2026; раньше средняя); только для status === 'wrongSupplier'; r.plan для таких строк всегда null (см. resolveRowPlan), а эта цена нужна отдельно для денежной разницы на Обзоре (см. wrongSupplierFactPlan)
  note: string | null  // их комментарий к этой закупке в iiko, либо пояснение "нет плановой цены" для unpriced-совпадений
  availableFasovki: FasovkaOption[]  // прайсованные варианты фасовки у этого же поставщика, ни один не совпал с фактом — предложить выбрать вручную (см. packFixKey)
  packFixKey: string | null  // ключ для setPackAlias — есть, только когда availableFasovki непусто
  matchedKey: string | null  // ключ matching.planPairs/planPairsByPack, который эта закупка реально притянула (status === 'ok') — нужен, чтобы показать в Справочниках, какое именно iiko-название сейчас подтягивается к строке матрицы, даже когда это чистое текстовое совпадение, без явной привязки
  isTotalRow: boolean  // похоже на строку-итог из исходного отчёта ("...всего"), а не отдельную закупку — показать приглушённо, объяснение уже в note
  rowKey: string  // стабильный ключ этой ровно закупки (период+ресторан+поставщик+товар+фасовка+кол-во+сумма, как их прислал iiko) — для комментария/цвета строки (edits.rowComments/rowColors), НЕ то же самое что id (id — просто порядковый номер за один парсинг, от захода к заходу может быть другим)
  userComment: string | null  // свой комментарий пользователя к этой закупке (Проверка цен) — отдельно от note/b.comment (их же комментарий из iiko)
  rowColor: RowColor | null  // цветовая метка строки, если поставили вручную
  ambiguousOptions: AmbiguousVariant[] | null  // см. AmbiguousVariant — непустой, когда эта строка притянула неоднозначный ключ матрицы и выбор ещё не сделан (edits.ambiguousChoices[rowKey])
  variants?: { price: number; label: string | null }[] | null  // >1 прайсованных вариантов одной пары (разные бренды/фасовки под одним iiko-названием, см. pairVariantsOf) — plan тут их среднее, сами варианты показываются привязанными строками под этой
  matrixOrder: number  // порядок поставщика на вкладке этого ресторана в самой матрице (см. MatchingTable.supplierOrder) — Infinity, если поставщик в матрице для этого ресторана не встретился вовсе (сортировка просто кидает такие в конец)
}

/**
 * Небольшая фиксированная палитра — проще ссылаться по имени, чем хранить
 * произвольный hex. rowBg было /10 (10% непрозрачности) — на практике
 * почти не видно, особенно в светлой теме (светлый тон на светлом фоне),
 * да и в тёмной тоже едва заметно; подняли до /20, и добавили отдельный
 * rowBgHover — ЗАМЕНЯТЬ общий hover:bg-ink-800/40 у цветных строк нельзя
 * (именно так цвет раньше пропадал при наведении, см. PriceCheck.tsx),
 * вместо этого при наведении усиливаем ТОТ ЖЕ цвет, а не перебиваем его
 * нейтральным оттенком.
 */
export type RowColor = 'red' | 'orange' | 'yellow' | 'green' | 'blue' | 'purple'
export const ROW_COLORS: { id: RowColor; label: string; dot: string; rowBg: string; rowBgHover: string }[] = [
  { id: 'red', label: 'Красный', dot: 'bg-red-500', rowBg: 'bg-red-500/20', rowBgHover: 'hover:bg-red-500/30' },
  { id: 'orange', label: 'Оранжевый', dot: 'bg-orange-500', rowBg: 'bg-orange-500/20', rowBgHover: 'hover:bg-orange-500/30' },
  { id: 'yellow', label: 'Жёлтый', dot: 'bg-yellow-400', rowBg: 'bg-yellow-400/20', rowBgHover: 'hover:bg-yellow-400/30' },
  { id: 'green', label: 'Зелёный', dot: 'bg-green-500', rowBg: 'bg-green-500/20', rowBgHover: 'hover:bg-green-500/30' },
  { id: 'blue', label: 'Синий', dot: 'bg-blue-500', rowBg: 'bg-blue-500/20', rowBgHover: 'hover:bg-blue-500/30' },
  { id: 'purple', label: 'Фиолетовый', dot: 'bg-purple-500', rowBg: 'bg-purple-500/20', rowBgHover: 'hover:bg-purple-500/30' },
]

/** Ключ для edits.rowComments/rowColors — по содержимому исходной закупки, не по Row.id (тот меняется от парсинга к парсингу). */
export function buildRowKey(b: Pick<BaseRow, 'period' | 'restaurant' | 'supplier0' | 'product0' | 'pack' | 'qty' | 'sum'>): string {
  return [b.period, norm(b.restaurant), norm(b.supplier0), norm(b.product0), normPack(b.pack), b.qty, b.sum].join('::')
}

// Нули и пустые графы не показываем. Раньше (ТЗ) прятали и позиции с оборотом до 1000 ₸ —
// октябрь 2026, по решению заказчика порог снят: мелкие закупки (сгущёнка 850 ₸, сода 350 ₸)
// пропадали из Проверки цен, хотя они есть в матрице. Строка видна при обороте > MIN_TURNOVER.
export const MIN_TURNOVER = 0

/** Immutable base row parsed from the dataset (original names, no plan resolution yet). */
export interface BaseRow {
  id: string
  period: string  // нужен для rowKey (комментарий/цвет строки) — одна и та же закупка не должна путаться с такой же в другом месяце
  restaurant: string
  brand: string
  city: string
  entity: string
  category: string
  supplier0: string
  product0: string
  pack: string
  qty: number
  sum: number
  unit: number
  comment: string | null
  isTotalRow: boolean  // "поставщик" типа `ИП "Коженков" всего` — похоже на строку-итог из исходного отчёта, а не отдельную закупку (см. parseDataset)
  days?: DayQty[]      // закупки по дням (Динамика цен → раскрытие строки); нет у месяцев, загруженных до раскладки по дням
  produce?: boolean    // свежие овощи/фрукты — есть только при parseDataset(…, { withProduce: true }) («Динамика цен»)
}

/** Manual corrections to a venue's meta — for when auto-derived data is wrong. */
export interface VenuePatch { city?: string; brand?: string; entity?: string; category?: string; alias?: string; matrix?: string }

/**
 * User edits layered over the immutable base data — deliberately minimal.
 * The matrix itself (Excel) stays the source of truth for plan prices; this
 * app's job is matching iiko's names to it and flagging mismatches, not
 * re-implementing price entry.
 */
/**
 * "Эта фасовка из iiko на самом деле вот эта фасовка из матрицы" — реально
 * влияет на сопоставление (см. resolveRowPlan). Ключ (supplier/product/
 * rawPack нормализованные) нужен только для лукапа при сопоставлении;
 * значения храним отдельно в их же написании — иначе список в Справочниках
 * пришлось бы собирать обратно из нижнего регистра, а этого не восстановить.
 *
 * UI, создававший такие правки по клику (Справочники → «Нет в матрице» →
 * «Похоже, просто другая фасовка»), убран — угадывать фасовку оказалось
 * опасно (см. ProductLink выше). Тип/edits.packAliases остаются только
 * ради уже когда-то сохранённых значений, новых отсюда больше не пишется.
 */
export interface PackAlias { targetPack: string; supplier: string; product: string; rawPack: string }

/**
 * Привязка "это iiko-название на самом деле вот этот товар из матрицы" —
 * реально влияет на сопоставление (см. resolveRowPlan), полный разворот
 * прежней модели. Раньше приложение шло от факта закупки (iiko) и ИСКАЛО
 * его в матрице по точному совпадению текста; теперь источник истины —
 * сама матрица (лист «Сырьё F»), а название из iiko — то, что мы САМИ
 * назначаем конкретной строке матрицы (одна компания может привезти два
 * разных товара под одним и тем же iiko-названием — различать их по
 * голому тексту нельзя, нужна явная привязка).
 *
 * Ключ (для лукапа в resolveRowPlan) — "ресторан::поставщик(канон)::iiko-
 * название::фасовка" (норм.). Ровно та же двухуровневая логика, что уже
 * работает в самой матрице (planPairsByPack прежде planPairs): фасовка в
 * ключе может быть пустой строкой ("плоская" привязка, работает для любой
 * фасовки этого названия) — а может быть указана точно, и тогда
 * побеждает над плоской для этой ровно фасовки. Нужно для категорий-
 * ассортиментов ("Ягода в асс" и т.п.), где одно и то же iiko-название на
 * самом деле означает РАЗНЫЕ товары в зависимости от фасовки — без
 * фасовки в ключе привязка для одной фасовки (например "малина")
 * ошибочно применилась бы и к остальным ("голубика", "клубника" — под
 * тем же самым названием "Ягода в асс").
 *
 * Ресторан в ключе — явно, по той же причине, что и у PackAlias: привязка
 * "это брусника" для одной точки не должна молча утечь на закупку с тем
 * же голым названием/фасовкой в другом ресторане (там за тем же текстом
 * может стоять другой реальный товар).
 *
 * Поставщик берётся из самой закупки/строки автоматически — пользователь
 * его никогда не вводит вручную, так что в интерфейсе это никак не
 * усложняет ввод названия. Но в ключе он нужен: на реальных данных ~60%
 * названий товаров в матрице текстово совпадают сразу у НЕСКОЛЬКИХ
 * разных поставщиков ("Сливки 33%" и т.п.) — без поставщика в ключе
 * привязка для одного поставщика тихо "перетекала" бы и на чужие закупки
 * с тем же текстом у совсем другой компании.
 *
 * targetProduct — третий сегмент ключа matching.planPairs/planPairsByPack
 * (норм.), то есть "вот эта строка матрицы". supplier/rawProduct/pack —
 * их же написание (pack — та самая фасовка из ключа, пустая строка для
 * плоской привязки), только для показа/обратного поиска в Справочниках,
 * на сам лукап (там используется сам ключ, не эти поля) не влияют.
 */
/** Подстановка вместо названия товара для отвязанной закупки — такого ключа в матрице не бывает. */
const DETACHED = '\u0001отвязано'
export interface ProductLink { targetProduct: string; supplier: string; rawProduct: string; pack: string; restaurant: string }

/**
 * Одно название из iiko → НЕСКОЛЬКО строк матрицы (10.12.2026, решение заказчика: после удаления колонок D/E/F строка матрицы —
 * «поставщик + наименование (I)», а из iiko, например, «Колбаски в асс ШТ» приходит одним названием на курицу, говядину и конину).
 * Цели хранятся в том же поле targetProduct через перевод строки (схема базы не меняется). В расчёте такая привязка смотрит на
 * «группу» — служебную строку матрицы со всеми вариантами целей (withGroupTargets): в Проверке цен план — среднее, в Анализе
 * потерь — самая низкая, как у нескольких брендов под одним названием.
 */
export const TARGET_SEP = '\n'
export const GROUP_MARK = '⊕ '
/** Цели привязки (названия строк матрицы, как записаны) */
export const linkTargetList = (target: string): string[] => String(target ?? '').split(TARGET_SEP).map((s) => s.trim()).filter(Boolean)
/** Сегмент ключа матрицы, на который смотрит привязка: одна цель — её нормализованное название, несколько — служебная группа */
export function linkTargetName(target: string): string {
  const list = [...new Set(linkTargetList(target).map((s) => norm(s)))].sort()
  if (list.length <= 1) return list[0] ?? ''
  return GROUP_MARK + list.join(' ⊕ ')
}
/** Названия строк (нормализованные) внутри служебной группы; null — это не группа */
export const groupMembersOf = (segment: string): string[] | null =>
  segment.startsWith(GROUP_MARK) ? segment.slice(GROUP_MARK.length).split(' ⊕ ').filter(Boolean) : null

/**
 * Служебные строки матрицы для привязок с несколькими целями: ключ «точка::поставщик::⊕ цель1 ⊕ цель2», варианты — все цены целей
 * (их фасовки и бренды), план — среднее, подпись — перечень. Если ни у одной цели нет цены, но строка есть — «без цены».
 * members: служебный ключ → настоящие ключи матрицы, чтобы «Не закупали» не показывал купленное через группу.
 */
const groupTargetsCache = new WeakMap<MatchingTable, WeakMap<object, { matching: MatchingTable; members: Map<string, string[]> }>>()
export function withGroupTargets(matching: MatchingTable, links: Record<string, ProductLink>): { matching: MatchingTable; members: Map<string, string[]> } {
  // кэш по паре (матрица, привязки) — иначе каждый пересчёт создавал бы новую матрицу и сбрасывал кэши индексов (designatedIndex и т.п.)
  const hit = groupTargetsCache.get(matching)?.get(links)
  if (hit) return hit
  const res = buildGroupTargets(matching, links)
  const m = groupTargetsCache.get(matching) ?? new WeakMap<object, { matching: MatchingTable; members: Map<string, string[]> }>()
  m.set(links, res); groupTargetsCache.set(matching, m)
  return res
}
function buildGroupTargets(matching: MatchingTable, links: Record<string, ProductLink>): { matching: MatchingTable; members: Map<string, string[]> } {
  const members = new Map<string, string[]>()
  const groups = new Map<string, string[]>() // «точка::поставщик::группа» → цели
  for (const [k, l] of Object.entries(links)) {
    if (!l.targetProduct || !l.targetProduct.includes(TARGET_SEP)) continue
    const seg = linkTargetName(l.targetProduct)
    if (!seg.startsWith(GROUP_MARK)) continue
    const [rest, sup] = k.split('::')
    groups.set(`${rest}::${sup}::${seg}`, groupMembersOf(seg) ?? [])
  }
  if (!groups.size) return { matching, members }
  // ключи матрицы по «точка::поставщик::товар»
  const byTriple = new Map<string, string[]>()
  const addKey = (key: string) => { const tr = key.split('::').slice(0, 3).join('::'); const a = byTriple.get(tr); a ? a.push(key) : byTriple.set(tr, [key]) }
  for (const key of Object.keys(matching.planPairs)) addKey(key)
  for (const key of Object.keys(matching.planPairsByPack)) addKey(key)
  for (const key of Object.keys(matching.noPriceExact)) addKey(key)
  const out: MatchingTable = { ...matching, planPairs: { ...matching.planPairs }, productLabels: { ...matching.productLabels }, noPriceExact: { ...matching.noPriceExact }, ambiguous: { ...(matching.ambiguous ?? {}) } }
  for (const [gk, targets] of groups) {
    const [rest, sup] = gk.split('::')
    const keys = targets.flatMap((tg) => byTriple.get(`${rest}::${sup}::${tg}`) ?? [])
    if (!keys.length) continue
    const variants: { price: number; label: string | null }[] = []
    const seen = new Set<string>()
    for (const key of keys) {
      const price = matching.planPairsByPack[key] ?? matching.planPairs[key]
      if (price == null) continue
      const vs = matching.ambiguous?.[key]?.length ? matching.ambiguous[key] : [{ price, label: matching.productLabels[key] ?? key.split('::')[2] }]
      for (const v of vs) { const id = `${v.price}::${v.label ?? ''}`; if (!seen.has(id)) { seen.add(id); variants.push({ price: v.price, label: v.label }) } }
    }
    members.set(gk, keys)
    if (variants.length) {
      out.planPairs[gk] = variants.reduce((a, v) => a + v.price, 0) / variants.length
      if (variants.length > 1) out.ambiguous![gk] = variants
      const labels = [...new Set(variants.map((v) => v.label).filter((x): x is string => !!x))]
      if (labels.length) out.productLabels[gk] = labels.join(' · ')
    } else out.noPriceExact[gk] = true
  }
  return { matching: out, members }
}

/** Ручная привязка «поставщик из iiko = поставщик из матрицы» для одной точки (вместо колонки D таблицы, которую удалят). */
export interface SupplierLink { restaurant: string; rawSupplier: string; canon: string }

export interface Edits {
  productRenames: Record<string, string>   // "товар::поставщик::фасовка" (raw, как в iiko) -> название из матрицы для этой ровно позиции
  supplierRenames: Record<string, string>  // iiko-имя поставщика (raw) -> название из матрицы — только подпись (HoverName/"Справочник"), на сопоставление с матрицей не влияет
  acknowledgedSuppliers: Record<string, true> // iiko-имя, которого нет в справочнике, но это реально НОВЫЙ поставщик (не опечатка/дубликат) — просто отметили, что видели
  productPackOverride: Record<string, boolean> // original product name -> фасовка важна для сопоставления? true = обязательна (строгое совпадение), false = не важна (сравниваем без учёта фасовки). ЗАДЕЛ НА БУДУЩЕЕ: поле хранится/синхронизируется (localStorage, SQLite, undo), но resolveRowPlan его пока НИГДЕ не читает и нет ни одного места в UI, которое бы его выставляло — реально ни на что не влияет. Не удалено на случай, если у кого-то уже есть сохранённые значения; дописать использование в resolveRowPlan или снести целиком — отдельная задача.
  packAliases: Record<string, PackAlias>   // "поставщик(канон)::товар::фасовка как в iiko" (норм.) -> правка
  productLinks: Record<string, ProductLink> // "поставщик(канон)::iiko-название" (норм.) -> привязка к строке матрицы, см. ProductLink
  supplierLinks: Record<string, SupplierLink> // "ресторан(норм.)::iiko-название поставщика(норм.)" -> ручная привязка к поставщику матрицы, см. SupplierLink
  planOverrides: Record<string, number>    // legacy — ручные план-цены больше не выставляются из приложения (цена только из матрицы), поле остаётся только чтобы не потерять то, что уже сохранено у существующих организаций
  venueOverrides: Record<string, VenuePatch> // restaurant name -> corrected город/бренд/юрлицо/категория
  newVenues: Record<string, true>          // точки, добавленные вручную (ещё нет закупок в iiko)
  rowComments: Record<string, string>      // buildRowKey(...) -> свой комментарий пользователя к этой ровно закупке (Проверка цен)
  rowColors: Record<string, RowColor>      // buildRowKey(...) -> цветовая метка строки, если поставили вручную
  hiddenLosses?: Record<string, true>     // buildRowKey(...) -> строку «Заказ не по матрице» скрыли в Анализе потерь (17.12.2026): не входит в список и итоги потерь
  rowPacks?: Record<string, string>       // «точка::поставщик::название» строки матрицы → фасовка (20.12.2026: просто поле для людей, на расчёт не влияет)
  markChanges?: Record<string, string>   // 20.12.2026: rowKey → прежний rowKey: отметку перенесли после правки накладной в iiko (другие кол-во/сумма) — «перепроверьте»
  ambiguousChoices: Record<string, AmbiguousVariant>  // buildRowKey(...) -> какой из нескольких вариантов (см. AmbiguousVariant) реально был куплен — выбор на КОНКРЕТНУЮ закупку конкретного периода, не на поставщик+товар вообще (другая закупка/другой месяц разруливается заново)
}
export const EMPTY_EDITS: Edits = {
  productRenames: {}, supplierRenames: {}, acknowledgedSuppliers: {}, productPackOverride: {}, packAliases: {}, productLinks: {}, supplierLinks: {}, planOverrides: {}, venueOverrides: {}, newVenues: {},
  rowComments: {}, rowColors: {}, ambiguousChoices: {}, hiddenLosses: {},
}

export interface FasovkaOption { pack: string; price: number; label: string | null }

/**
 * Один из нескольких реально встретившихся в самой Google-таблице вариантов
 * цены/названия для ОДНОГО и того же ключа (поставщик+товар[+фасовка]) —
 * см. matching.ambiguous и sheets.js. Строка таблицы записана дважды под
 * разными товарами (например "Сыр пармезан" — то Подано, то Моравия), и
 * синк сам не знает, какой из них реально купили в этом периоде: iiko не
 * различает бренд/вариант. Разруливается не тут и не навсегда — см.
 * Edits.ambiguousChoices и AmbiguousPicker (PriceCheck.tsx): пользователь
 * выбирает прямо на строке закупки, выбор привязан к rowKey (конкретная
 * закупка конкретного месяца), на другой месяц/закупку не переносится.
 */
export interface AmbiguousVariant { price: number; label: string | null }

interface Resolved {
  plan: number | null
  status: Status
  designatedSuppliers: string[]
  productLabel: string | null
  unpricedMatch: boolean
  matchedKey: string | null  // the planPairs/planPairsByPack key this purchase consumed, if any — lets computeRows tell purchased matrix slots apart from ones nobody bought yet
  candidateNote: string | null  // у этого же поставщика в матрице есть цена по ДРУГОЙ фасовке — не считаем совпадением автоматически, но не молчим об этом
  availableFasovki: FasovkaOption[]  // все прайсованные варианты фасовки у ЭТОГО поставщика для этого товара, ни один не совпал с фактом — предлагаем выбрать вручную
  packFixKey: string | null  // ключ для edits.packAliases, если выбрать один из availableFasovki
  isAssortment: boolean  // фасовка может иметь значение (см. buildKnownFlatIndex) — считаем ровно тут же, где строится pairKey, чтобы не разъезжаться с computeRows
  isPackSensitive: boolean  // см. комментарий у Row.isPackSensitive — только реальные ассортименты (isPackSensitiveProduct), не любая пара без плоской цены
  resolvedProduct: string  // товар (норм.), который resolveRowPlan реально использовал для сопоставления — после productLink, НЕ b.product0 напрямую. Нужен снаружи (buildRows), чтобы подсказка цены у "заказ не по матрице" искала план по ТОЙ ЖЕ строке матрицы, что дала designatedSuppliers, а не заново по сырому iiko-названию
  resolvedPack: string  // фасовка (норм.), аналогично — после packAlias/curatedTarget
  ambiguousOptions: AmbiguousVariant[] | null  // см. AmbiguousVariant — непустой только когда matchedKey реально неоднозначен в самой таблице (>1 варианта цены/названия)
  variants?: { price: number; label: string | null }[] | null  // см. Row.variants
}

const NO_PLAN_PRICE_NOTE = 'В матрице нет плановой цены для этой позиции.'

/**
 * Поправки на конкретных поставщик+товар, где цена в самой матрице
 * ДОКАЗАНО (вручную, по описанию товара и весу) записана за кг, а не за
 * «шт», хотя колонка "Фасовка" говорит "шт" — сравнивать её напрямую с
 * фактической ценой за штуку нельзя, получается в разы завышенная или
 * заниженная "переплата". Значение — настоящая цена за штуку, вручную
 * пересчитанная по весу/фасовке из описания товара в матрице; применяется
 * и к денежному расчёту на Обзоре (designatedPlanPrice), и к подсказке
 * "по матрице должны были купить у..." — иначе они показывали бы разные,
 * противоречащие друг другу числа.
 *
 * Проверено 2026-10, матрица "Сырьё F":
 * — "Колбаски в асс ШТ" / Арбуз Фуд Сервис Групп (Рене, Акку): в описании
 *   "пачка 600гр 4233/пачка 8шт в пачке" → 4233/0.6=7055 ровно та цена,
 *   что стоит в ячейке (цена за кг); настоящая цена за сосиску — 4233/8.
 * — "Индейка голень(ШТ)" / Azik Trade и Коженков (Рене, Tangirs): вес в
 *   описании "500-550гр", подтверждено человеком, что 2200/1900 — тоже
 *   цена за кг, а не за ногу; настоящая цена за штуку — ×0.525 (середина
 *   диапазона веса).
 *
 * Ключ — поставщик+товар (без ресторана/фасовки) — пока это не поправят
 * в самой Google-таблице.
 */
const CURATED_UNIT_PRICE_FIXES: Record<string, number> = {
  'арбуз фуд сервис групп разделка на филе есть::колбаски в асс шт': 4233 / 8,
  'ип азык жасулан ип azik trade::индейка голень шт': 2200 * 0.525,
  'ип добришкин нс бакалея ип коженкова::индейка голень': 1900 * 0.525,
}
/** Во сколько раз цена матрицы и цена закупки могут расходиться, пока считаем их сопоставимыми (иначе — вероятно, разные единицы). */
const INCOMPARABLE_RATIO = 4
export const unitsLookIncomparable = (plan: number, unit: number): boolean => unit > 0 && (plan / unit > INCOMPARABLE_RATIO || plan / unit < 1 / INCOMPARABLE_RATIO)

/** price, с поправкой из CURATED_UNIT_PRICE_FIXES, если она есть для этой пары. */
function fixedPrice(price: number | null | undefined, supplierNorm: string, productNorm: string | string[]): number | null {
  for (const name of Array.isArray(productNorm) ? productNorm : [productNorm]) {
    const fix = CURATED_UNIT_PRICE_FIXES[`${supplierNorm}::${name}`]
    if (fix != null) return fix
  }
  return price ?? null
}

/**
 * Resolves plan + status for one purchased line, entirely client-side:
 *   1. supplier resolution: a manual "тот же поставщик, что и..." merge
 *      wins over the bundled справочник alias, which wins over the raw name
 *   2. exact match on (this restaurant, this supplier, this product, this pack)
 *   3. same but without pack, for items the matrix doesn't split by packaging
 *   4. if the product is in the matrix for this restaurant under a DIFFERENT
 *      supplier — заказано не у того поставщика (расхождение, не цена)
 *   5. otherwise — товара нет в матрице для этого ресторана вообще
 */
interface DesignatedIndex {
  byPack: Map<string, Set<string>>     // "restaurant::product::pack" -> suppliers priced for exactly this variant
  byProduct: Map<string, Set<string>>  // "restaurant::product" -> suppliers priced for this product, any pack — used when the FACT itself has no pack to be precise about
  byProductFlatOnly: Map<string, Set<string>>  // "restaurant::product" -> suppliers designated WITHOUT a specific pack (matrix never split them by fasovka) — genuinely pack-agnostic, unlike byProduct which also includes pack-specific suppliers
  bySupplierProduct: Map<string, Set<string>>  // "restaurant::supplier::product" -> pack variants THIS supplier has priced
  bySupplierProductNoPrice: Map<string, Set<string>>  // same as bySupplierProduct, but for noPriceExact (designated, no price) variants — see loose pack match in resolveRowPlan
}

// Комментарий обещал "строится один раз на таблицу", а по факту computeRows
// вызывает buildDesignatedIndex/buildKnownFlatIndex заново на КАЖДУЮ правку
// (rows пересчитывается на любое изменение edits) — а строится индекс по
// ВСЕЙ матрице (все ~15 точек сети, тысячи ключей), хотя реально
// используется только для точек в RESTAURANT_SCOPE. Замерено: ~25-35мс на
// каждую правку только на это построение — и оно совпадает раз за разом,
// пока matching (объект) не поменялся (это бывает только при смене
// периода/тестового режима). Кэшируем по ссылке на сам объект matching —
// он неизменяемый (матрица с сервера не мутируется, для
// того же периода), так что кэш безопасен и не устаревает молча.
const designatedIndexCache = new WeakMap<MatchingTable, DesignatedIndex>()
// Ручной режим: «кому назначен товар» считается ТОЛЬКО по привязкам из Справочников и по ЕГО ЖЕ названию из iiko
// (rawProduct привязки), а не по тексту названия строки в матрице: так назначение не зависит от того, как строка
// названа в таблице (колонка E или I — ключи v2). Привязка учитывается, только если строка матрицы, на которую она
// указывает, реально есть (с ценой или точной связью без цены).
const designatedLinkedCache = new WeakMap<MatchingTable, WeakMap<object, DesignatedIndex>>()

function buildDesignatedIndex(matching: MatchingTable, links?: Record<string, ProductLink>): DesignatedIndex {
  const cached = links ? designatedLinkedCache.get(matching)?.get(links) : designatedIndexCache.get(matching)
  if (cached) return cached
  const byPack = new Map<string, Set<string>>()
  const byProduct = new Map<string, Set<string>>()
  const byProductFlatOnly = new Map<string, Set<string>>()
  const bySupplierProduct = new Map<string, Set<string>>()
  const bySupplierProductNoPrice = new Map<string, Set<string>>()
  const add = (map: Map<string, Set<string>>, k: string, v: string) => {
    const set = map.get(k) ?? new Set<string>()
    set.add(v)
    map.set(k, set)
  }
  // автоматический режим (и демо): по названиям строк матрицы
  const byName = !links
  for (const key of Object.keys(matching.planPairs)) {
    const [restaurant, supplier, product] = key.split('::')
    if (!byName) continue
    add(byProduct, `${restaurant}::${product}`, supplier)
    add(byProductFlatOnly, `${restaurant}::${product}`, supplier)
  }
  for (const key of Object.keys(matching.planPairsByPack)) {
    const [restaurant, supplier, product, pack] = key.split('::')
    if (byName) {
      add(byProduct, `${restaurant}::${product}`, supplier)
      add(byPack, `${restaurant}::${product}::${pack}`, supplier)
    }
    add(bySupplierProduct, `${restaurant}::${supplier}::${product}`, pack)
  }
  // Поставщик с точной iiko-привязкой, но без цены (см. noPriceExact в
  // resolveRowPlan) — всё равно признанный, назначенный поставщик для этого
  // товара, так что должен попадать в список "должны" наравне с
  // прайсованными. НЕ добавляем его в bySupplierProduct — та карта только
  // про прайсованные варианты фасовки, иначе можно случайно испортить
  // bare-pack-фолбэк выше (посчитать вариантов больше, чем реально прайсовано).
  for (const key of Object.keys(matching.noPriceExact)) {
    const parts = key.split('::')
    const [restaurant, supplier, product, pack] = parts
    if (byName) add(byProduct, `${restaurant}::${product}`, supplier)
    if (parts.length === 4) {
      if (byName) add(byPack, `${restaurant}::${product}::${pack}`, supplier)
      add(bySupplierProductNoPrice, `${restaurant}::${supplier}::${product}`, pack)
    } else if (byName) add(byProductFlatOnly, `${restaurant}::${product}`, supplier)
  }
  if (links) {
    for (const [key, l] of Object.entries(links)) {
      if (!l.targetProduct) continue // отвязка — никого не назначает
      const [restaurant, supplier, iikoRaw, linkPack] = key.split('::')
      if (!restaurant || !supplier || !iikoRaw) continue
      const iiko = norm(iikoRaw)
      const pairKey = `${restaurant}::${supplier}::${linkTargetName(l.targetProduct)}`
      const packs = [...(bySupplierProduct.get(pairKey) ?? []), ...(bySupplierProductNoPrice.get(pairKey) ?? [])]
      const flat = matching.planPairs[pairKey] != null || matching.noPriceExact[pairKey] != null
      if (!flat && !packs.length) continue // строки, на которую указывает привязка, в матрице нет
      add(byProduct, `${restaurant}::${iiko}`, supplier)
      // привязка с фасовкой из iiko (ягоды/пюре «в асс»: «Ягода с/м в асс» + «клюква») назначает поставщика только на эту фасовку
      if (flat && !linkPack) add(byProductFlatOnly, `${restaurant}::${iiko}`, supplier)
      if (linkPack) add(byPack, `${restaurant}::${iiko}::${linkPack}`, supplier)
      for (const pk of packs) add(byPack, `${restaurant}::${iiko}::${pk}`, supplier)
    }
  }
  const result = { byPack, byProduct, byProductFlatOnly, bySupplierProduct, bySupplierProductNoPrice }
  if (links) {
    const m = designatedLinkedCache.get(matching) ?? new WeakMap<object, DesignatedIndex>()
    m.set(links, result); designatedLinkedCache.set(matching, m)
  } else designatedIndexCache.set(matching, result)
  return result
}

const knownFlatIndexCache = new WeakMap<MatchingTable, Set<string>>()

/**
 * Пары товар+поставщик, для которых матрица ЯВНО подтверждает: под этим
 * iiko-названием всегда один и тот же товар, независимо от фасовки — можно
 * смело схлопывать все фасовки в одну строку, показывать её незачем.
 *
 * Специально строим "точно НЕ ассортимент" (а не наоборот, "точно
 * ассортимент"), потому что у пары есть три исхода, не два: несколько
 * разных названий по фасовкам (это ассортимент, показываем фасовку) — тут
 * решение однозначно; ровно одно название на все фасовки (точно не
 * ассортимент) — тоже однозначно; а вот пары вовсе нет в матрице ни под
 * одной фасовкой (новый товар, ещё не сопоставлен, или тестовый режим без
 * матрицы вовсе) — про это МЫ НИЧЕГО НЕ ЗНАЕМ, и раньше это молча считалось
 * "не ассортимент" и схлопывало фасовку — из-за этого разные пачки одного
 * iiko-названия ("Roti Azik 10шт" и "…5шт") сливались в одну строку, и
 * ручная цена/название, заданные для неё, тихо применялись сразу к обеим
 * разным реальным упаковкам. Теперь по умолчанию (неизвестность) считаем,
 * что фасовка МОЖЕТ иметь значение, и показываем её отдельной строкой —
 * лишняя строка безопаснее, чем два разных товара под одной ценой.
 */
function buildKnownFlatIndex(matching: MatchingTable): Set<string> {
  const cached = knownFlatIndexCache.get(matching)
  if (cached) return cached
  const labelsByPair = new Map<string, Set<string>>()
  for (const [key, label] of Object.entries(matching.productLabels)) {
    const pairKey = key.split('::').slice(0, 3).join('::')
    const set = labelsByPair.get(pairKey) ?? new Set<string>()
    set.add(label)
    labelsByPair.set(pairKey, set)
  }
  const result = new Set<string>()
  for (const [pairKey, labels] of labelsByPair) if (labels.size === 1) result.add(pairKey)
  knownFlatIndexCache.set(matching, result)
  return result
}

/**
 * Все прайсованные варианты ОДНОЙ пары ресторан+поставщик+товар: плоская
 * цена, цены по каждой фасовке и неоднозначные дубли одного ключа (см.
 * MatchingTable.ambiguous). Живой случай (Рене, ИП Азык): "Сливки 33%" в
 * матрице — три разных бренда (Президент, Master Martini, Чудское озеро)
 * под одним iiko-названием; iiko их не различает, поэтому для всех товаров,
 * кроме isPackSensitiveProduct (пюре, ягода в асс), берём ВСЕ варианты разом
 * — план = среднее, подпись = перечень брендов, выбирать ничего не нужно
 * (человек сам разберётся, что именно приехало).
 */
const pairVariantsCache = new WeakMap<MatchingTable, Map<string, { keys: string[]; variants: { price: number; label: string | null }[] }>>()
export function pairVariantsOf(matching: MatchingTable, designatedIndex: DesignatedIndex, pairKey: string): { keys: string[]; variants: { price: number; label: string | null }[] } {
  let cache = pairVariantsCache.get(matching)
  if (!cache) { cache = new Map(); pairVariantsCache.set(matching, cache) }
  const hit = cache.get(pairKey)
  if (hit) return hit
  const keys: string[] = []
  const variants: { price: number; label: string | null }[] = []
  const seen = new Set<string>()
  const push = (price: number, label: string | null) => {
    const id = `${price}::${label ?? ''}`
    if (seen.has(id)) return // тот же вариант под плоским и пакетным ключом — один раз
    seen.add(id)
    variants.push({ price, label })
  }
  const add = (key: string, price: number | undefined) => {
    if (price == null) return
    keys.push(key)
    const amb = matching.ambiguous?.[key]
    if (amb && amb.length > 0) for (const v of amb) push(v.price, v.label)
    else push(price, matching.productLabels[key] ?? null)
  }
  add(pairKey, matching.planPairs[pairKey])
  const packs = [...(designatedIndex.bySupplierProduct.get(pairKey) ?? [])].sort((a, c) => a.localeCompare(c))
  for (const p of packs) add(`${pairKey}::${p}`, matching.planPairsByPack[`${pairKey}::${p}`])
  const result = { keys, variants }
  cache.set(pairKey, result)
  return result
}

/** Самая низкая цена (план «Заказа не по матрице», 9.12.2026). unit — цена закупки: цены, отличающиеся от неё больше чем в
 *  INCOMPARABLE_RATIO раз (цена за другую единицу), и цены 0 и меньше в минимум не идут, если есть другие. */
export function minPriceOf(prices: number[], unit?: number | null): number {
  // цена 0 или меньше в матрице — ошибка ввода, а не «самая низкая»: в минимум не берём (если есть другие)
  const pos = prices.filter((p) => p > 0)
  const base = pos.length ? pos : prices
  const ok = unit != null && unit > 0 ? base.filter((p) => !unitsLookIncomparable(p, unit)) : base
  return Math.min(...(ok.length ? ok : base))
}
// Варианты одной пары в «Проверке цен» — СРЕДНЯЯ (решение заказчика 9.12.2026: там показывать среднюю; самая низкая — только для
// «Заказа не по матрице» в Анализе потерь, см. designatedPlanPrice в computeRows)
export function mergeVariants(variants: { price: number; label: string | null }[]): { plan: number; label: string | null } {
  const plan = variants.reduce((a, v) => a + v.price, 0) / variants.length
  const labels = [...new Set(variants.map((v) => v.label).filter((l): l is string => !!l))]
  return { plan, label: labels.length ? labels.join(' · ') : null }
}

/**
 * Заранее просмотренные вручную случаи "это тот же товар, просто в закупке
 * фасовка записана иначе, чем в матрице" — например "Фасоль эдамаме с/м."
 * пач. 250гр у ФудМаркет и их же цена по кг: один и тот же товар, кто-то в
 * iiko просто не указал точный вес пачки. Работает ТОЧНО как ручная кнопка
 * "Это «X»: цена" (packFixKey/setPackAlias, см. resolveRowPlan) — тот же
 * механизм, просто применённый заранее, а не по клику в Справочниках.
 *
 * Каждая строка здесь проверена вручную по конкретному товару и поставщику
 * (не по общему правилу!) — ровно поэтому это безопасно, в отличие от
 * убранного автоподбора "единственная прайсованная фасовка = она". Значение
 * — список кандидатов текста фасовки (не один!): у части товаров сама
 * фасовка в матрице гуляет от месяца к месяцу (Тунец конс./Azik Trade:
 * "бан. 180гр" в мае, "бан 170 гр" в июне у того же поставщика и товара) —
 * resolveRowPlan сам берёт тот вариант, что реально прайсован в матрице
 * ИМЕННО этого периода. На самом отображении строки это никак не
 * сказывается — «Проверка цен» всегда показывает СЫРУЮ фасовку из закупки
 * (Row.pack = b.pack, не подставленную), так что видно, что там реально
 * было записано в iiko, даже когда цена подтянута по другому тексту.
 *
 * Сюда НЕ включены (тот же поставщик — не повод объединять):
 *  - Каперсы конс./ДЭР и Горчица зернистая/Коженков — в самой Сырье F
 *    задвоенный ключ (два разных товара с одинаковым текстом), выбрать
 *    между ними нечем, см. переписку с составителем таблицы;
 *  - всё "в асс."/"в ассорт." и Пюре в асс/Ягода импортная/Ягода
 *    сублимированная — реально разные вкусы под одним названием, фасовка
 *    тут единственный различитель (ровно то, что один раз уже молча
 *    перепутало голубику с малиной у Azik Trade) — тут поставщик тот же,
 *    но товар за фасовкой — нет.
 */
const CURATED_PACK_FIXES: Record<string, string[]> = {
  'тоо fresh frozen фреш фроузен::сливки 33%::л': ['"чудское озеро" 1л'],
  'арбуз фуд сервис групп разделка на филе есть::сыр креметта::2.2 кг': ['cremette prof 1*10'],
  'арбуз фуд сервис групп разделка на филе есть::сыр креметта::кг': ['cremette prof 1*10'],
  'тоо метро кэш&керри::фарш говяжий::1*2': ['кг'],
  'тоо дан кинг::оливки б/к.::бан. 1.7 л (1.550 кг)': ['бан 1.7 л(1.6 кг)'],
  'ип добришкин нс бакалея ип коженкова::жир фритюрный 10л::л': ['"sunny gold" 10л'],
  'ип добришкин нс бакалея ип коженкова::масло растительное::л': ['"шедевр" 5л'],
  'морской мир фуд маркет::креветки 16/20::1.*1.8': ['кг'],
  'тоо green house limited гринхаус::огурцы корнишоны маринованные::1*460 гр (270)': ['бан 460 гр'],
  'ип добришкин нс бакалея ип коженкова::огурцы корнишоны маринованные::1*460 гр (270)': ['бан 460 гр'],
  'элитпродукт тоо элит продукт алматы::молоко сухое::бан. 200 гр': ['кг'],
  'тоо дэр::печенье савоярди::пач. 400 гр': ['пач. 450гр'],
  'ип добришкин нс бакалея ип коженкова::соус кетчуп::бан 800 гр': ['бан 800'],
  'ип азык жасулан ип azik trade::кефир::1шт=0.95': ['л'],
  'ип добришкин нс бакалея ип коженкова::мука пшеничная в/с.::дани нан1кг': ['кг'],
  'ип добришкин нс бакалея ип коженкова::орех миндаль (слайсы)::кг': ['1*слайс'],
  'ип добришкин нс бакалея ип коженкова::чай гранулированный::кг': ['пач. 500гр'],
  'ип добришкин нс бакалея ип коженкова::пектин nh 0.2::кг': ['пач 10 гр'],
  'ип добришкин нс бакалея ип коженкова::сахар тростниковый::1*0.500': ['кг'],
  'ип добришкин нс бакалея ип коженкова::крупа овсяная::пач. 400гр': ['кг'],
  'морской мир фуд маркет::фасоль эдамаме с/м.::пач. 250гр': ['кг'],
  'ип азык жасулан ип azik trade::сметана::президент20% 0.4': ['кг'],
  'ип азык жасулан ип azik trade::сметана::президент25% 0.4': ['кг'],
  'ип азык жасулан ип azik trade::сметана::президент15% 0.4': ['кг'],
  'ип добришкин нс бакалея ип коженкова::крупа манная::пач. 700гр': ['кг', 'пач. 800гр'],
  'ип добришкин нс бакалея ип коженкова::крупа манная::пач. 800гр': ['кг'],
  'морской мир фуд маркет::соус ореховый::"махеев" 770гр': ['1.5'],
  'ип добришкин нс бакалея ип коженкова::крупа пшенная::пач.800гр': ['пач. 700гр', 'кг'],
  'ип добришкин нс бакалея ип коженкова::мед::1*0.9': ['кг'],
  'ип азык жасулан ип azik trade::лагман::кг': ['пач. 900гр'],
  'ип добришкин нс бакалея ип коженкова::мука ржаная::кг': ['упак 0.5кг'],
  'ип добришкин нс бакалея ип коженкова::паста шоколадная нутелла::1*0.63': ['кг'],
  'ип добришкин нс бакалея ип коженкова::крахмал кукурузный::кг': ['пач 150 гр'],
  'ип азык жасулан ип azik trade::балкаймак::кг': ['пач 200гр'],
  'ип добришкин нс бакалея ип коженкова::агар-агар::пач 100 гр': ['кг'],
  'морской мир фуд маркет::соус мирин::бан 1.8л': ['бан 2.2 кг'],
  'ип добришкин нс бакалея ип коженкова::крупа чечевица::пач. 800 гр': ['кг'],
  'ип добришкин нс бакалея ип коженкова::крупа кукурузная::пач. 700гр': ['кг'],
  // Тот же поставщик, единственная прайсованная фасовка — но сама фасовка в
  // матрице гуляет по месяцам ("180гр" в мае, "170гр" в июне), поэтому два
  // кандидата: resolveRowPlan берёт тот, что реально прайсован в текущем
  // периоде.
  'ип азык жасулан ип azik trade::тунец конс.::бан 185 гр': ['бан. 180гр', 'бан 170 гр'],
  'ип азык жасулан ип azik trade::тунец конс.::бан. 180гр.(130гр)': ['бан. 180гр'],
  // Тот же поставщик и товар, единственная прайсованная фасовка — раньше
  // держали как "нет в матрице" из осторожности, теперь тоже объединено.
  'ип добришкин нс бакалея ип коженкова::соус соевый::бут. 500мл': ['амой'],
  'евровкус тоо "kaz - eurovkus" тоо royal kitchen::соус майонез::бан 500 гр': ['5 л (4.7 кг)'],
  'euro food kz евро фуд::лепешка роти::пач 5 шт': ['шт'],
  'ип добришкин нс бакалея ип коженкова::краситель пищевой гелевый::кг': ['1шт. 100гр'],

  // --- Расширение на остальные 12 точек (не только Рене) ---
  // Тот же принцип: каждая пара проверена вручную (тот же поставщик +
  // товар + одна прайсованная фасовка, без вариантов вкуса/цвета в
  // названии). Явно НЕ включены сюда (оставлены "нет в матрице" на ручную
  // проверку):
  //  - Каперсы конс., Горчица (зернистая/паста), Ягода (любая), Пюре в
  //    асс — те же категории риска, что и раньше (задвоенный ключ в
  //    матрице или реальная разница вкусов под одним названием);
  //  - группы, где у ОДНОГО поставщика+товара разные фасовки вели на
  //    РАЗНЫЕ цены (внутреннее противоречие — значит, это разные товары,
  //    не просто разная запись одной фасовки): Сметана/Коженков, Огурцы
  //    корнишоны/Коженков (частично), Молоко сгущёное/Коженков, Анчоусы
  //    в масле/Azik Trade, Шоколад молочный/Элита Трейд (белый оказался
  //    по другой цене — то есть реально другой товар);
  //  - "Специи дорогие.../картофель" (Бест импорт) — явно случайная
  //    подсказка не по теме, "картофель" и "специи" не один товар.
  'ип меркулова -здоровая еда тоо noblesse food::сыр чизбургер/чеддер ломтевой шт::1*1.328': ['1*.886'],
  'ип добришкин нс бакалея ип коженкова::сыр фетакса::1*0.46': ['пач. 400гр'],
  'ип добришкин нс бакалея ип коженкова::сыр фетакса::1*0.500': ['пач. 400гр'],
  'ип добришкин нс бакалея ип коженкова::сыр фетакса::кг': ['пач. 400гр'],
  'морской мир фуд маркет::паста том-ям::aroy-d 1кг': ['кг'],
  'морской мир фуд маркет::паста том-ям::бан. 400гр': ['кг'],
  'ип добришкин нс бакалея ип коженкова::бородинский хлеб::булка': ['кг'],
  'ип добришкин нс бакалея ип коженкова::бородинский хлеб::шт*0.4': ['кг'],
  'ип добришкин нс бакалея ип коженкова::бородинский хлеб::шт*0.5': ['кг'],
  'berry company тоо берри::тортилья шт::1*18': ['шт'],
  'berry company тоо берри::тортилья шт::1*20': ['шт'],
  'морской мир фуд маркет::соус мицукан::л': ['1*18'],
  'ип добришкин нс бакалея ип коженкова::масло кунжутное::бут. 480мл': ['бут. 470мл'],
  'berry company тоо берри::перец халапеньо конс.::1*1.5': ['san marcos 2.75кг'],
  'berry company тоо берри::перец халапеньо конс.::кг': ['san marcos 2.75кг'],
  'ип добришкин нс бакалея ип коженкова::персик конс 0,47::1*,460': ['1*0.470'],
  'ип добришкин нс бакалея ип коженкова::лагман::кг': ['пач. 900гр'],
  'ип добришкин нс бакалея ип коженкова::орех миндаль (слайсы)::1*миндаль': ['1*слайс'],
  'ип добришкин нс бакалея ип коженкова::соуса кобра жгучая/ аджика::кг': ['банка 0.5'],
  'ип добришкин нс бакалея ип коженкова::дрожжи сухие::пач. 60гр': ['пач. 450гр'],
  'ип добришкин нс бакалея ип коженкова::дрожжи сухие::пач. 500 гр': ['пач. 450гр'],
  'тоо метро кэш&керри::мука пшеничная в/с.::1*25': ['кг'],
  'тоо бест импорт::паста том-ям::кг': ['бан. 400гр'],
  'кампофрут frozen fruit too / ип " prime food global"::рис шинаки для суши::1*25': ['кг'],
  'ип добришкин нс бакалея ип коженкова::дрожжи живые::пач. 500гр': ['кг'],
  'ип добришкин нс бакалея ип коженкова::кофе растворимый::кг': ['пач. 500гр'],
  'тоо бест импорт::паста карри::1*0.4': ['шт'],
  'ип добришкин нс бакалея ип коженкова::ванилин::ж/б. 454гр': ['кг'],
  'ип добришкин нс бакалея ип коженкова::финики::кг': ['1*0.5'],
  'морской мир фуд маркет::сливки 10-20%::л': ['"creamart" 20% 1л'],
  'ип добришкин нс бакалея ип коженкова::жир фритюрный 10л::печагин 10л': ['"sunny gold" 10л'],
  'тоо дэр::томаты вяленые::бан.3.100(1.5)': ['бан. 1062кг'],
  'тоо дэр::томаты вяленые::бан. 1062кг. (550гр.)': ['бан. 1062кг'],
  'ситифуд ип city food тоо city food trade::сыр дорблю::пач. 100гр': ['кг'],
  'ип добришкин нс бакалея ип коженкова::соус майонез::pechagin*10': ['"3 желания" 5кг'],
  'ип добришкин нс бакалея ип коженкова::соус майонез::кг': ['"3 желания" 5кг'],
  'ип добришкин нс бакалея ип коженкова::соус майонез::1*9.6': ['"3 желания" 5кг'],
  'тоо fresh frozen фреш фроузен::соус кетчуп::"heinz" 2кг': ['кг'],
  'тоо fresh frozen фреш фроузен::соус кетчуп::2 кг got2eat': ['кг'],
  'ип добришкин нс бакалея ип коженкова::сосиски::1*0.45': ['кг'],
  'ип добришкин нс бакалея ип коженкова::огурцы маринованные::кг': ['2л'],
  'ип добришкин нс бакалея ип коженкова::тунец конс.::бан 185 гр': ['бан. 180гр'],
  'ип добришкин нс бакалея ип коженкова::тунец конс.::1*0.098': ['бан. 180гр'],
  'ип добришкин нс бакалея ип коженкова::тунец конс.::бан. 180гр.(130гр)': ['бан. 180гр'],
  'ип азык жасулан ип azik trade::соус сырный::л': ['кг'],
  'ип добришкин нс бакалея ип коженкова::ксантан::кг': ['пач. 50гр'],
  'ип азык жасулан ип azik trade::молоко сгущеное::бан. 850гр': ['бан. 380гр'],
  'ип азык жасулан ип azik trade::молоко сгущеное::кг': ['бан. 380гр'],
  'ип добришкин нс бакалея ип коженкова::кунжут::кг': ['белый 1*'],
  'ип добришкин нс бакалея ип коженкова::уксус столовый (9-70%)::70% 160мл': ['9% 500мл'],
  'ип добришкин нс бакалея ип коженкова::соус устричный::бан 1.2 кг': ['бан. 2.27кг'],
  'ип добришкин нс бакалея ип коженкова::крупа пшенная::пач. 700гр': ['кг'],
  'ип азык жасулан ип azik trade::жир фритюрный 10л::печагин 10л': ['"sunny gold" 10л'],
  'ип азык жасулан ип azik trade::жир фритюрный 10л::л': ['"sunny gold" 10л'],
  'ип азык жасулан ип azik trade::сыр чеддер::кг': ['1*1.1'],
  'ип азык жасулан ип azik trade::орех миндаль (слайсы)::кг': ['1*слайс'],
  'морской мир фуд маркет::соус шрирача::кг': ['1*0.815'],
  'ип добришкин нс бакалея ип коженкова::соус сырный::л': ['кг'],
  'ип азык жасулан ип azik trade::соус соевый::бут. 500мл': ['амой'],
  'ип азык жасулан ип azik trade::соус соевый::л': ['амой'],
  'ип азык жасулан ип azik trade::масло растительное::л': ['"шедевр" 5л'],
  'ип азык жасулан ип azik trade::масло растительное::"сергиевское" 5л': ['"шедевр" 5л'],
  'ип азык жасулан ип azik trade::масло растительное::"маслозавод №1" 5л': ['"шедевр" 5л'],
  'ип азык жасулан ип azik trade::крупа овсяная::пач. 400гр': ['кг'],
  'ип азык жасулан ип azik trade::крупа овсяная::пач. 450гр': ['кг'],
  'ип азык жасулан ип azik trade::паста томатная::кг': ['цин-каз 1.05кг'],
  'ип азык жасулан ип azik trade::кунжут::кг': ['белый 1*'],
  'ип азык жасулан ип azik trade::уксус столовый (9-70%)::9% 500мл': ['70% 160мл'],
  'ип добришкин нс бакалея ип коженкова::масло сливочное деш.::кг': ['пач.480гр'],
  'ип азык жасулан ип azik trade::сыр брынза::кг': ['президент 45% 500гр'],
  'ип азык жасулан ип azik trade::сыр брынза::бан. 460гр': ['президент 45% 500гр'],
  'ип добришкин нс бакалея ип коженкова::сыр брынза::бан. 460гр': ['президент 45% 500гр'],
  'berry company тоо берри::сливки 33%::л': ['1 л=990 мл'],
  'berry company тоо берри::сыр моцарелла/гауда для пиццы::кг': ['"бонфесто" 40% 1кг'],
  'berry company тоо берри::жир фритюрный 10л::л': ['кг'],
  'berry company тоо берри::жир фритюрный 10л::"sunny gold" 10л': ['кг'],
  'ип добришкин нс бакалея ип коженкова::кукуруза конс.::1*190гр': ['1*280гр'],
  'ип добришкин нс бакалея ип коженкова::кукуруза конс.::бан 240 гр': ['1*280гр'],
  'ип добришкин нс бакалея ип коженкова::кукуруза конс.::"3 желания" 340гр': ['1*280гр'],
  'ип добришкин нс бакалея ип коженкова::масло оливковое::л': ['бут. 5л'],
  'ип азык жасулан ип azik trade::абрикосы конс.::кг': ['бан. 460гр'],
  'тоо дэр::соус крем бальзамик::andrea milano 500мл': ['л'],
  'ип добришкин нс бакалея ип коженкова::какао порошок (рахат)::кг': ['пач. 500гр'],
  'berry company тоо берри::томаты вяленые::кг': ['"cantado" 1.7кг. (750гр.)'],
  'berry company тоо берри::томаты вяленые::"cantado" 1.7кг. (810гр.)': ['"cantado" 1.7кг. (750гр.)'],
  'морской мир фуд маркет::соус свит чили::кг': ['1*5.4'],
  'морской мир фуд маркет::соус свит чили::1*2.4': ['1*5.4'],
  'алмает ип mproduct / ип ташимбетов::баранина голова::шт': ['кг'],
  'ип азык жасулан ип azik trade::сыр дорблю::пач. 125гр': ['кг'],
  'ип азык жасулан ип azik trade::сыр дорблю::пач. 100гр': ['кг'],
  'морской мир фуд маркет::соус унаги::л': ['1*1.8л'],
  'ип добришкин нс бакалея ип коженкова::паста арахисовая::кг': ['better valu 454гр'],
  'ип азык жасулан ип azik trade::сыр фетакса::кг': ['пач. 400гр'],
  'тоо дэр::концентрат лимонный::л': ['кг'],
  'ип азык жасулан ип azik trade::сливки 33%::л': ['"чудское озеро" 1л'],
  'ип азык жасулан ип azik trade::сливки 33%::1 л=990 мл': ['"чудское озеро" 1л'],
  'ип азык жасулан ип azik trade::сливки 33%::1 л сикс': ['"чудское озеро" 1л'],
  'ип азык жасулан ип azik trade::сливки 33%::1л=900': ['"чудское озеро" 1л'],
  'рокос тоо "тоговый дом "rokos" / тоо «kazoptfood»::сыр моцарелла/гауда для пиццы::кг': ['"бонфесто" 40% 1кг'],
  'морской мир фуд маркет::сливки 33%::л': ['"чудское озеро" 1л'],
  'тоо элита трейд::сыр чеддер::2.6 кг': ['кг'],
  'ип азык жасулан ип azik trade::соус майонез::кг': ['pechagin*10'],
  'ип азык жасулан ип azik trade::соус майонез::"3 желания" 5кг': ['pechagin*10'],
  'ип азык жасулан ип azik trade::соус майонез::бан 500 гр': ['pechagin*10'],
  'ип азык жасулан ип azik trade::рис кубанский::пач=0.900гр': ['кг'],
  'алматы ет стейки alex tm / ип макарова к.ф.::колбаски говяжьи::1 уп (5*100)': ['кг'],
  'ип азык жасулан ип azik trade::масло оливковое::л': ['бут. 5л'],
  'алматы ет стейки alex tm / ип макарова к.ф.::митболлы (фрикадельки)::1 упак-0.5': ['кг'],
  'ип азык жасулан ип azik trade::огурцы корнишоны маринованные::0.680 (0.360)': ['1*420'],
  'ип азык жасулан ип azik trade::огурцы корнишоны маринованные::1*355гр': ['1*420'],
  'ип азык жасулан ип azik trade::огурцы корнишоны маринованные::1*680 гр': ['1*420'],
  'ип азык жасулан ип azik trade::огурцы корнишоны маринованные::1*350гр': ['1*420'],
  'ип азык жасулан ип azik trade::печенье савоярди::пач. 400 гр': ['пач. 450гр'],
  'ип азык жасулан ип azik trade::бобы пророщеные::кг': ['1*0.7'],
  'ип азык жасулан ип azik trade::масло кунжутное::бан 500 мл': ['бут. 480мл'],
  'ип азык жасулан ип azik trade::масло кунжутное::бут. 470мл': ['бут. 480мл'],
  'ип азык жасулан ип azik trade::масло кунжутное::480 мл': ['бут. 480мл'],
  'морской мир фуд маркет::крабовые палочки::кг': ['1шт=0.500гр'],
  'ип азык жасулан ип azik trade::кристалики::1*0.4': ['кг'],
  'ип азык жасулан ип azik trade::краситель пищевой гелевый::0.005 гр': ['1шт. 100гр'],
  'ип азык жасулан ип azik trade::краситель пищевой гелевый::кг': ['1шт. 100гр'],
  'ип азык жасулан ип azik trade::крупа манная::кг': ['пач. 800гр'],
  'морской мир фуд маркет::креветки 21/25 с/м.::кг': ['блок 1.8кг'],
  'food master фудмастер тоо компания фудмастер - трейд::масло сливочное (президент)::1*0.500': ['кг'],
  'ип азык жасулан ип azik trade::сыр креметта::кг': ['cremette prof 1*10'],
  'berry company тоо берри::паста том-ям::кг': ['aroy-d 1кг'],
  'ип азык жасулан ип azik trade::паста тахина::уп 300 гр': ['уп 400гр'],
  'ип азык жасулан ип azik trade::паста тахина::уп 650гр': ['уп 400гр'],
  'ип азык жасулан ип azik trade::орех фисташки (слайсы)::1упк=0.500гр': ['кг'],
  'ип азык жасулан ип azik trade::какао порошок (рахат)::кг': ['пач. 500гр'],
  'ип азык жасулан ип azik trade::сахар тростниковый::кг': ['1*0.500'],
  'ип азык жасулан ип azik trade::сухари панировочные/ панко::кг': ['уп 10 кг'],
  'ип азык жасулан ип azik trade::нут конс::2.5=1.5': ['1*2.6'],
  'ип добришкин нс бакалея ип коженкова::мед::гречишный': ['кг'],
  'ип азык жасулан ип azik trade::багет::кг': ['шт'],
  'ип азык жасулан ип azik trade::багет::250 грамм - 1 шт': ['шт'],
  'ип азык жасулан ип azik trade::артишоки конс.::бан.580мл. (280гр.)': ['бан. 530гр. (300гр.)'],
  'ип азык жасулан ип azik trade::кофе растворимый::кг': ['пач. 500гр'],
  'ип азык жасулан ип azik trade::кофе растворимый::3 в одном пакетик': ['пач. 500гр'],
  'berry company тоо берри::анчоусы в масле конс.::48 (26) гр': ['рофелетта италия 700гр'],
  'тоо сырные традиции::сыр буррата::кг': ['шт'],
  'ип азык жасулан ип azik trade::соль::четверговая 0.140': ['кг'],
  'ип азык жасулан ип azik trade::ананас конс.::1*850 гр': ['1*0.430'],
  'тоо fresh frozen фреш фроузен::рис шинаки для суши::1*25': ['кг'],
  'морской мир фуд маркет::икра красная::бан 0.5': ['кг'],
  'прима / тоо продукты питания кз::соус майонез::pechagin*10': ['печагин*10'],
  'прима / тоо продукты питания кз::соус майонез::1*9.6': ['печагин*10'],
  'прима / тоо продукты питания кз::соус майонез::кг': ['печагин*10'],
  'тоо fresh frozen фреш фроузен::сухари панировочные/ панко::уп 10 кг': ['кг'],
  'ип добришкин нс бакалея ип коженкова::хлеб тостерный::харис 1*440': ['пачка'],
  'тоо fresh frozen фреш фроузен::соус рыбный/фиш::кг': ['aroy-d 5.4кг'],
  'тоо fresh frozen фреш фроузен::мука темпура::1*5': ['кг'],
  'ип добришкин нс бакалея ип коженкова::молоко сгущеное варенка::1*0.57': ['1*0.600'],
  'тоо первомайские деликатесы::пеперони/салями::1*0.320': ['кг'],
  'тоо дэр::масло оливковое::л': ['бут. 5л'],
  'аксанбаев надир ип аас-food ас фуд::томаты в собственном соку (пилати)::l`ovest 2.5=2.45грамм': ['"l\'ovest" 2.5 кг'],
  'аксанбаев надир ип аас-food ас фуд::томаты в собственном соку (пилати)::бан. 2.5кг. (2.5кг)': ['"l\'ovest" 2.5 кг'],
  'ип добришкин нс бакалея ип коженкова::мука цельнозерновая::кг': ['500 гр'],
  'евровкус тоо "kaz - eurovkus" тоо royal kitchen::нут конс::2.5=1.5': ['1*2.6'],
  'аксанбаев надир ип аас-food ас фуд::артишоки конс.::1бан=1.8': ['кг'],
  'аксанбаев надир ип аас-food ас фуд::артишоки конс.::бан.2.9кг(1.8кг)': ['кг'],
  'ип азык жасулан ип azik trade::соль хлопьями::кг': ['пач 250 гр'],
  'ип добришкин нс бакалея ип коженкова::паста томатная::кг': ['цин-каз 1.05кг'],
  'ип азык жасулан ип azik trade::чай стафф::кг': ['пач. 500гр'],
  'аксанбаев надир ип аас-food ас фуд::томаты вяленые::бан. 1062кг. (550гр.)': ['1*0.8'],
  'ип азык жасулан ип azik trade::хрен столовый::кг': ['1*0.140гр'],
  'ип азык жасулан ип azik trade::хрен столовый::1*0.250гр': ['1*0.140гр'],
  'ип добришкин нс бакалея ип коженкова::горошек зеленый конс.::1*0.245': ['1*245гр'],
  'ип добришкин нс бакалея ип коженкова::соус соевый::л': ['амой'],
  'альбатрос тоо "альбатрос вэд"::креветки 21/25 с/м.::блок 1.8кг': ['кг'],
  'тоо бест импорт::картофель фри с/м.::пач. 2.250кг': ['пач. 2.5кг'],
  'тоо первомайские деликатесы::филе утиное хк::1*0.2': ['кг'],
  'berry company тоо берри::соус табаско::1б. 150мл': ['1б. 60мл'],
  'ип добришкин нс бакалея ип коженкова::тортилья шт::шт': ['1*12'],
  'тоо fresh frozen фреш фроузен::соус соевый::бан 18л': ['л'],
  'морской мир фуд маркет::молоко кокосовое::1*400': ['л'],
  'тоо almaty develop stm алматы девелоп::сливки 33%::л': ['"бмк" 950гр'],
  'тоо бест импорт::сливки 10-20%::л': ['"creamart" 20% 1л'],
  'тоо мелодия вкуса камертон::сыр фетакса::кг': ['пач. 400гр'],
  'торговый дом «seafood & global foods»» / сифуд::анчоусы в масле конс.::рофелетта италия 700гр': ['банка 700 гр (400)'],
  'ип азык жасулан ип azik trade::макароны детские::1*250гр': ['кг'],
  'ип азык жасулан ип azik trade::сода пищевая::пач. 500гр': ['кг'],
  'тоо ирбис 2016::картофель фри с/м.::пач. 2.0кг': ['пач. 2.5кг'],
  'тоо ирбис 2016::картофель фри с/м.::2.5кг': ['пач. 2.5кг'],
  'ип добришкин нс бакалея ип коженкова::абрикосы конс.::"lorado" 850гр': ['бан. 460гр'],
  'ип добришкин нс бакалея ип коженкова::творог::кг': ['1* 900'],
  'ип азык жасулан ип azik trade::паста кочудян::1*0.500гр': ['кг'],
  'тоо fresh frozen фреш фроузен::сливки 33%::1 л сикс': ['"чудское озеро" 1л'],
  'ип азык жасулан ип azik trade::ванилин::кг': ['ж/б. 454гр'],
  'ип азык жасулан ип azik trade::персик конс 0,48::850.0': ['1*0.470'],
  'pp microgreens almaty пп микрогрин smoker shop / ип башатова::микрозелень::кг': ['1*0.065'],
  'кампофрут frozen fruit too / ип " prime food global"::рыба сельдь::1*0.85': ['кг'],
  'ип добришкин нс бакалея ип коженкова::краситель пищевой гелевый::1 шт 15 гр': ['1шт. 100гр'],
  'ип азык жасулан ип azik trade::масло сливочное (президент)::1*3.6 кг': ['кг'],
  'ип азык жасулан ип azik trade::масло сливочное деш.::пач. 450гр': ['пач.480гр'],
  'тоо milkcomalmaty енок::творог::кг': ['1* 900'],
  'тоо milkcomalmaty енок::творог::1*0.450': ['1* 900'],
  'ип добришкин нс бакалея ип коженкова::паста ванильная::125 гр': ['кг'],
  'ип азык жасулан ип azik trade::мука пшеничная в/с.::1*25': ['пач. 50кг'],
}

/**
 * Товары, для которых фасовка в iiko-названии реально значит РАЗНЫЙ товар
 * (разный вкус/сорт под одним общим названием-категорией), а не просто
 * другую упаковку того же самого — подтверждено явно человеком, как
 * единственные два исключения из общего правила "фасовка не должна мешать
 * сопоставлению поставщик+товар" (см. resolveRowPlan ниже): пюре разных
 * вкусов и ягоды в ассортименте (живой случай — "Ягода импортная" у Ayakaz/
 * Alga73 прайсована под малину/голубику/ежевику, но не под клубнику; взять
 * цену малины для клубники только потому, что это "тот же поставщик, тот же
 * текст названия" — реальная подмена товара, а не просто другая тара).
 */
export function isPackSensitiveProduct(product: string): boolean {
  return product.includes('пюре') || (product.includes('ягод') && product.includes('асс'))
}

/**
 * Где фасовка нужна в ПРИВЯЗКЕ «название из iiko → строка матрицы» (19.12.2026, решение заказчика: «фасовка только у ягод — с/м,
 * импортных и т.д. — и у пюре»): любые ягоды и пюре. Шире, чем isPackSensitiveProduct (тот решает, как сравнивать с матрицей, и его
 * не трогали: иначе на матрице с колонкой F одиночные «Ягода смородина св.», «Ягода суш» стали бы «Нет в матрице»).
 */
export function packMattersForLink(name: string): boolean {
  // нарочно широко (подстрока): ошибка в эту сторону оставляет всё как было до 19.12.2026 (привязка по фасовке), в обратную — склеила бы
  // вкусы ассортимента. Ягоды любые (с/м, импортные, «смесь ягодная»), пюре, любые ассортименты «… в асс» / «ассорти»
  // «асс» — с начала слова («в асс», «ассорти», «ассорт.»), не внутри («классический», «масса»)
  return name.includes('пюре') || name.includes('ягод') || /(^|[^а-яё])асс/.test(name)
}
/** «точка::поставщик::название iiko», у которых фасовка в привязке остаётся: само название или ХОТЬ ОДНА его привязка — ягода/пюре/«асс» */
const packKeptCache = new WeakMap<object, Set<string>>()
export function packKeptNames(links: Record<string, ProductLink>): Set<string> {
  const hit = packKeptCache.get(links)
  if (hit) return hit
  const keep = new Set<string>()
  for (const [k, l] of Object.entries(links)) {
    if (packMattersForLink(k.split('::')[2] ?? '') || linkTargetList(l.targetProduct).some((t) => packMattersForLink(norm(t)))) keep.add(k.split('::').slice(0, 3).join('::'))
  }
  packKeptCache.set(links, keep)
  return keep
}

/**
 * 19.12.2026, решение заказчика: «не привязывать к фасовке — просто поставщик + название». Привязки товаров, которые НЕ ягоды и
 * НЕ пюре, в расчёте не теряются из-за фасовки: если у названия есть только привязки с фасовкой (старые, их единицы) и все они ведут
 * к одной и той же строке, закупка в ДРУГОЙ упаковке находится по ним как по привязке без фасовки. Совпала фасовка — своя привязка, как раньше; привязка/отвязка без фасовки — решает она. Ягоды/пюре/ассортименты
 * — по названию целиком (packKeptNames). Данные в базе не меняются.
 */
const packFreeCache = new WeakMap<object, WeakMap<object, Record<string, ProductLink>>>()
/**
 * Складывает ли расчёт привязки названия «точка::поставщик::название» по фасовкам в одну привязку без фасовки (см. packFreeLinks):
 * только если у названия НЕТ привязки/отвязки без фасовки, нет ни одной отвязки по фасовке, все привязки по фасовкам ведут к одной и той
 * же строке (строкам) и ни одна из этих строк не делится в матрице по фасовке (колонка F). Одно правило для расчёта и Справочников.
 */
function foldTargetOf(links: Record<string, ProductLink>, name3: string, keys: string[], packedRows: Set<string>): string | null {
  if (links[`${name3}::`]) return null
  const [rest, sup] = name3.split('::')
  // привязки к РАЗНЫМ строкам («Роти 10шт» → «Роти 10 шт», «5шт» → «Роти 5 шт») объединяются: закупка в новой упаковке («20шт»)
  // считается по всем этим строкам (Проверка цен — средняя, Анализ потерь — самая низкая); совпала фасовка — своя строка (20.12.2026)
  const targets: string[] = []
  const seen = new Set<string>()
  for (const k of keys) {
    const l = links[k]
    if (!l.targetProduct) return null // отвязка какой-то фасовки — человек сказал «не привязывать», ничего не складываем
    const list = linkTargetList(l.targetProduct)
    if (list.some((t) => packedRows.has(`${rest}::${sup}::${norm(t)}`))) return null
    for (const t of list) if (!seen.has(norm(t))) { seen.add(norm(t)); targets.push(t) }
  }
  return targets.length ? targets.join(TARGET_SEP) : null
}
const packedKeysCache = new WeakMap<object, Map<string, string[]>>()
function packedKeysByName(links: Record<string, ProductLink>): Map<string, string[]> {
  const hit = packedKeysCache.get(links)
  if (hit) return hit
  const by = new Map<string, string[]>()
  for (const k of Object.keys(links).sort()) {
    const parts = k.split('::')
    if (parts.length < 4 || parts.slice(3).join('::') === '') continue
    const name3 = parts.slice(0, 3).join('::')
    const a = by.get(name3); a ? a.push(k) : by.set(name3, [k])
  }
  packedKeysCache.set(links, by)
  return by
}
/** Справочники: фасовка в привязках этого названия действует (расчёт их НЕ складывает) — тогда показываем выбор фасовки */
export function packLinksMatter(links: Record<string, ProductLink>, name3: string, packedRows: Set<string> = new Set()): boolean {
  const keys = packedKeysByName(links).get(name3)
  if (!keys?.length) return false
  return packKeptNames(links).has(name3) || foldTargetOf(links, name3, keys, packedRows) == null
}
/** packedRows — «точка::поставщик::строка», у которых в матрице есть строки С фасовкой (колонка F): там фасовка различает строки
 * матрицы (старые ключи), привязки к ним не складываем — как раньше */
export function packFreeLinks(links: Record<string, ProductLink>, packedRows: Set<string> = new Set(), cacheKey?: object): Record<string, ProductLink> {
  const hit = cacheKey ? packFreeCache.get(links)?.get(cacheKey) : undefined
  if (hit) return hit
  const keepNames = packKeptNames(links)
  // добавляем только привязку БЕЗ фасовки там, где её нет и где это безопасно (foldTargetOf): привязки по фасовкам остаются как были
  // (совпала фасовка закупки — своя строка, как раньше), а закупка в другой упаковке находится по названию
  let out = links
  for (const [name3, keys] of packedKeysByName(links)) {
    if (keepNames.has(name3)) continue
    const target = foldTargetOf(links, name3, keys, packedRows)
    if (target == null) continue
    if (out === links) out = { ...links }
    out[`${name3}::`] = { ...links[keys[0]], pack: '', targetProduct: target }
  }
  if (cacheKey) { const m = packFreeCache.get(links) ?? new WeakMap<object, Record<string, ProductLink>>(); m.set(cacheKey, out); packFreeCache.set(links, m) }
  return out
}
const packedRowsCache = new WeakMap<MatchingTable, Set<string>>()
function packedRowsOf(matching: MatchingTable): Set<string> {
  const hit = packedRowsCache.get(matching)
  if (hit) return hit
  const set = new Set<string>()
  for (const src of [matching.planPairsByPack, matching.noPriceExact]) for (const k of Object.keys(src ?? {})) {
    const p = k.split('::'); if (p.length >= 4 && p.slice(3).join('::') !== '') set.add(p.slice(0, 3).join('::'))
  }
  packedRowsCache.set(matching, set)
  return set
}
const packFreeEditsCache = new WeakMap<Edits, WeakMap<MatchingTable, Edits>>()
function withPackFreeLinks(edits: Edits, matching: MatchingTable): Edits {
  const hit = packFreeEditsCache.get(edits)?.get(matching)
  if (hit) return hit
  const links = packFreeLinks(edits.productLinks, packedRowsOf(matching), matching)
  const res = links === edits.productLinks ? edits : { ...edits, productLinks: links }
  const m = packFreeEditsCache.get(edits) ?? new WeakMap<MatchingTable, Edits>(); m.set(matching, res); packFreeEditsCache.set(edits, m)
  return res
}

function resolveRowPlan(b: BaseRow, edits: Edits, matching: MatchingTable, designatedIndex: DesignatedIndex, knownFlatPairs: Set<string>): Resolved {
  const restaurant = norm(matchRestaurant(edits, b.restaurant))
  // Канон строго ДЛЯ ЭТОГО ресторана (см. supplierAliasFor) — один и тот
  // же iiko-алиас реально писался по-разному в разных вкладках таблицы
  // для одного и того же поставщика; раньше тут был глобальный
  // (не ресторан-скоуп) matching.supplierAlias, и для ресторана, чья
  // вкладка обработалась не последней при синке, supplierCanon не
  // совпадал с тем, что реально прайсовано в planPairsByPack ЭТОГО
  // ресторана — закупка у правильного поставщика выглядела как "заказ
  // не по матрице" со ссылкой на самого себя же.
  const supplierCanon = norm(supplierAliasFor(matching, matchRestaurant(edits, b.restaurant), b.supplier0) ?? b.supplier0)

  const rawPack = normPack(b.pack)

  // Привязка "это iiko-название на самом деле вот этот товар из матрицы"
  // (Справочники → Товары, колонка «Название из iiko» — или назначена
  // прямо из «Нет в матрице») — подставляем ДО построения ключа, дальше
  // вся логика работает уже с названием строки матрицы, как будто iiko
  // изначально прислал именно его. Без привязки — просто прямое текстовое
  // совпадение (как и раньше): часто этого достаточно само по себе, если
  // строка матрицы когда-то была заведена под тем же названием. Двухуровневый
  // лукап — сперва привязка именно для этой фасовки (нужна для категорий-
  // ассортиментов, где название в iiko одно, а товары за ним разные), и
  // только если её нет — плоская (для любой фасовки этого названия) — та
  // же логика, что уже работает у самой матрицы (planPairsByPack прежде
  // planPairs).
  // Ключ — С рестораном (см. Edits.productLinks): привязка, сделанная для
  // одной точки, не должна молча "утекать" в другую — там могла прийти
  // совсем другая реальная позиция под тем же текстом iiko (подтверждено
  // человеком явно, после случая с "Ягода с/м в асс" и голой фасовкой "кг" —
  // привязка "это брусника" для одного месяца/ресторана рисковала молча
  // примениться и к клубнике в другом).
  const productLinkKeyByPack = rawPack ? `${restaurant}::${supplierCanon}::${norm(b.product0)}::${rawPack}` : null
  const productLinkKeyFlat = `${restaurant}::${supplierCanon}::${norm(b.product0)}::`
  const productLink = (productLinkKeyByPack && edits.productLinks[productLinkKeyByPack]) ?? edits.productLinks[productLinkKeyFlat]
  // targetProduct === '' — явная ОТВЯЗКА («эту закупку к матрице не привязывать»): прямое совпадение текста
  // тоже не срабатывает, закупка остаётся «Нет в матрице», пока не привяжут заново
  const product = productLink ? (productLink.targetProduct ? linkTargetName(productLink.targetProduct) : DETACHED) : matching.manual ? DETACHED : norm(b.product0)

  // Ручная правка "эта фасовка из iiko на самом деле вот эта фасовка из
  // матрицы" — живых правок больше нет (UI в Справочниках убрали: угадывать
  // фасовку по одному клику оказалось опасно — голая "кг" у товара-
  // ассортимента ничего не говорит о вкусе, см. CURATED_PACK_FIXES ниже
  // про тот же риск). Ключ и сам edits.packAliases остаются только для
  // уже сохранённых где-то старых правок, ничего нового сюда не пишется.
  const packFixKey = rawPack ? `${supplierCanon}::${product}::${rawPack}` : null
  const packAlias = packFixKey ? edits.packAliases[packFixKey] : undefined
  // Живая ручная правка (см. выше) побеждает — если её нет, проверяем
  // заранее просмотренный список (CURATED_PACK_FIXES выше): тот же принцип,
  // просто без клика. Там может быть несколько вариантов текста фасовки на
  // один и тот же случай — сама фасовка в матрице гуляет и от месяца к
  // месяцу (например "бан. 180гр" в мае, "бан 170 гр" в июне), и от точки к
  // точке (тот же поставщик+товар может быть прайсован в матрице разных
  // ресторанов под разным текстом, а где-то и вовсе под ИСХОДНЫМ, без
  // всякой правки) — берём тот вариант, что реально прайсован в матрице
  // ИМЕННО ЭТОГО периода и ИМЕННО ЭТОГО ресторана.
  //
  // Важно: если ни один кандидат не прайсован — НЕ подставляем текст
  // наугад (раньше тут был `?? curatedCandidates[0]`, и это реально
  // ломало точки: у Pasta la vista "Крахмал кукурузный" сам поставщик
  // прайсует под фасовкой "кг" — читай, точным совпадением, без всякой
  // правки — а правка для Рене подставляла "пач 150 гр", которого у этой
  // точки просто нет, и точное совпадение терялось). Раз ни один вариант
  // не подходит — оставляем фасовку как есть, дальше сработает обычная
  // точная/плоская логика ниже, как будто этой правки не было вовсе.
  const curatedCandidates = !packAlias && packFixKey ? CURATED_PACK_FIXES[packFixKey] : undefined
  const curatedTarget = curatedCandidates?.find((c) => matching.planPairsByPack[`${restaurant}::${supplierCanon}::${product}::${normPack(c)}`] != null)
  const pack = packAlias ? normPack(packAlias.targetPack) : curatedTarget ? normPack(curatedTarget) : rawPack

  const pairKey = `${restaurant}::${supplierCanon}::${product}`
  // Фасовка может иметь значение (см. buildKnownFlatIndex) — если да, ПЛОСКАЯ
  // (без фасовки) ручная правка плана/названия для этой пары больше не
  // применяется вообще, только точная (с фасовкой). Иначе одна цена/название,
  // заданные для одной упаковки, тихо подставлялись бы во ВСЕ остальные
  // фасовки этого же iiko-названия — ровно баг, который уже один раз нашли
  // руками (Roti Azik 10шт/5шт получили одну и ту же цену).
  const isAssortment = !knownFlatPairs.has(pairKey)
  // Ягоды/пюре «в асс»: вкус — в фасовке. После перехода на «поставщик + наименование (I)» строка матрицы называется «Ягода клюква…»,
  // а не «ягода с/м в асс», поэтому смотрим и на название из iiko — иначе клюкву сравнивали бы со всеми ягодами поставщика
  const iikoName = norm(b.product0)
  const isPackSensitive = isPackSensitiveProduct(product) || (/(^|[^а-яё])асс([^а-яё]|$)/.test(iikoName) && isPackSensitiveProduct(iikoName))

  const NONE: Pick<Resolved, 'candidateNote' | 'availableFasovki' | 'packFixKey' | 'isAssortment' | 'isPackSensitive' | 'resolvedProduct' | 'resolvedPack' | 'ambiguousOptions'> =
    { candidateNote: null, availableFasovki: [], packFixKey: null, isAssortment, isPackSensitive, resolvedProduct: product, resolvedPack: pack, ambiguousOptions: null }

  // Ручной план цены из Справочников (Товары → «План») — самая свежая,
  // осознанно введённая цена для этой ровно позиции, побеждает всё
  // остальное. Считаем по СЫРОЙ фасовке из iiko (не через packAlias) —
  // это независимый, более прямой способ поправить/задать цену, а не ещё
  // один слой поверх сопоставления фасовки.
  // Ручных план-цен из приложения больше нет — цена только из матрицы
  // (лист «Сырьё F»); поправить неверную цену теперь можно только в самой
  // Google-таблице, не здесь. edits.planOverrides — legacy-поле, дальше не
  // читается (см. Edits.planOverrides).

  // Не pack-sensitive товар, у которого в матрице несколько прайсованных
  // вариантов (разные фасовки/бренды под одним iiko-названием) — не
  // выбираем один, а сразу берём все: план — среднее, подпись — перечень.
  if (!isPackSensitive) {
    const pv = pairVariantsOf(matching, designatedIndex, pairKey)
    if (pv.variants.length > 1) {
      const m = mergeVariants(pv.variants)
      return { plan: m.plan, status: 'ok', designatedSuppliers: [], productLabel: null, unpricedMatch: false, matchedKey: pv.keys[0], ...NONE, ambiguousOptions: null, variants: pv.variants }
    }
  }
  if (pack) {
    const tripleKey = `${pairKey}::${pack}`
    const plan = matching.planPairsByPack[tripleKey]
    if (plan != null) return { plan, status: 'ok', designatedSuppliers: [], productLabel: safeLabel(b.product0, matching.productLabels[tripleKey]), unpricedMatch: false, matchedKey: tripleKey, ...NONE, ambiguousOptions: matching.ambiguous?.[tripleKey] ?? null }
  }
  const plan = matching.planPairs[pairKey]
  if (plan != null) return { plan, status: 'ok', designatedSuppliers: [], productLabel: safeLabel(b.product0, matching.productLabels[pairKey]), unpricedMatch: false, matchedKey: pairKey, ...NONE, ambiguousOptions: matching.ambiguous?.[pairKey] ?? null }

  // Фасовка самой закупки почти никогда не должна мешать сопоставлению
  // поставщик+товар (подтверждено человеком явно, дважды: "мы не должны по
  // фасовки проверять, есть такой поставщик есть такой товар — то берём",
  // "нам не важна фасовка нам важно название товара") — кроме двух явно
  // названных категорий (isPackSensitiveProduct выше), где разная фасовка
  // реально значит разный товар. Для всего остального берём любую
  // прайсованную (или хотя бы назначенную без цены) фасовку этого же
  // поставщика для этого же товара — ОДНУ И ТУ ЖЕ для всех закупок этой
  // пары за период (сортировка по тексту фасовки, не порядок обхода Set —
  // стабильно), а не обязательно ту, что в самой закупке. Благодаря этому
  // все закупки одного товара у одного поставщика под разными фасовками
  // попадают под один и тот же ключ матрицы — "Не закупали" не плодит
  // фантомных недостающих вариантов этой же пары (см. consumedPairs в
  // computeRows), а звёздочка (PriceCheck/Dashboard) сама покажет, что факт
  // приходит под разными фасовками, по r.pack — без участия этой логики.
  if (!isPackSensitive) {
    const variants = designatedIndex.bySupplierProduct.get(pairKey)
    if (variants && variants.size > 0) {
      const sortedPacks = [...variants].sort((a, c) => a.localeCompare(c))
      for (const p of sortedPacks) {
        const key = `${pairKey}::${p}`
        const loosePlan = matching.planPairsByPack[key]
        if (loosePlan != null) return { plan: loosePlan, status: 'ok', designatedSuppliers: [], productLabel: safeLabel(b.product0, matching.productLabels[key]), unpricedMatch: false, matchedKey: key, ...NONE, ambiguousOptions: matching.ambiguous?.[key] ?? null }
      }
    }
    const noPriceVariants = designatedIndex.bySupplierProductNoPrice.get(pairKey)
    if (noPriceVariants && noPriceVariants.size > 0) {
      const p = [...noPriceVariants].sort((a, c) => a.localeCompare(c))[0]
      return { plan: null, status: 'ok', designatedSuppliers: [], productLabel: null, unpricedMatch: true, matchedKey: `${pairKey}::${p}`, ...NONE }
    }
  }

  // Связь с iiko прописана в матрице ТОЧНО (их же название поставщика и
  // товара), просто цена (H) не заполнена — например "Агрофирма Курминское
  // яйцо" продаёт им "Яйцо куриное" один в один как в iiko, только без
  // цены. Точное совпадение имени — тут гадать не нужно, оно и так точное.
  if (pack && matching.noPriceExact[`${pairKey}::${pack}`]) {
    return { plan: null, status: 'ok', designatedSuppliers: [], productLabel: null, unpricedMatch: true, matchedKey: `${pairKey}::${pack}`, ...NONE }
  }
  if (matching.noPriceExact[pairKey]) {
    return { plan: null, status: 'ok', designatedSuppliers: [], productLabel: null, unpricedMatch: true, matchedKey: pairKey, ...NONE }
  }

  // Сюда доходим только для isPackSensitiveProduct (пюре/ягоды в
  // ассортименте — см. выше) с несовпавшей фасовкой: для всех остальных
  // товаров loose-match выше уже забрал бы любой прайсованный/назначенный
  // вариант этой пары, так что availableFasovki тут всегда пуст. Раз у
  // поставщика вообще ЕСТЬ прайсованные варианты (один или несколько), не
  // молчим об этом: показываем их все как подсказку/варианты для ручной
  // правки фасовки (см. packFixKey/setPackAlias) — возможно, это просто
  // иначе записанная фасовка того же товара, а не другой товар вовсе.
  let availableFasovki: FasovkaOption[] = []
  if (pack) {
    const variants = designatedIndex.bySupplierProduct.get(pairKey)
    if (variants && variants.size > 0) {
      availableFasovki = [...variants]
        .map((p): FasovkaOption | null => {
          const price = matching.planPairsByPack[`${pairKey}::${p}`]
          return price != null ? { pack: p, price, label: matching.productLabels[`${pairKey}::${p}`] ?? null } : null
        })
        .filter((x): x is FasovkaOption => x != null)
        .sort((a, b) => a.pack.localeCompare(b.pack))
    }
  }
  const candidateNote = availableFasovki.length === 0 ? null
    : availableFasovki.length === 1
    ? `У этого поставщика в матрице есть такой товар, но фасовка не совпала (в матрице: «${availableFasovki[0].pack}»).`
    : `В матрице у этого поставщика есть ${availableFasovki.length} прайсованных варианта(ов) фасовки для этого товара, но ни один не совпал с фактом по названию или фасовке`

  // Кто "назначен" для этого товара. Для ассортимента (isAssortment —
  // напр. ягоды) фасовка в факте важна, как и раньше: Ayakaz и Alga73 оба
  // прайсуют "Ягода импортная" для Сирены, но только малину/голубику/
  // ежевику — ни у кого нет клубники; если бы мы смотрели на товар целиком
  // без фасовки, клубнику у Alga73 ошибочно назвали бы "заказ не по
  // матрице" вместо честного "нет в матрице для этого варианта". Поэтому
  // для ассортимента — только pack-specific набор, объединённый с теми, кто
  // в принципе никогда не делился по фасовке (byProductFlatOnly).
  //
  // Для ВСЕГО остального (подавляющее большинство товаров, не ассортимент)
  // фасовка не должна разводить поставщиков вообще (подтверждено человеком:
  // "есть такой поставщик, есть такой товар — берём") — берём широкий
  // byProduct (любая фасовка любого поставщика), иначе поставщик, у
  // которого просто другой масштаб фасовки/цены для того же товара,
  // ошибочно попадал бы в "заказ не по матрице" вместо честного
  // распознавания.
  // Пакетный разбор нужен только для ассортимента с известной фасовкой —
  // в обоих остальных случаях (не ассортимент, либо фасовки в факте просто
  // нет) берём широкий byProduct без разбора по фасовке.
  // Важно: тут именно isPackSensitive (пюре/ягода-асс), а не isAssortment.
  // isAssortment — это "матрица никогда не видела ИМЕННО ЭТОГО поставщика
  // с этим товаром под одной фасовкой" (по умолчанию true для нового/не
  // того поставщика, см. buildKnownFlatIndex) — безопасный дефолт для
  // схлопывания ★-фасовок на экране, но для вопроса "кто вообще назначен
  // на этот товар" он не подходит: именно он и был причиной бага (Акку,
  // огурцы корнишоны маринованные у ИП Azik Trade) — закупка не у того
  // поставщика, кого матрица назначила (Коженков), с другой фасовкой чем
  // в матрице, показывалась как "Нет в матрице" вместо "Заказ не по
  // матрице", потому что byPack/byProductFlatOnly не нашли точного
  // совпадения по фасовке, а широкий byProduct даже не смотрели. Фасовка
  // должна сужать назначенных поставщиков только для реально
  // pack-sensitive товаров (isPackSensitive), как и везде в этой функции.
  // Ручной режим: назначение ищем по названию из iiko (его же хранят привязки, см. buildDesignatedIndex); явная
  // отвязка (пустая цель) — «не привязывать», никого не назначаем. Иначе — по названию строки матрицы (product).
  const designatedName = matching.manual ? (productLink && !productLink.targetProduct ? DETACHED : norm(b.product0)) : product
  let designated: Set<string> | undefined
  if (isPackSensitive && pack) {
    const packSpecific = designatedIndex.byPack.get(`${restaurant}::${designatedName}::${pack}`)
    const flatOnly = designatedIndex.byProductFlatOnly.get(`${restaurant}::${designatedName}`)
    if (packSpecific || flatOnly) designated = new Set([...(packSpecific ?? []), ...(flatOnly ?? [])])
  } else {
    designated = designatedIndex.byProduct.get(`${restaurant}::${designatedName}`)
  }
  const fixKeyIfAny = availableFasovki.length > 0 ? packFixKey : null
  if (designated && designated.size > 0) {
    const others = [...designated].filter((s) => s !== supplierCanon)
    if (others.length > 0) return { plan: null, status: 'wrongSupplier', designatedSuppliers: others, productLabel: null, unpricedMatch: false, matchedKey: null, candidateNote, availableFasovki, packFixKey: fixKeyIfAny, isAssortment, isPackSensitive, resolvedProduct: product, resolvedPack: pack, ambiguousOptions: null }
  }
  return { plan: null, status: 'nomatrix', designatedSuppliers: [], productLabel: null, unpricedMatch: false, matchedKey: null, candidateNote, availableFasovki, packFixKey: fixKeyIfAny, isAssortment, isPackSensitive, resolvedProduct: product, resolvedPack: pack, ambiguousOptions: null }
}

export const capitalize = (s: string) => s ? s[0].toUpperCase() + s.slice(1) : s

/**
 * Под каким названием точка числится в МАТРИЦЕ. По умолчанию — под тем же,
 * что и в iiko (так было всегда: основное название == вкладка). Новый
 * ресторан привязывают в Справочниках → Точки: выбирают вкладку матрицы
 * (VenuePatch.matrix) — дальше все закупки этой точки сверяются с её
 * вкладкой, без правки кода. Идентичность строки (scope, rowKey, заметки)
 * при этом остаётся прежней, меняется только ключ поиска в матрице.
 */
export const matchRestaurant = (edits: Pick<Edits, 'venueOverrides'>, restaurant: string): string => edits.venueOverrides[restaurant]?.matrix || restaurant
export const linkTargets = (edits: Pick<Edits, 'venueOverrides'>): string[] =>
  Object.values(edits.venueOverrides).map((o) => o.matrix).filter((m): m is string => !!m)

// Матрица целиком — это вся сеть (~15 точек), а RESTAURANT_SCOPE показывает
// только часть (сейчас — одну). computeRows и Справочники (matrixRows и
// подобное) гоняют полными проходами по Object.entries/Object.keys всей
// матрицы, хотя дальше 9 из 10 записей всё равно отбрасываются по
// ресторану — тысячи лишних итераций на каждый пересчёт. Обрезаем матрицу
// до RESTAURANT_SCOPE ОДИН РАЗ (дальше — из кэша по ссылке на исходный
// matching, он неизменяем), и везде, где идёт полный проход по ключам,
// используем эту версию вместо исходной. supplierAlias теперь тоже
// ресторан-скоуп (см. MatchingTable) — обрезаем его так же.
let scopedMatchingCache = new WeakMap<MatchingTable, Map<string, MatchingTable>>()
export function scopedMatching(matching: MatchingTable, extraNames: string[] = []): MatchingTable {
  if (!RESTAURANT_SCOPE) return matching
  const cacheKey = [...new Set(extraNames.map(norm))].sort().join('|')
  let byExtra = scopedMatchingCache.get(matching)
  if (!byExtra) { byExtra = new Map(); scopedMatchingCache.set(matching, byExtra) }
  if (byExtra.size > 6) byExtra.clear() // правки привязки меняют набор имён — не копим копии матрицы
  const cached = byExtra.get(cacheKey)
  if (cached) return cached
  const prefixes = [...RESTAURANT_SCOPE, ...extraNames].map((r) => `${norm(r)}::`)
  const inScope = (key: string) => prefixes.some((p) => key.startsWith(p))
  const filterKeys = <T,>(obj: Record<string, T>): Record<string, T> => {
    const out: Record<string, T> = {}
    for (const k in obj) if (inScope(k)) out[k] = obj[k]
    return out
  }
  // supplierAlias — особый случай: помимо ресторан-скоуп ключей
  // ("ресторан::iiko-имя"), в нём живут и ПЛОСКИЕ ключи без ресторана вовсе
  // (один и тот же alias одинаков для всех точек, его незачем дублировать
  // на каждую) — supplierAliasFor специально проверяет оба яруса, сначала
  // ресторан-скоуп, потом плоский как фолбэк. Общий filterKeys above
  // отбрасывал плоские ключи целиком (ни один не начинается с "ресторан::"),
  // из-за чего supplierAliasFor переставал находить вообще ЛЮБОЙ плоский
  // alias — supplierCanon молча откатывался на сырой iiko-текст, и всё
  // дальнейшее сопоставление (designatedIndex, planPairs, productLinks)
  // било мимо канонического ключа матрицы.
  const filterSupplierAlias = (obj: Record<string, string>): Record<string, string> => {
    const out: Record<string, string> = {}
    for (const k in obj) if (!k.includes('::') || inScope(k)) out[k] = obj[k]
    return out
  }
  const result: MatchingTable = {
    supplierAlias: filterSupplierAlias(matching.supplierAlias),
    planPairs: filterKeys(matching.planPairs),
    planPairsByPack: filterKeys(matching.planPairsByPack),
    productLabels: filterKeys(matching.productLabels),
    noPriceExact: filterKeys(matching.noPriceExact),
    ambiguous: matching.ambiguous ? filterKeys(matching.ambiguous) : undefined,
    supplierOrder: matching.supplierOrder ? filterKeys(matching.supplierOrder) : undefined,
    noIikoName: matching.noIikoName ? filterKeys(matching.noIikoName) : undefined,
  }
  byExtra.set(cacheKey, result)
  return result
}

const stripQuotes = (s: string) => s.replace(/["«»"'`]/g, '').replace(/ё/g, 'е')
// И ключ (список ниже), и значение (строка закупки) нормализуются одинаково:
// кавычки убираем с ОБЕИХ сторон. Без этого «ИП "Фруктовый рай" / Зеленый
// мир» в списке никогда не совпадалось с реальным именем из iiko — фильтр
// молча не срабатывал (живой баг: строка оставалась видна).
// Товар нормализуем жёстче: запятые тоже выкидываем и сжимаем пробелы —
// иначе «Фрукты, овощи» и «Фрукты овощи» это два разных ключа.
const exclProduct = (p: string) => stripQuotes(norm(p)).replace(/,/g, ' ').replace(/\s+/g, ' ').trim()
// [часть названия поставщика, товар] — вручную подтверждённые голые строки
// "Фрукты/овощи/зелень" без iiko-названия и цены (ad-hoc закупки). Поставщик
// сравнивается по вхождению (канон бывает длинным, "ИП Азык Жасулан ИП Azik
// Trade"), товар — точно после exclProduct. Используется и в Проверке цен
// (computeRows), и в Справочниках → "Без названия в iiko".
const EXCLUDED_PAIRS: [string, string][] = ([
  ['ип "фруктовый рай" / зеленый мир', 'фрукты овощи'],
  ['ип "фруктовый рай" / зеленый мир', 'фрукты овощи зелень'],
  ['ип лайм / зеленый мир', 'фрукты овощи'],
  ['ип лайм / зеленый мир', 'фрукты овощи зелень'],
  ['азык жасулан', 'овощи фрукты зелень ягода свежая в ассортименте'],
  // Асип: свежие овощи отсекает категория (сервер), голые «Фрукты, овощи» — тут; мясо и авокадо из его закупок теперь видны (есть в отчёте заказчика)
  ['асип', 'фрукты овощи'],
  ['асип', 'фрукты овощи зелень'],
  // Azik Trade: свежие инжир и перец Рамиро — в закупках клиента их нет, хотя в матрице они прайсованы: скрываем
  // закупку при любом статусе (строки матрицы остаются как «Не закупали»).
  ['azik trade', 'инжир'],
  ['azik trade', 'перец рамиро'],
  // Свежие позиции других поставщиков, которых нет ни в одном отчёте клиента: инжир и шалфей.
  // Авокадо и микрозелень оставлены у всех поставщиков (по просьбе).
  ['лайм', 'инжир'],
  ['ayakaz', 'инжир'],
  ['green food', 'шалфей'],
] as [string, string][]).map(([s, p]) => [stripQuotes(norm(s)), exclProduct(p)])
// «Мягкие» пары: прячем закупку, только если матрица её НЕ знает вообще (статус «Нет в матрице»);
// если позиция прайсована у точки («По матрице») или назначена другому поставщику («Заказ не по матрице») — остаётся. Свежие позиции Azik Trade, которых нет в отчёте клиента
// (не категория «Овощи…» в iiko, поэтому отсекаем парой). Чеснок сушёный не трогаем (не свежий); воду (газ. и мин. Тассай) добавили по просьбе — напиток.
const SOFT_EXCLUDED_PAIRS: [string, string][] = ([
  ['azik trade', 'клубника местная'],
  ['azik trade', 'шалфей'],
  ['azik trade', 'вода газ.( алекс/тассай) л.'],
  ['azik trade', 'вода мин. тассай 250мл.'],
] as [string, string][]).map(([s, p]) => [stripQuotes(norm(s)), exclProduct(p)])
const isSoftExcludedPair = (supplier: string, product: string) => {
  const sup = stripQuotes(norm(supplier)), prod = exclProduct(product)
  return SOFT_EXCLUDED_PAIRS.some(([s, p]) => p === prod && sup.includes(s))
}
export const isExcludedPair = (supplier: string, product: string) => {
  const sup = stripQuotes(norm(supplier)), prod = exclProduct(product)
  return EXCLUDED_PAIRS.some(([s, p]) => p === prod && sup.includes(s))
}

/** Builds display rows by applying edits and resolving plan/status. */
export function computeRows(base: BaseRow[], editsIn: Edits, matchingIn: MatchingTable = EMPTY_MATCHING, venues: VenueMeta[] = [], manual = false): Row[] {
  // фасовка в привязках — только у ягод и пюре (packFreeLinks)
  const edits = withPackFreeLinks(editsIn, matchingIn)
  // привязки «одно название → несколько строк» смотрят на служебные строки-группы (withGroupTargets)
  const { matching, members: groupMembers } = withGroupTargets(withSupplierLinks(scopedMatching(matchingIn, linkTargets(edits)), edits, manual), edits.productLinks)
  const mr = (restaurant: string) => matchRestaurant(edits, restaurant)
  // Поставщики, которых попросили убрать из "Проверки цен" ЦЕЛИКОМ (не
  // просто статусом "Нет в матрице") — иначе они захламляют сортировку по
  // сумме и счётчик "нет в матрице" позициями, которые и не должны были
  // туда попадать. Список — только вручную проверенные названия (как и
  // IGNORED_BRAND_CODES в server/src/iiko.js), не угадывается по слову в
  // названии поставщика/товара.
  // — свежие овощи/фрукты (логистика "привезти то, что созрело сегодня") —
  //   такие закупки фиксируют, но по матрице никогда не сверяют;
  // — "Магазин / Супер маркет" — разовые покупки в случайном магазине за
  //   наличные, не настоящий договорной поставщик из матрицы, сверять
  //   не с чем в принципе.
  const EXCLUDED_SUPPLIERS = new Set(
    ['ип "фруктовый рай"', 'ип "фруктовый рай" / зеленый мир', 'магазин / супер маркет'].map(norm),
  )
  // Живой случай (подтверждено человеком): "ИП Асип" у Tangirs перестал
  // быть ТОЛЬКО свежими овощами/фруктами — в матрице у него теперь
  // прайсованные мясные позиции (Щечки гов, Говядина вырезка и т.п.), а
  // блок выше исключал этого поставщика ЦЕЛИКОМ — такие закупки тихо
  // пропадали из «Проверки цен» вообще, хотя матрица явно про них знает.
  // Раз для конкретной пары поставщик+товар в матрице ЕСТЬ хоть что-то
  // (цена, назначенная фасовка или точное совпадение без цены) — значит
  // именно ЭТУ позицию всё-таки попросили сверять, несмотря на то что
  // остальные позиции того же поставщика (голое "Фрукты, овощи" без
  // названия и цены) по-прежнему ad-hoc и должны оставаться скрытыми.
  // Поэтому исключаем не поставщика целиком, а только те его закупки, для
  // которых в матрице и правда нет совпадения ни по одному товару.
  const pairKeyOf = (key: string) => key.split('::').slice(0, 3).join('::')
  const pairKeysWithMatrix = new Set<string>()
  for (const k of Object.keys(matching.planPairs)) pairKeysWithMatrix.add(k)
  for (const k of Object.keys(matching.planPairsByPack)) pairKeysWithMatrix.add(pairKeyOf(k))
  for (const k of Object.keys(matching.noPriceExact)) pairKeysWithMatrix.add(pairKeyOf(k))
  // Пара «поставщик::товар» в матрице хоть у КАКОГО-ТО ресторана — для исключённых поставщиков (Асип) этого
  // достаточно, чтобы закупку показать и в другой точке (как «Заказ не по матрице»), а не прятать:
  // живой случай — Асип/Говядина вырезка прайсована у Tangirs, но куплена в Олово 2 (461 тыс. ₸ пропадали).
  const supplierProductAnywhere = new Set<string>()
  for (const k of pairKeysWithMatrix) supplierProductAnywhere.add(k.split('::').slice(1, 3).join('::'))
  // Не еда (расходники бара — см. EXCLUDED_CATEGORIES в server/src/iiko.js,
  // категория "Расходные материалы") и не закупка вовсе ("Ввод остатков" —
  // ручная коррекция остатка в iiko, не реальная покупка у поставщика) —
  // попросили убрать целиком. Сервер фильтрует по категории при СЛЕДУЮЩЕМ
  // синке; этот список — тот же эффект СРАЗУ для уже загруженных периодов,
  // без пересинка. "Балончики" — именно так, с одной "л", как реально
  // написано в iiko (опечатка в их названии, не в нашем списке).
  const EXCLUDED_PRODUCTS = new Set(['балончики для сифона'].map(norm))
  // Конкретная позиция убрана по просьбе человека: "ИП \"Фруктовый рай\" /
  // Зеленый мир" — Фрукты/овощи/зелень. У этого поставщика в матрице есть
  // прайсованные мясные позиции, поэтому он сам по себе НЕ в
  // EXCLUDED_SUPPLIERS и его ad-hoc закупки (голое "Фрукты, овощи")
  // проходили через фильтр выше как «Нет в матрице». Здесь убирается ровно
  // эта одна строка — остальные позиции того же поставщика не трогаем.
  // Название в программе — «ИП Лайм / Зеленый мир» (в прошлый раз был
  // добавлен вариант «ИП "Фруктовый рай" / Зеленый мир» — оставляем оба).
  // Список пар и сравнение — EXCLUDED_PAIRS/isExcludedPair выше (module-level,
  // общие с Справочниками); кавычки и ё там нормализуются с обеих сторон.
  base = base.filter((b) => {
    const canon = norm(supplierAliasFor(matching, mr(b.restaurant), b.supplier0) ?? b.supplier0)
    // овощи/фрукты для «Динамики цен» — поставщики свежих овощей (Фруктовый рай и т.п.) здесь и нужны
    if (!b.produce && (EXCLUDED_SUPPLIERS.has(norm(b.supplier0)) || EXCLUDED_SUPPLIERS.has(canon))) {
      // каноническое имя ищем и по другим точкам: у Олово 2 в матрице нет Асипа, а у Tangirs он есть под своим каноном
      const canonAny = norm(anySupplierAlias(matching, b.supplier0) ?? canon)
      if (!supplierProductAnywhere.has(`${canon}::${norm(b.product0)}`) && !supplierProductAnywhere.has(`${canonAny}::${norm(b.product0)}`)) return false
    }
    if (EXCLUDED_PRODUCTS.has(norm(b.product0))) return false
    if (isExcludedPair(b.supplier0, b.product0) || isExcludedPair(canon, b.product0)) return false
    return true
  })
  const designatedIndex = buildDesignatedIndex(matching, matching.manual ? edits.productLinks : undefined)
  // Ручной режим: какие строки матрицы назначенный поставщик получил по привязкам для этого названия из iiko
  // («ресторан::поставщик::название из iiko» → названия строк матрицы) — по ним ищем его план-цену
  // «ресторан::поставщик::название iiko» → цели привязок: плоская (без фасовки) и по фасовкам
  const linkTargetsByIiko = new Map<string, { flat: string[]; byPack: Map<string, string[]> }>()
  if (matching.manual) {
    for (const [k, l] of Object.entries(edits.productLinks)) {
      if (!l.targetProduct) continue
      const [r, sup, iikoRaw, pk] = k.split('::')
      const kk = `${r}::${sup}::${norm(iikoRaw)}`
      const e = linkTargetsByIiko.get(kk) ?? { flat: [], byPack: new Map<string, string[]>() }
      if (pk) e.byPack.set(pk, [...(e.byPack.get(pk) ?? []), linkTargetName(l.targetProduct)])
      else e.flat.push(linkTargetName(l.targetProduct))
      linkTargetsByIiko.set(kk, e)
    }
  }
  // План-цена назначенного поставщика s для этого товара. Ручной режим: по привязкам этого поставщика к названию iiko —
  // сначала привязка на фасовку закупки; если у поставщика привязки только по другим фасовкам — цена несравнима и не берётся;
  // иначе плоская привязка; запасной путь и автоматический режим — по тексту названия строки матрицы. Цена строки — по фасовке
  // закупки, если она есть в ключе (старая матрица), иначе плоская (ключи v2).
  const designatedPriceOf = (restaurant: string, s: string, product0: string, pack: string | null | undefined, iikoName: string): number | null => {
    const iiko = norm(iikoName)
    const priceOf = (t: string) => {
      const byPack = pack ? matching.planPairsByPack[`${restaurant}::${s}::${t}::${pack}`] : null
      // поправка ищется по названию строки матрицы и по названию из iiko (в ключах v2 название строки — из колонки I)
      return fixedPrice(byPack ?? matching.planPairs[`${restaurant}::${s}::${t}`], s, [t, iiko])
    }
    const e = linkTargetsByIiko.get(`${restaurant}::${s}::${iiko}`)
    if (e) {
      const specific = pack ? e.byPack.get(pack) : undefined
      if (specific) {
        for (const t of specific) { const pr = priceOf(t); if (pr != null) return pr }
        return null
      }
      // у поставщика привязки по фасовкам (их создаёт перенос на ключи v2 там, где в старой матрице фасовки были разными
      // товарами), а нужной фасовки нет — цена другой упаковки несравнима, как и раньше при несовпадении фасовки в ключе
      if (pack && e.byPack.size) return null
      for (const t of e.flat) { const pr = priceOf(t); if (pr != null) return pr }
      // закупка без фасовки, а у поставщика привязки только по фасовкам — берём первую найденную цену
      if (!pack) for (const ts of e.byPack.values()) for (const t of ts) { const pr = priceOf(t); if (pr != null) return pr }
    }
    return priceOf(product0)
  }
  // ВСЕ цены назначенного поставщика s на этот товар — без оглядки на фасовку закупки (решение заказчика 9.12.2026: после удаления
  // колонок D/E/F фасовки в матрице не будет, а «Сливки 33%» у одного поставщика — несколько брендов; берём самую низкую).
  // Строки матрицы — те, к которым привязано это название из iiko (плоские и по фасовкам), иначе — строка с тем же названием;
  // у каждой — все её варианты (pairVariantsOf: без фасовки, по фасовкам, бренды). Поправки CURATED_UNIT_PRICE_FIXES — как раньше.
  const designatedPricesAll = (restaurant: string, s: string, product0: string, iikoName: string): number[] => {
    const iiko = norm(iikoName)
    const e = linkTargetsByIiko.get(`${restaurant}::${s}::${iiko}`)
    const targets = new Set<string>(e ? [...e.flat, ...[...e.byPack.values()].flat()] : [])
    if (!targets.size) targets.add(product0)
    const out: number[] = []
    const pricesOf = (tname: string) => {
      const vs = pairVariantsOf(matching, designatedIndex, `${restaurant}::${s}::${tname}`).variants
      if (!vs.length) return // строки нет в матрице этого периода — и поправка к ней не применяется
      const fix = fixedPrice(null, s, [tname, iiko])
      if (fix != null) out.push(fix)
      else for (const v of vs) out.push(v.price)
    }
    for (const tname of targets) pricesOf(tname)
    // привязанные строки без цены (или их уже нет) — как раньше, пробуем строку с тем же названием
    if (!out.length && !targets.has(product0)) pricesOf(product0)
    return out
  }
  const knownFlatPairs = buildKnownFlatIndex(matching)
  const consumed = new Set<string>()
  // Пары "ресторан::поставщик::товар" (без фасовки), у которых в этом
  // периоде УЖЕ была хотя бы одна реальная закупка, совпавшая с матрицей —
  // см. loose pack match в resolveRowPlan: для товаров, где фасовка не
  // мешает сопоставлению (всё, кроме isPackSensitiveProduct), разные
  // фасовки той же пары в матрице — это один и тот же товар с точки зрения
  // "купили/не купили", а не отдельные позиции. Без этого ниже, в блоке
  // "Не закупали", каждая непотреблённая фасовка-соседка (та, которую
  // resolveRowPlan не выбрал как канонический ключ для этой пары) молча
  // плодила бы фантомное "не закупали", хотя этот же товар у этого же
  // поставщика в этом периоде уже реально куплен — просто под другим
  // ключом матрицы.
  const consumedPairs = new Set<string>()
  // Restaurants actually present in this dataset (post RESTAURANT_SCOPE), so
  // matrix entries for restaurants we don't even show don't spawn rows here.
  // First occurrence per restaurant carries the venue meta (brand/city/...)
  // to reuse for its "not purchased yet" rows below.
  const venueByRestaurant = new Map<string, Pick<BaseRow, 'restaurant' | 'brand' | 'city' | 'entity' | 'category'>>()
  for (const b of base) {
    const key = norm(mr(b.restaurant))
    if (!venueByRestaurant.has(key)) venueByRestaurant.set(key, b)
  }
  // Точки без единой реальной закупки за период (есть план-цены, но
  // ничего не купили) не оставляют следа в base вообще — без этого их
  // "не закупали"-строки ниже тоже молча пропадали бы, хотя сама точка
  // уже включена и видна в выборе точек (см. buildDataset/runSync на
  // сервере — туда её добавляют явно, с пустыми items).
  for (const v of venues) {
    const key = norm(mr(v.name))
    if (!venueByRestaurant.has(key)) venueByRestaurant.set(key, { restaurant: v.name, brand: v.brand, city: v.city, entity: v.entity, category: v.category })
  }
  const supplierDisplayByNorm = new Map<string, string>()
  for (const canon of Object.values(matching.supplierAlias)) supplierDisplayByNorm.set(norm(canon), canon)

  const rows: Row[] = base.map((b) => {
    // Основное название — всегда как поставщик записан в самом отчёте iiko.
    // Их название компании из матрицы (колонка C) — отдельная серая подпись
    // снизу, так же, как название товара из матрицы под самим товаром.
    const supplier = b.supplier0
    const supplierCanonical = supplierAliasFor(matching, mr(b.restaurant), b.supplier0)
    // Ручное переименование побеждает каноническое название из матрицы —
    // только подпись, на само сопоставление (supplierCanon в resolveRowPlan)
    // не влияет, там по-прежнему используется тот же supplierAliasFor.
    const supplierDisplay = edits.supplierRenames[b.supplier0] ?? supplierCanonical
    const supplierLabel = supplierDisplay && norm(supplierDisplay) !== norm(supplier) ? supplierDisplay : null
    const venue = edits.venueOverrides[b.restaurant]
    const rowKey = buildRowKey(b)
    // См. MatchingTable.supplierOrder — порядок, в котором этот поставщик
    // впервые встретился на вкладке ЭТОГО ресторана в самой матрице; нет
    // данных (demo-матрица без supplierOrder, либо поставщик в матрице
    // этого ресторана вообще не прайсован) — Infinity, такие строки просто
    // уходят в конец при сортировке "по матрице".
    const matrixOrder = matching.supplierOrder?.[`${norm(mr(b.restaurant))}::${norm(supplierCanonical ?? b.supplier0)}`] ?? Infinity
    let { plan, status, designatedSuppliers: designatedNorm, productLabel: matrixLabel, unpricedMatch, matchedKey, candidateNote, availableFasovki, packFixKey, isAssortment, isPackSensitive, resolvedProduct, resolvedPack, ambiguousOptions, variants } = resolveRowPlan(b, edits, matching, designatedIndex, knownFlatPairs)
    // Неоднозначный ключ матрицы (см. AmbiguousVariant) с уже сделанным
    // выбором именно для ЭТОЙ закупки (edits.ambiguousChoices по rowKey, не
    // по matchedKey — выбор не должен молча переноситься на другую закупку
    // той же пары в другом месяце) — подставляем выбранную цену/название
    // вместо того, что реально "выиграло" при синке (последняя строка
    // таблицы, см. sheets.js), и больше не считаем строку неоднозначной.
    if (ambiguousOptions && ambiguousOptions.length > 0) {
      const choice = edits.ambiguousChoices[rowKey]
      if (choice) {
        plan = choice.price
        matrixLabel = safeLabel(b.product0, choice.label)
        ambiguousOptions = null
      }
    }
    if (matchedKey) consumed.add(matchedKey)
    if (matchedKey && status === 'ok') {
      const matchedPairKey = matchedKey.split('::').slice(0, 3).join('::')
      if (!isPackSensitiveProduct(matchedPairKey.split('::')[2])) consumedPairs.add(matchedPairKey)
    }
    // купили через группу — все её настоящие строки считаются купленными (не «Не закупали»)
    const viaGroup = matchedKey ? groupMembers.get(matchedKey.split('::').slice(0, 3).join('::')) : undefined
    if (viaGroup && status === 'ok') for (const mk of viaGroup) { consumed.add(mk); const pk = mk.split('::').slice(0, 3).join('::'); if (!isPackSensitiveProduct(pk.split('::')[2])) consumedPairs.add(pk) }
    // Переименование хранится по товар+поставщик+фасовка (для категорий-
    // ассортиментов типа "Пюре в асс", где у одного iiko-названия за разными
    // фасовками разные реальные товары — правка бьёт ровно в одну фасовку),
    // либо по товар+поставщик без фасовки (для обычных товаров — Справочники
    // сами решают, какой ключ писать, см. DataEditor: multiItem ? triple : flat).
    // Точный ключ (с фасовкой) побеждает, если задан; плоский вообще не
    // рассматривается, когда фасовка может иметь значение (isAssortment) —
    // иначе одно название, заданное для одной упаковки, тихо подменило бы
    // название и у остальных фасовок этого же iiko-названия.
    const rename = edits.productRenames[`${b.product0}::${b.supplier0}::${b.pack}`]
      ?? (isAssortment ? undefined : edits.productRenames[`${b.product0}::${b.supplier0}`])
    const product = rename ?? b.product0
    const productLabel = matrixLabel
    // plan === 0 — вырожденная план-цена (кто-то вписал в таблицу буквально
    // "0"), делить на неё не нужно: получили бы Infinity/NaN вместо
    // процента — показываем как "нет план-цены", а не мусорное "+Infinity%".
    const diffPct = plan != null && plan !== 0 ? (b.unit - plan) / plan : null
    // designatedNorm — нормализованные (нижний регистр) ключи из матрицы,
    // для показа переводим обратно в их же написание (колонка C).
    const designatedSuppliers = designatedNorm.map((s) => supplierDisplayByNorm.get(s) ?? s)
    // isTotalRow — "поставщик" вида `... всего` похож на строку-итог из
    // исходного отчёта, а не отдельную закупку (см. parseDataset); сумма
    // тут может задваивать уже посчитанные отдельные строки. Показываем
    // всегда, даже если у закупки уже есть свой комментарий из iiko —
    // это не заменяет его, а дополняет.
    //
    // Их же комментарий к этой закупке в iiko — если есть, показываем всегда,
    // независимо от статуса и один, без остального (это живой текст от них).
    // Иначе собираем то, что применимо: "нет плановой цены" для unpriced-
    // совпадений, "рядом есть цена по другой фасовке" для отклонённых
    // кандидатов, и для "заказ не по матрице" — сколько должны были
    // заплатить у назначенного поставщика, если цена известна. Не
    // взаимоисключающие — можно показать сразу несколько.
    // designatedPlanPrice — цена (за единицу) назначенного поставщика, для
    // денежной разницы на Обзоре (см. wrongSupplierFactPlan). Считаем
    // независимо от b.comment (их же комментарий из iiko ниже может
    // подменить текст note целиком, но это не должно скрывать само число
    // для денежного KPI).
    //
    // Назначенных поставщиков может быть НЕСКОЛЬКО (матрица объявляет сразу
    // двух-трёх как "верных" для одного товара) — и у них бывают РАЗНЫЕ
    // цены (живой случай: "Масло сливочное (Президент)" у трёх поставщиков
    // Рене прайсовано по 4200 / 8825 / 8700 ₸/кг — похоже на задвоенные
    // позиции). Раньше тут бралась ПЕРВАЯ попавшаяся цена — и в зависимости
    // от случайного порядка перебора "должны были заплатить" получалось то
    // в районе факта, то вдвое больше него. Потом брали среднюю, с 9.12.2026 —
    // самую низкую (см. ниже).
    let designatedPlanPrice: number | null = null
    const designatedPriced: string[] = []
    // 9.12.2026 (решение заказчика): не средняя, а САМАЯ НИЗКАЯ цена среди назначенных поставщиков, и не по фасовке закупки, а по
    // всем их строкам этого товара (designatedPricesAll). Пюре/ягоды «в асс» (isPackSensitive) — по-прежнему по фасовке: там
    // фасовка — это разный товар. Цены за другую единицу (больше чем в 4 раза от цены закупки) в минимум не идут, если есть другие.
    const designatedMin = new Map<string, number>() // поставщик → его самая низкая цена
    if (status === 'wrongSupplier' && designatedNorm.length > 0) {
      const restaurant = norm(mr(b.restaurant)), product0 = resolvedProduct, pack = resolvedPack
      for (const s of designatedNorm) {
        const prices = isPackSensitive
          ? [designatedPriceOf(restaurant, s, product0, pack, b.product0)].filter((x): x is number => x != null)
          : designatedPricesAll(restaurant, s, product0, b.product0)
        if (prices.length) designatedMin.set(s, minPriceOf(prices, b.unit))
      }
      if (designatedMin.size > 0) {
        designatedPlanPrice = minPriceOf([...designatedMin.values()], b.unit)
        for (const [s, p] of designatedMin) if (p === designatedPlanPrice) designatedPriced.push(supplierDisplayByNorm.get(s) ?? s)
      }
    }
    const parts: string[] = []
    if (b.isTotalRow) parts.push('Похоже на строку "Итого" из исходного отчёта, а не отдельную закупку — сумма может задваивать уже посчитанные строки, сверяйте с осторожностью.')
    if (b.comment) parts.push(b.comment)
    else {
      if (unpricedMatch) parts.push(NO_PLAN_PRICE_NOTE)
      if (candidateNote) parts.push(candidateNote)
      if (status === 'wrongSupplier' && designatedNorm.length > 0) {
        // resolvedProduct/resolvedPack — та же пара, которую resolveRowPlan
        // реально использовал, чтобы вычислить designatedSuppliers (после
        // productLink/packAlias, если они есть) — раньше тут заново брали
        // СЫРОЕ b.product0/b.pack, и если был явный productLink (iiko-
        // название привязано к ДРУГОМУ названию из матрицы), цена по этому
        // сырому тексту почти никогда не находилась — подсказка "По
        // матрице должны были купить у: ..." молча пропадала.
        // Часть назначенных поставщиков может быть подтверждена в матрице
        // только через noPriceExact (привязка точная, но цена в колонке H
        // не заполнена) — такие тоже должны попасть в подсказку, просто с
        // пометкой "цена не указана", а не молча выпадать из списка (иначе
        // при единственном назначенном поставщике без цены подсказка
        // пропадала целиком — именно так было с "Яйцо куриное"/"Акку").
        const prices = designatedNorm.map((s) => {
          const price = designatedMin.get(s) ?? null
          const name = supplierDisplayByNorm.get(s) ?? s
          return price != null ? `${name}: ${money(price)}` : `${name} (цена не указана)`
        })
        if (prices.length) parts.push(`Заказано у другого поставщика — по матрице должны были купить у: ${prices.join('; ')}.`)
      }
    }
    // Цена матрицы и цена закупки различаются в разы — почти всегда это разные единицы (цена за кг против штуки): показываем
    // предупреждение; для «Заказ не по матрице» такая строка не входит в денежную разницу на Обзоре (wrongSupplierFactPlan)
    const cmpPlan = status === 'wrongSupplier' ? designatedPlanPrice : plan
    if (b.unit != null && b.unit > 0 && cmpPlan != null && cmpPlan > 0 && unitsLookIncomparable(cmpPlan, b.unit)) {
      parts.push(`Цена в матрице (${money(cmpPlan)}) и цена закупки (${money(b.unit)}) отличаются более чем в ${INCOMPARABLE_RATIO} раза — вероятно, в матрице цена за другую единицу (кг/шт/уп.). Проверьте строку матрицы.`)
    }
    const note: string | null = parts.length ? parts.join(' ') : null
    return {
      id: b.id, restaurant: b.restaurant,
      brand: venue?.brand ?? b.brand, city: venue?.city ?? b.city, entity: venue?.entity ?? b.entity, category: venue?.category ?? b.category,
      supplier, supplierLabel, product, productRaw: b.product0, productLabel, isAssortment, isPackSensitive, pack: b.pack, qty: b.qty, days: b.days, unit: b.unit, plan,
      diffPct, status, designatedSuppliers, designatedPriced, designatedPlan: designatedPlanPrice, note, availableFasovki, packFixKey, matchedKey, isTotalRow: b.isTotalRow,
      rowKey, userComment: edits.rowComments[rowKey] ?? null, rowColor: edits.rowColors[rowKey] ?? null, ambiguousOptions, variants: variants ?? null, matrixOrder,
    }
  })

  // Matrix slots nobody bought this period — the flip side of the table:
  // "what's priced for this restaurant that just didn't get ordered".
  //
  // Раньше тут была логика "если у пары есть и плоская цена, и фасовочная
  // — плоскую прячем, это просто дубль/fallback". Подтверждено реальными
  // данными (аудит сентябрьской матрицы), что это ломает полноту списка:
  // несколько поставщиков прайсуют под одним общим iiko-названием ДВА
  // по-настоящему разных товара, различая их только наличием/отсутствием
  // фасовки (напр. "Сыр дорблю" у Меркуловой: плоская строка без фасовки —
  // это "Extra blu 2кг", отдельная строка с фасовкой "пач. 100гр." — это
  // "Friendship 100гр", два разных бренда/SKU). Сначала это пробовали
  // чинить точечно (прятать плоскую, только если подпись реально та же) —
  // но попросили явно: полнота важнее, список товаров у ресторана должен
  // быть ПОЛНЫМ, даже если это иногда покажет лишнюю строку для настоящего
  // дубля — решили не прятать вообще ничего, выбор между "лишняя строка" и
  // "пропавший товар" сделан в пользу первого.
  let seq = 0
  const addPlanOnlyRow = (key: string, restaurantNorm: string, product: string, pack: string, plan: number | null) => {
    const venueRow = venueByRestaurant.get(restaurantNorm)
    if (!venueRow || consumed.has(key)) return
    if (product.startsWith(GROUP_MARK)) return // служебная группа (withGroupTargets) — не строка матрицы
    // Соседняя фасовка той же пары поставщик+товар уже закрыта реальной
    // закупкой (см. consumedPairs выше) — не плодим для неё отдельное
    // "не закупали", раз это не защищённый фасовкой товар.
    const pairKey = key.split('::').slice(0, 3).join('::')
    if (!isPackSensitiveProduct(product) && consumedPairs.has(pairKey)) return
    const [, supplierNorm] = key.split('::')
    // Тот же список, что и выше для реальных закупок (EXCLUDED_SUPPLIERS) —
    // без этой проверки убранный поставщик всё равно всплывал бы тут как
    // "Не закупали" (строка берётся прямо из матрицы, а не из base, тот
    // фильтр её не касается) — "Магазин/Супер маркет" молча возвращался бы
    // в список, просто под другим статусом. НО только когда у ЭТОЙ строки
    // и правда нет цены (plan == null) — живой случай (аудит сентябрьской
    // матрицы): у "ИП Асип" теперь есть настоящие прайсованные позиции
    // (Щечки гов, Говядина вырезка), и блок выше (base.filter) их уже не
    // прячет, раз их реально купили — но эта же пара, если её НЕ купили в
    // периоде, должна была показаться тут как "Не закупали" и тоже тихо
    // пропадала бы без этого уточнения.
    // Среди строк без цены — тоже не всё под одну гребёнку: noIikoName
    // отличает голое "Фрукты, овощи" (E пустая, имя — их же чужое описание
    // из I, см. nameBasis в sheets.js) от ТОЧНОГО совпадения имени без
    // цены (E заполнена, просто H пустая — тот же честный "noPriceExact",
    // что и у любого другого поставщика). Прячем только первое — "Фрукты,
    // овощи" по-прежнему не всплывает, а настоящее точное совпадение этого
    // поставщика без цены не пропадает молча, как и раньше требовали
    // (noPriceExact — "честный пробел лучше, чем товар, которого как будто
    // вообще нет").
    if (EXCLUDED_SUPPLIERS.has(supplierNorm) && plan == null && matching.noIikoName?.[key]) return
    // Те же EXCLUDED_PAIRS, что и для реальных закупок выше: без этой
    // проверки "ИП Лайм / Зелёный мир — Фрукты овощи зелень" убирался из
    // закупок, но строка из матрицы всё равно всплывала как "Не закупали".
    const supplierDisplay = supplierDisplayByNorm.get(supplierNorm) ?? supplierNorm
    if (isExcludedPair(supplierNorm, product) || isExcludedPair(supplierDisplay, product)) return
    // Несколько вариантов одной пары (см. pairVariantsOf) — одна общая
    // строка "Не закупали" со средним планом и перечнем брендов, а не по
    // строке на каждую фасовку; остальные ключи пары пропускаем.
    let mergedPlan: number | null = null
    let mergedVariants: { price: number; label: string | null }[] | null = null
    if (plan != null && !isPackSensitiveProduct(product)) {
      const pv = pairVariantsOf(matching, designatedIndex, pairKey)
      if (pv.variants.length > 1) {
        if (pv.keys[0] !== key) return
        const m = mergeVariants(pv.variants)
        mergedPlan = m.plan
        mergedVariants = pv.variants
      }
    }
    const label = matching.productLabels[key] ?? null
    const isAssortment = !knownFlatPairs.has(key.split('::').slice(0, 3).join('::'))
    const isPackSensitive = isPackSensitiveProduct(product)
    const matrixOrder = matching.supplierOrder?.[`${restaurantNorm}::${supplierNorm}`] ?? Infinity
    rows.push({
      id: 'np' + seq++, restaurant: venueRow.restaurant,
      brand: venueRow.brand, city: venueRow.city, entity: venueRow.entity, category: venueRow.category,
      supplier: supplierDisplay, supplierLabel: null,
      product: mergedPlan != null ? capitalize(product) : (label ?? capitalize(product)), productRaw: '', productLabel: mergedPlan != null ? null : (pack || null), isAssortment, isPackSensitive,
      pack: mergedPlan != null ? '' : pack, qty: 0, unit: null, plan: mergedPlan ?? plan,
      // Раньше тут был status: 'ok' — та же метка "По матрице", что у
      // реально купленной и совпавшей позиции. При фильтре "По матрице" эти
      // строки (ничего не покупали, просто план есть) неотличимо мешались с
      // настоящими совпадениями — "Позиций в срезе"/"100%" считали и то, и
      // то вместе. notPurchased — отдельный статус специально для этого,
      // summarize() их и так не учитывает (там отдельная отсечка по unit).
      diffPct: null, status: 'notPurchased', designatedSuppliers: [], designatedPlan: null, note: null, availableFasovki: [], packFixKey: null, matchedKey: key, isTotalRow: false,
      // Не настоящая закупка (просто "вот что прайсовано, но не купили в
      // этом периоде"), но заметку/цвет на неё всё равно вешают — живой
      // случай: "Картофель фри" в Акку ни разу не красился, потому что
      // тут раньше было жёстко null независимо от того, что реально
      // сохранено в edits.rowColors — клик по цвету молча пропадал на
      // следующий же пересчёт. rowKey стабильный (по ключу матрицы), так
      // что читаем ровно как у настоящих закупок ниже.
      rowKey: `np::${key}`, userComment: edits.rowComments[`np::${key}`] ?? null, rowColor: edits.rowColors[`np::${key}`] ?? null, ambiguousOptions: null, variants: mergedVariants, matrixOrder,
    })
  }
  for (const [key, plan] of Object.entries(matching.planPairsByPack)) {
    const [restaurant, , product, pack] = key.split('::')
    if (!venueByRestaurant.has(restaurant)) continue
    addPlanOnlyRow(key, restaurant, product, pack, plan)
  }
  for (const [key, plan] of Object.entries(matching.planPairs)) {
    const [restaurant, , product] = key.split('::')
    if (!venueByRestaurant.has(restaurant)) continue
    addPlanOnlyRow(key, restaurant, product, '', plan)
  }
  // Назначенный поставщик без цены (noPriceExact) — раньше такие позиции
  // пропускали молча (план показать нечего), но попросили не прятать их
  // вовсе: пусть будут видны как "Не закупали", просто План пустой — лучше
  // честный пробел, чем товар, которого как будто вообще нет в матрице.
  for (const key of Object.keys(matching.noPriceExact)) {
    const parts = key.split('::')
    const [restaurant, , product, pack] = parts
    if (!venueByRestaurant.has(restaurant)) continue
    if (parts.length === 4) {
      addPlanOnlyRow(key, restaurant, product, pack, null)
    } else {
      addPlanOnlyRow(key, restaurant, product, '', null)
    }
  }

  return rows.filter((r) => !(r.status === 'nomatrix' && isSoftExcludedPair(r.supplier, r.productRaw)))
}

/* ---------- reference lists for the editor ---------- */

export interface SupplierAgg { name: string; count: number; isNew: boolean }
export interface ProductAgg { name: string; count: number; restaurantCount: number }
export interface VenueMeta { name: string; entity: string; brand: string; city: string; category: string; stores?: string[]; alias?: string; matrix?: string }  // matrix — вкладка матрицы, к которой привязана точка (см. matchRestaurant); name — как точка называется в iiko (ключ везде), alias — своё название только для показа в этом приложении

/** Everything derived from a dataset — parsed once, either from the bundle or the API. */
export interface Parsed {
  base: BaseRow[]
  suppliers: SupplierAgg[]
  products: ProductAgg[]
  restaurants: VenueMeta[]
  period: string
  city: string
  category: string
}

/**
 * Список точек, включённых в приложение. Раньше был жёстко зашит в код
 * (сначала ['Рене'] на время перепроверки, потом полный список вручную) —
 * теперь это НАЧАЛЬНОЕ значение, а реальный список приходит с бэкенда (см.
 * setRestaurantScope ниже) и настраивается по кнопке в Настройки iiko →
 * «Точки сети», без правки кода и редеплоя. Без бэкенда (демо/офлайн) или
 * до первой загрузки настроек используется этот список как есть — он же
 * то, что уже проверено и включено на сегодня, минус "French bar" (бар,
 * отдельная задача на потом).
 */
/** null — показывать все точки, которые есть в данных (список включённых задаёт сервер, см. /api/venues). */
export const DEFAULT_RESTAURANT_SCOPE: string[] | null = null
let RESTAURANT_SCOPE: string[] | null = DEFAULT_RESTAURANT_SCOPE

/**
 * Переключает список включённых точек (после того как бэкенд ответил на
 * /api/venues, или сразу после «Добавить» по одной новой точке). Сбрасывает
 * scopedMatchingCache — иначе он продолжил бы отдавать обрезку по СТАРОМУ
 * списку для того же bundled-matching объекта (кэш там по ссылке на исходную
 * матрицу, а не по списку точек). designatedIndexCache/knownFlatIndexCache
 * трогать не нужно — они кэшируются по ссылке на уже обрезанную матрицу,
 * а scopedMatching при новом списке точек вернёт новый объект сама.
 */
export function setRestaurantScope(scope: string[] | null): void {
  RESTAURANT_SCOPE = scope
  scopedMatchingCache = new WeakMap()
}


/** Parses a raw dataset (bundled seed or fresh from the backend) into app structures. */
export function parseDataset(data: RawDataset, matching: MatchingTable = EMPTY_MATCHING, opts: { withProduce?: boolean } = {}): Parsed {
  let seq = 0
  const base: BaseRow[] = []
  const scope = RESTAURANT_SCOPE
  const restaurantsIn = scope
    ? (data.restaurants || []).filter((r) => scope.includes(r.name))
    : (data.restaurants || [])
  for (const r of restaurantsIn) {
    for (const it of r.items || []) {
      if (it.m <= MIN_TURNOVER || it.q <= 0) continue
      // свежие овощи/фрукты (8.12.2026): по матрице их не сверяют — видны только в «Динамике цен»
      if (it.v && !opts.withProduce) continue
      // "Поставщик" с двоеточием в названии ("G63: Бар G63", "Renee: Кухня
      // Рене" и т.п.) — это не закупка у внешней компании, а внутреннее
      // перемещение товара между точками сети, случайно попавшее в тот же
      // отчёт. Ни один настоящий поставщик двоеточие в названии не
      // использует (проверено по всем периодам) — не показываем вообще,
      // это не должно ни попадать в список, ни считаться в сумму.
      if (it.s.includes(':')) continue
      // "КОЖЕНКОВ ЧЕРНОВИК"/"AZIK ЧЕРНОВИК" и т.п. — черновая/тестовая
      // запись поставщика в самом iiko, не настоящая закупка. На уровне
      // парсинга (не только в "Проверке цен"), чтобы не попадала и в
      // Справочники → Компании как "новый поставщик".
      if (norm(it.s).includes('черновик')) continue
      base.push({
        id: 'r' + seq++,
        period: data.period,
        restaurant: r.name, brand: r.brand, city: r.city || 'Алматы', entity: r.entity, category: r.category,
        supplier0: it.s, product0: it.p, pack: it.k,
        qty: it.q, sum: it.m, unit: it.m / it.q, comment: it.c ?? null, days: it.d,
        ...(it.v ? { produce: true } : {}),
        // "ИП Коженков всего" и т.п. — похоже на строку "Итого по
        // поставщику" из исходной таблицы, случайно попавшую в отчёт как
        // обычная позиция закупки (пустая фасовка это подтверждает). Не
        // прячем — сумма всё равно может быть настоящей, — но помечаем, а
        // не молчим: см. note в computeRows.
        isTotalRow: /всего\s*$/i.test(it.s.trim()),
      })
    }
  }
  const sm = new Map<string, SupplierAgg>()
  const pm = new Map<string, ProductAgg>()
  const prm = new Map<string, Set<string>>()
  for (const b of base) {
    const s = sm.get(b.supplier0) || { name: b.supplier0, count: 0, isNew: anySupplierAlias(matching, b.supplier0) == null }
    s.count++; sm.set(b.supplier0, s)
    const p = pm.get(b.product0) || { name: b.product0, count: 0, restaurantCount: 0 }
    p.count++
    pm.set(b.product0, p)
    const rset = prm.get(b.product0) || new Set<string>()
    rset.add(b.restaurant)
    prm.set(b.product0, rset)
  }
  for (const p of pm.values()) p.restaurantCount = prm.get(p.name)?.size ?? 0
  return {
    base,
    suppliers: [...sm.values()].sort((a, b) => b.count - a.count),
    products: [...pm.values()].sort((a, b) => b.count - a.count),
    restaurants: restaurantsIn.map((r) => ({ name: r.name, entity: r.entity, brand: r.brand, city: r.city, category: r.category, stores: r.stores })),
    period: data.periodLabel,
    city: data.city,
    category: data.category,
  }
}

/** Пустой датасет за период — пока с сервера ничего не загружено. */
export function bundledDataset(period?: string | null): RawDataset {
  return { period: period ?? '', periodLabel: period ?? '', city: '', category: '', restaurants: [] }
}

/** Начальное состояние — пусто, пока сервер не ответил. */
export const BUNDLED = parseDataset(bundledDataset())

/** Restaurant list with any manual venue corrections applied. */
export function applyVenueOverrides(restaurants: VenueMeta[], overrides: Record<string, VenuePatch>): VenueMeta[] {
  return restaurants.map((r) => {
    const o = overrides[r.name]
    return o ? { ...r, city: o.city ?? r.city, brand: o.brand ?? r.brand, entity: o.entity ?? r.entity, category: o.category ?? r.category, alias: o.alias || undefined, matrix: o.matrix || undefined } : r
  })
}

export const STATUS_META: Record<Status, { label: string; color: string; dot: string }> = {
  ok: { label: 'По матрице', color: 'text-good', dot: 'bg-good' },
  wrongSupplier: { label: 'Заказ не по матрице', color: 'text-warn', dot: 'bg-warn' },
  nomatrix: { label: 'Нет в матрице', color: 'text-purple', dot: 'bg-purple' },
  notPurchased: { label: 'Не закупали', color: 'text-fg-400', dot: 'bg-slate-500' },
}

/* ---------- aggregation helpers ---------- */

export interface Summary {
  positions: number
  matched: number
  matchRate: number
  wrongSupplierCount: number
  noMatrixCount: number
  openIssues: number   // всё, что требует внимания
}

// Строки без факта (unit === null — в матрице есть, но в этом периоде не
// покупали) не участвуют в "позиций проверено" / matchRate / openIssues —
// те метрики про то, что реально купили и насколько это сошлось с планом.
export function summarize(rows: Row[]): Summary {
  let matched = 0, wrongSupplierCount = 0, noMatrixCount = 0, purchased = 0
  for (const r of rows) {
    if (r.unit == null) continue
    purchased++
    if (r.status !== 'nomatrix' && r.status !== 'wrongSupplier') matched++
    else if (r.status === 'wrongSupplier') wrongSupplierCount++
    else if (r.status === 'nomatrix') noMatrixCount++
  }
  return {
    positions: purchased,
    matched,
    matchRate: purchased ? matched / purchased : 0,
    wrongSupplierCount,
    noMatrixCount,
    openIssues: wrongSupplierCount + noMatrixCount,
  }
}

export function byRestaurant(rows: Row[]) {
  return groupBy(rows, (r) => r.restaurant)
}

/**
 * Факт и план для Обзора (п. 2.2 Приложения №1 — "Доработка дашборда"):
 * сколько реально вышло и сколько должно было выйти по позициям, купленным
 * не у назначенного матрицей поставщика ('wrongSupplier'). Специально
 * только эта причина — "нет в матрице" сюда не идёт вовсе: там сравнивать
 * не с чем (нет ни одного назначенного поставщика для товара в принципе),
 * а значит и "план" там не план, а просто 0 — смешивать с настоящей
 * переплатой не нужно, попросили убрать такое смешение.
 *
 * Строка считается только когда designatedPlan известен (хотя бы у одного
 * назначенного поставщика есть цена в матрице; если их несколько и цены
 * разные — там самая низкая, см. computeRows) — иначе её вообще не с чем
 * сравнивать, и она не попадает ни в факт, ни в план здесь.
 *
 * isTotalRow ("ИП Коженков всего" и т.п., см. parseDataset) исключаем —
 * вероятная строка-итог из исходного отчёта iiko, которая задваивает уже
 * посчитанные отдельные закупки того же поставщика.
 */
export function wrongSupplierFactPlan(rows: Row[]): { fact: number; plan: number } {
  let fact = 0, plan = 0
  for (const r of rows) {
    if (r.unit == null || r.isTotalRow || r.status !== 'wrongSupplier' || r.designatedPlan == null) continue
    if (unitsLookIncomparable(r.designatedPlan, r.unit)) continue // разные единицы — разницу не считаем (см. note строки)
    fact += r.qty * r.unit
    plan += r.qty * r.designatedPlan
  }
  return { fact, plan }
}

/** Groups rows by an arbitrary key and summarizes each group. */
export function groupBy(rows: Row[], key: (r: Row) => string) {
  const map = new Map<string, Row[]>()
  for (const r of rows) {
    const k = key(r) || '—'
    if (!map.has(k)) map.set(k, [])
    map.get(k)!.push(r)
  }
  return [...map.entries()].map(([name, rs]) => ({ name, rows: rs, summary: summarize(rs) }))
}

/* ---------- formatting ---------- */

const nf = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 })
const nf1 = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 })
// План/факт — точная сумма как есть, без округления до целого тенге,
// но не больше одного знака после запятой (копейки/тиыны никому не нужны,
// а 2 знака делали таблицу визуально шумной — 123,45 против 123,4).
const nfMoney = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 })

export const fmt = (n: number) => nf.format(Math.round(n))
export const fmt1 = (n: number) => nf1.format(n)
// Ноль — всегда просто «0»: Intl показывает «-0» для -0.3 (после округления до
// целых), а «+» у 0.4 дал бы «+0» — людям непонятно, что это значит, поэтому
// сначала округляем сами и нормализуем знак нуля.
const isZero = (n: number) => Math.abs(n) < 0.5
export const money = (n: number) => nfMoney.format(isZero(n) ? 0 : n) + ' ₸'
// Дельты/разницы: у положительных явно ставим «+», чтобы при беглом взгляде
// было видно знак (в ru-RU минус и так есть, плюс Intl не добавляет).
export const signedMoney = (n: number) => (!isZero(n) && n > 0 ? '+' : '') + money(n)
export const pct = (n: number) => {
  const v = Math.round(n * 1000) / 10
  return (v > 0 ? '+' : '') + nf1.format(v === 0 ? 0 : v) + '%'
}

/** Russian plural selector: plural(n, 'правка', 'правки', 'правок'). */
export function plural(n: number, one: string, few: string, many: string) {
  const m10 = n % 10, m100 = n % 100
  if (m10 === 1 && m100 !== 11) return one
  if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return few
  return many
}
