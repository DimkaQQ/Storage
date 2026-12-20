import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, ReactNode } from 'react'
import { MATRIX_SNAPSHOTS } from './features'
import { BUNDLED, BUNDLED_PERIODS, bundledDataset, MatchingTable, Edits, EMPTY_EDITS, Parsed, Row, RowColor, BaseRow, SupplierAgg, ProductAgg, VenueMeta, VenuePatch, PackAlias, ProductLink, SupplierLink, AmbiguousVariant, EMPTY_MATCHING, computeRows, parseDataset, applyVenueOverrides, setRestaurantScope } from './data'
import { fetchDataset, fetchDatasetAll, fetchPeriods, fetchStatus, fetchEdits, saveEdits, applyEditOp, applyEditOpStatus, triggerSync, fetchVenues, enableVenue, disableVenue, fetchMatching, setManualLinks, fetchMatchingAll, Venues, SyncStatus, PeriodMeta } from './api'

const KEY = 'pricecheck-edits-v2'

function normalize(p: any): Edits {
  return {
    productRenames: p?.productRenames ?? {},
    supplierRenames: p?.supplierRenames ?? {},
    acknowledgedSuppliers: p?.acknowledgedSuppliers ?? {},
    productPackOverride: p?.productPackOverride ?? {},
    packAliases: p?.packAliases ?? {},
    productLinks: p?.productLinks ?? {},
    supplierLinks: p?.supplierLinks ?? {},
    planOverrides: p?.planOverrides ?? {},
    venueOverrides: p?.venueOverrides ?? {},
    newVenues: p?.newVenues ?? {},
    rowComments: p?.rowComments ?? {},
    rowColors: p?.rowColors ?? {},
    hiddenLosses: p?.hiddenLosses ?? {},
    markChanges: p?.markChanges ?? {},
    rowPacks: p?.rowPacks ?? {},
    ambiguousChoices: p?.ambiguousChoices ?? {},
  }
}

function load(): Edits {
  try {
    const raw = localStorage.getItem(KEY)
    return raw ? normalize(JSON.parse(raw)) : EMPTY_EDITS
  } catch {
    return EMPTY_EDITS
  }
}

/**
 * Локальный кэш правок (localStorage) специально не привязан к организации —
 * это просто offline-first слепок того, что уже подтверждено сервером,
 * чтобы не мигать пустым экраном при перезагрузке. Но именно поэтому его
 * обязательно чистить при выходе: EditsProvider монтируется заново при
 * каждом входе (см. AppRoot — он живёт только пока есть user), и без этого
 * на общем компьютере смена аккаунта на ДРУГУЮ организацию первое время (а
 * если запрос /api/edits не пройдёт — то и постоянно) показывала бы чужие
 * переименования/плановые цены из прошлой сессии поверх данных новой
 * организации. Вызывается из auth.tsx при logout.
 */
export function clearLocalEditsCache() {
  try { localStorage.removeItem(KEY) } catch { /* ignore */ }
}

function diffKeys<T>(current: Record<string, T>, target: Record<string, T>): string[] {
  return [...new Set([...Object.keys(current), ...Object.keys(target)])].filter(
    (k) => JSON.stringify(current[k]) !== JSON.stringify(target[k]),
  )
}

// Справочники (DataEditor) — ручное сохранение по кнопке, не на каждое
// изменение: только эти пять категорий правок затрагивает его UI (см.
// renameSupplier/setVenue/addVenue/removeVenue/acknowledgeSupplier/
// unacknowledgeSupplier/setProductLink ниже). Остальные поля Edits
// (rowComments/rowColors — "Проверка цен", и ненужные больше
// renameProduct/productPackOverride/packAliases/planOverrides — нигде в
// интерфейсе уже не вызываются) по-прежнему сохраняются сразу же, как и
// раньше.
type CatalogFields = Pick<Edits, 'supplierRenames' | 'venueOverrides' | 'newVenues' | 'acknowledgedSuppliers' | 'productLinks' | 'supplierLinks'>
const pickCatalog = (e: Edits): CatalogFields => ({
  supplierRenames: e.supplierRenames, venueOverrides: e.venueOverrides, newVenues: e.newVenues,
  acknowledgedSuppliers: e.acknowledgedSuppliers, productLinks: e.productLinks, supplierLinks: e.supplierLinks,
})
const catalogIsDirty = (baseline: CatalogFields, current: CatalogFields): boolean =>
  diffKeys(baseline.supplierRenames, current.supplierRenames).length > 0 ||
  diffKeys(baseline.venueOverrides, current.venueOverrides).length > 0 ||
  diffKeys(baseline.newVenues, current.newVenues).length > 0 ||
  diffKeys(baseline.acknowledgedSuppliers, current.acknowledgedSuppliers).length > 0 ||
  diffKeys(baseline.productLinks, current.productLinks).length > 0 ||
  diffKeys(baseline.supplierLinks, current.supplierLinks).length > 0

/**
 * Undo reverts local state instantly, but the server only knows individual
 * operations (no whole-blob overwrite) — so undo has to be pushed back to
 * the server the same way: as the specific corrective ops for whatever
 * categories actually changed between `current` and `target`.
 *
 * Пять "каталожных" полей (см. CatalogFields) сюда больше НЕ входят —
 * Справочники теперь сохраняются по кнопке, а не на каждое изменение, и
 * откат отменой там просто меняет локальное состояние (catalogDirty сам
 * пересчитается против baseline); отправлять что-то на сервер должна
 * только сама кнопка "Сохранить" (см. saveCatalog). Синхронно с сервером
 * при undo остаются только поля, которые по-прежнему автосохраняются
 * (комментарии/цвета строк в "Проверке цен" и мёртвые, но безопасные
 * legacy-поля).
 */
/**
 * Возвращает true, только если реально ВСЕ операции подтвердились сервером —
 * раньше результат applyEditOp тут просто не читался: если бэкенд отклонял
 * или сеть рвалась, undo откатывал локальное состояние (и localStorage), а
 * сервер остался бы с прежними значениями молча, без единого признака для
 * пользователя, что "отменённое" на самом деле не отменилось на сервере.
 */
async function syncUndoToServer(current: Edits, target: Edits): Promise<boolean> {
  const results: Promise<boolean>[] = []
  for (const k of diffKeys(current.productRenames, target.productRenames))
    results.push(applyEditOp('renameProduct', { original: k, name: target.productRenames[k] ?? '' }))
  for (const k of diffKeys(current.productPackOverride, target.productPackOverride))
    results.push(applyEditOp('setProductPackOverride', { product: k, value: target.productPackOverride[k] ?? null }))
  for (const k of diffKeys(current.packAliases, target.packAliases))
    results.push(applyEditOp('setPackAlias', { key: k, value: target.packAliases[k] ?? null }))
  for (const k of diffKeys(current.planOverrides, target.planOverrides))
    results.push(applyEditOp('setPlanOverride', { key: k, value: target.planOverrides[k] ?? null }))
  for (const k of diffKeys(current.rowComments, target.rowComments))
    results.push(applyEditOp('setRowComment', { key: k, value: target.rowComments[k] ?? null }))
  for (const k of diffKeys(current.rowColors, target.rowColors))
    results.push(applyEditOp('setRowColor', { key: k, value: target.rowColors[k] ?? null }))
  for (const k of diffKeys(current.hiddenLosses ?? {}, target.hiddenLosses ?? {}))
    results.push(applyEditOp('setHiddenLoss', { key: k, value: target.hiddenLosses?.[k] === true }))
  for (const k of diffKeys(current.ambiguousChoices, target.ambiguousChoices))
    results.push(applyEditOp('setAmbiguousChoice', { key: k, value: target.ambiguousChoices[k] ?? null }))
  const undoSup = diffKeys(current.supplierLinks, target.supplierLinks).map((k) => ({ key: k, value: target.supplierLinks[k] ?? null }))
  for (let i = 0; i < undoSup.length; i += 500) results.push(applyEditOp('setSupplierLinks', { items: undoSup.slice(i, i + 500) }))
  const oks = await Promise.all(results)
  return oks.every(Boolean)
}

/** Пять каталожных полей, пушит ровно те, что реально изменились с baseline — см. saveCatalog. */
async function pushCatalogDiff(baseline: CatalogFields, current: CatalogFields): Promise<boolean> {
  const results: Promise<boolean>[] = []
  for (const k of diffKeys(baseline.supplierRenames, current.supplierRenames))
    results.push(applyEditOp('renameSupplier', { original: k, name: current.supplierRenames[k] ?? '' }))
  for (const k of diffKeys(baseline.venueOverrides, current.venueOverrides)) {
    results.push(applyEditOp('clearVenue', { restaurant: k }))
    if (current.venueOverrides[k]) results.push(applyEditOp('setVenue', { restaurant: k, patch: current.venueOverrides[k] }))
  }
  for (const k of diffKeys(baseline.newVenues, current.newVenues))
    results.push(applyEditOp(current.newVenues[k] ? 'addVenue' : 'removeVenue', { name: k }))
  for (const k of diffKeys(baseline.acknowledgedSuppliers, current.acknowledgedSuppliers))
    results.push(applyEditOp(current.acknowledgedSuppliers[k] ? 'acknowledgeSupplier' : 'unacknowledgeSupplier', { rawName: k }))
  // Привязки — пачками по 500 (после «Зафиксировать связи» их тысячи), а не по запросу на каждую
  const linkItems = diffKeys(baseline.productLinks, current.productLinks).map((k) => ({ key: k, value: current.productLinks[k] ?? null }))
  for (let i = 0; i < linkItems.length; i += 500)
    results.push(applyEditOp('setProductLinks', { items: linkItems.slice(i, i + 500) }))
  const supItems = diffKeys(baseline.supplierLinks, current.supplierLinks).map((k) => ({ key: k, value: current.supplierLinks[k] ?? null }))
  for (let i = 0; i < supItems.length; i += 500)
    results.push(applyEditOp('setSupplierLinks', { items: supItems.slice(i, i + 500) }))
  const oks = await Promise.all(results)
  return oks.every(Boolean)
}

const VENUE_FIELD_LABELS: Record<keyof VenuePatch, string> = { city: 'город', brand: 'бренд', entity: 'юрлицо', category: 'категория', alias: 'название у нас', matrix: 'вкладка матрицы' }

/**
 * Человекочитаемый список того, что именно изменилось с baseline — чтобы
 * счётчик "N правок" не был просто числом без объяснений (спросили прямо:
 * "почему 6 правок, покажи какая строка поменялась"). Один элемент на
 * ключ, в порядке категорий; то, что реально показывается на экране
 * "Справочники" — название компании как её видит iiko, название точки,
 * само iiko-название товара — а не внутренние нормализованные ключи.
 */
/** Одна несохранённая правка Справочников: что показать человеку и какие ключи откатить, если её отменить. */
export interface CatalogChange {
  id: string
  group: 'Компании' | 'Товары' | 'Точки'
  title: string              // кто/что: «Компания "ИП Azik Trade"», «Сирена · Уксус яблочный»
  before: string             // было (человеческим языком; '' — ничего)
  after: string              // станет
  refs: { field: keyof CatalogFields | 'pending'; key: string }[]
  targets?: string[]         // для привязок товаров: «ресторан::поставщик::товар матрицы» (норм.) — какие строки Товаров она задевает
}
const linkTarget = (l?: ProductLink | null) => (l && l.targetProduct ? l.targetProduct.split('\n').filter(Boolean).map((x) => `«${x}»`).join(', ') : '')
const nrm = (x: string) => String(x || '').replace(/\s+/g, ' ').trim().toLowerCase()
/** Строки Товаров (ресторан::поставщик::товар матрицы), которые задевает изменение привязки с ключом key */
const linkTargets = (key: string, ...ls: (ProductLink | null | undefined)[]) => {
  const [r, sup] = key.split('::')
  // отвязка (пустая цель) задевает строку с тем же названием, что и само название из iiko
  // одно название → несколько строк: targetProduct через перевод строки — задевает каждую из них
  return [...new Set(ls.filter((l): l is ProductLink => !!l).flatMap((l) => (l.targetProduct ? l.targetProduct.split('\n').filter(Boolean) : [l.rawProduct]).map((x) => `${r}::${sup}::${nrm(x)}`)))]
}
function describeCatalogChanges(baseline: CatalogFields, current: CatalogFields): CatalogChange[] {
  const out: CatalogChange[] = []
  for (const k of diffKeys(baseline.supplierRenames, current.supplierRenames)) {
    out.push({ id: `sr:${k}`, group: 'Компании', title: `Компания «${k}»`, before: baseline.supplierRenames[k] ? `подпись «${baseline.supplierRenames[k]}»` : 'без своей подписи', after: current.supplierRenames[k] ? `подпись «${current.supplierRenames[k]}»` : 'без своей подписи', refs: [{ field: 'supplierRenames', key: k }] })
  }
  for (const k of diffKeys(baseline.venueOverrides, current.venueOverrides)) {
    const was = baseline.venueOverrides[k], next = current.venueOverrides[k]
    // только поля, которые реально поменялись; пустое = значение по умолчанию (из iiko / по совпадению названий)
    const fields = (Object.keys(VENUE_FIELD_LABELS) as (keyof VenuePatch)[]).filter((f) => (was?.[f] || '') !== (next?.[f] || ''))
    const show = (v?: VenuePatch) => fields.map((f) => `${VENUE_FIELD_LABELS[f]}: ${v?.[f] || 'по умолчанию'}`).join(', ') || 'по умолчанию'
    out.push({ id: `vo:${k}`, group: 'Точки', title: `Точка «${k}»`, before: show(was), after: show(next), refs: [{ field: 'venueOverrides', key: k }] })
  }
  for (const k of diffKeys(baseline.newVenues, current.newVenues))
    out.push({ id: `nv:${k}`, group: 'Точки', title: `Точка «${k}»`, before: baseline.newVenues[k] ? 'добавлена вручную' : 'нет', after: current.newVenues[k] ? 'добавлена вручную' : 'удалена', refs: [{ field: 'newVenues', key: k }] })
  for (const k of diffKeys(baseline.acknowledgedSuppliers, current.acknowledgedSuppliers))
    out.push({ id: `ak:${k}`, group: 'Компании', title: `Компания «${k}»`, before: baseline.acknowledgedSuppliers[k] ? 'подтверждена как новая' : 'нет в справочнике', after: current.acknowledgedSuppliers[k] ? 'подтверждена как новая' : 'нет в справочнике', refs: [{ field: 'acknowledgedSuppliers', key: k }] })
  const linkKeys = diffKeys(baseline.productLinks, current.productLinks)
  // массовые изменения (тысячи привязок после заморозки) — одной строкой, отменяются целиком
  if (linkKeys.length > 200) {
    out.push({ id: 'pl:bulk', group: 'Товары', title: `Привязки товаров: ${linkKeys.length}`, before: '', after: 'изменены разом', refs: linkKeys.map((key) => ({ field: 'productLinks' as const, key })) })
  } else for (const k of linkKeys) {
    const was = baseline.productLinks[k], next = current.productLinks[k], l = next ?? was
    out.push({ id: `pl:${k}`, group: 'Товары', title: l ? `${l.restaurant} · ${l.rawProduct}${l.pack ? ` · фасовка «${l.pack}»` : ''}` : 'Товар', before: linkTarget(was) || (was ? 'отвязан' : 'без привязки'), after: linkTarget(next) || (next ? 'отвязан' : 'без привязки'), refs: [{ field: 'productLinks', key: k }], targets: linkTargets(k, was, next) })
  }
  // Одно действие в «Компаниях» (выбрали компанию у поставщика) пишет привязку в КАЖДУЮ точку, где поставщик есть в матрице, и
  // снимает прежнюю — это десятки ключей. Человеку это одно изменение: группируем по поставщику матрицы.
  const bySup = new Map<string, { canon: string; keys: string[]; before: Set<string>; after: Set<string>; rests: Set<string>; targets: Set<string> }>()
  for (const k of diffKeys(baseline.supplierLinks, current.supplierLinks)) {
    const was = baseline.supplierLinks[k], next = current.supplierLinks[k], l = next ?? was
    const canon = l?.canon ?? k
    const g = bySup.get(nrm(canon)) ?? { canon, keys: [], before: new Set<string>(), after: new Set<string>(), rests: new Set<string>(), targets: new Set<string>() }
    g.keys.push(k)
    if (was && nrm(was.canon) === nrm(canon)) g.before.add(was.rawSupplier)
    if (next && nrm(next.canon) === nrm(canon)) g.after.add(next.rawSupplier)
    if (l?.restaurant) g.rests.add(l.restaurant)
    g.targets.add(`sup:${nrm(canon)}`) // только свой поставщик: у прежнего (A) — своя строка ниже, только с переведённым ключом
    bySup.set(nrm(canon), g)
    // компанию перевели от поставщика A к B — у A она пропадает: показываем и это (строка у A, отмена — та же запись)
    if (was && next && nrm(was.canon) !== nrm(next.canon)) {
      const a = bySup.get(nrm(was.canon)) ?? { canon: was.canon, keys: [], before: new Set<string>(), after: new Set<string>(), rests: new Set<string>(), targets: new Set<string>() }
      a.keys.push(k); a.before.add(was.rawSupplier); if (was.restaurant) a.rests.add(was.restaurant); a.targets.add(`sup:${nrm(was.canon)}`)
      bySup.set(nrm(was.canon), a)
    }
  }
  for (const [n, g] of bySup) {
    const list = (xs: Set<string>) => (xs.size ? [...xs].map((x) => `«${x}»`).join(', ') : 'без компании')
    const where = g.rests.size === 1 ? ` · ${[...g.rests][0]}` : g.rests.size > 1 ? ` · точек: ${g.rests.size}` : ''
    out.push({ id: `sl:${n}`, group: 'Компании', title: `Поставщик «${g.canon}»${where}`, before: list(g.before), after: list(g.after), refs: g.keys.map((key) => ({ field: 'supplierLinks' as const, key })), targets: [...g.targets] })
  }
  return out
}

interface Ctx {
  edits: Edits
  rows: Row[]
  // Закупки текущего периода ДО матчинга — как их прислал сам iiko (их
  // поставщик/товар/фасовка, без переименований и привязок из Справочников).
  // Нужен для "сырого" экспорта (Настройки iiko), в отличие от rows — те
  // уже прогнаны через computeRows.
  rawBase: BaseRow[]
  editCount: number
  // dataset (bundled fallback → replaced by backend data when available)
  period: string
  periodKey: string
  periods: PeriodMeta[]
  /** matrix — какой сохранённой матрицей проверять месяц (период сохранения, задевающий месяц); null/не задано — по правилу «первый день» */
  setPeriod: (period: string, matrix?: string | null) => void
  /** выбранная вручную сохранённая матрица для открытого месяца (календарь в шапке Проверки цен); null — по правилу */
  matrixPick: string | null
  /** Если период собран из месячных загрузок по дням: сколько позиций пропущено, потому что у месяца нет подневных данных (нужно перезагрузить месяц). */
  datasetPartial: { skippedItems: number; noDayItems?: number; monthsWithoutDays: string[] } | null
  matching: MatchingTable
  // Матрица не привязана к периоду (план-цены сами по себе не "за такой-то
  // месяц", таблица живая) — true, только если с Google-таблицы вообще
  // ничего ни разу не синкали, и приложение показывает вшитую демо-матрицу.
  matchingIsStale: boolean
  matrixPriceLabel: string | null  // за какой период действуют цены матрицы для выбранного периода (null — снимки выключены)
  city: string
  category: string
  restaurants: VenueMeta[]
  suppliers: SupplierAgg[]
  /** Справочники: true — все списки строятся по закупкам ВСЕХ загруженных месяцев (месяц там не выбирается), false — как обычно по открытому месяцу. */
  setAllPeriods: (on: boolean) => void
  allPeriodsLoaded: boolean  // закупки и матрица всех месяцев уже загружены (до этого — только открытый месяц)
  allPeriodsMode: boolean  // включён режим «все месяцы» (Справочники): rows — по всем месяцам, а не по открытому
  products: ProductAgg[]
  // backend sync
  backendOnline: boolean
  status: SyncStatus | null
  syncing: boolean
  // «Обновить» в Проверке цен: закупки из iiko за открытый период + пересчёт. Матрица из Google-таблицы обновляется в «Сохранении матрицы»
  // period — за какие даты/месяц грузить из iiko (по умолчанию — открытый период); экран остаётся на открытом периоде
  /** maxMonths — сколько месяцев периода грузить (по умолчанию 4; «Динамика цен» грузит всё окно, до 60) */
  updateAll: (city?: string | null, period?: string | null, maxMonths?: number) => Promise<{ ok: boolean; message: string }>
  updateStep: string
  /** ход «Обновить iiko»: сколько месяцев из скольких, какой сейчас (полоска загрузки под кнопкой); null — не идёт */
  updateProgress: { done: number; total: number; current: string } | null
  /** «Отменить» загрузку: следующий месяц не начинается, текущий сервер дозагружает сам */
  cancelUpdate: () => void
  // растёт, когда данные или матрица на сервере изменились (обновление, фиксация цен): по нему страницы сбрасывают свои кэши
  dataVersion: number
  // перечитать закупки/матрицу с сервера без запуска синка (когда обновление сделал другой пользователь)
  reloadData: () => Promise<void>
  reloadStatus: () => Promise<void>
  // точки сети — какие сейчас включены/показаны, и какие видны в закупках,
  // но пока не включены (Настройки iiko → «Точки сети»)
  venues: Venues
  enableVenueByName: (name: string) => Promise<void>
  disableVenueByName: (name: string) => Promise<void>
  refreshMatrix: () => Promise<void>
  // edits
  renameProduct: (key: string, name: string) => void  // key = "товар::поставщик::фасовка" (raw, как в iiko)
  renameSupplier: (rawName: string, name: string) => void
  setVenue: (restaurant: string, patch: VenuePatch) => void
  venueLabel: (name: string) => string  // своё название точки (alias) или iiko-название, если своего нет
  acknowledgeSupplier: (rawName: string) => void
  unacknowledgeSupplier: (rawName: string) => void
  setProductPackOverride: (product: string, value: boolean | null) => void
  setPackAlias: (key: string, value: PackAlias | null) => void
  setProductLink: (key: string, value: ProductLink | null) => void
  manualMode: boolean  // автоматика сопоставления выключена: только привязки из Справочников
  enableManualMode: () => Promise<boolean>
  setSupplierLinks: (items: { key: string; value: SupplierLink | null }[]) => void  // ручные привязки поставщиков (черновик в edits, на сервер уходит по «Сохранить»)
  setProductLinks: (items: { key: string; value: ProductLink | null }[]) => void  // пачкой — одним обновлением ("Зафиксировать связи")
  // Черновик привязки из «Нет в матрице» — ТОЛЬКО для показа в самом поле
  // (что реально напечатали/выбрали), ни на rows, ни на computeRows нигде
  // не влияет, пока не нажата «Сохранить» (см. saveCatalog). Раньше
  // setProductLink применялся сразу — строка в тот же момент пропадала из
  // списка «Нет в матрице», человек терял из виду, что он только что
  // заполнил, и путался, сохранилось оно вообще или нет (подтверждено
  // явно: "давай сделаем удобнее... пропадали только после сохранить").
  // Map (не Record) — null-значение (явный снятый выбор) и "вообще не
  // трогали" (ключа нет) тут два разных состояния, а Record тяжелее
  // отличить третьим состоянием без костылей вроде `in`.
  pendingProductLinks: Map<string, ProductLink | null>
  stageProductLink: (key: string, value: ProductLink | null) => void
  setPlanOverride: (key: string, value: number | null) => void
  setRowComment: (key: string, value: string | null) => void
  setRowColor: (key: string, value: RowColor | null) => void
  /** Анализ потерь: скрыть строку «Заказ не по матрице» (true) или вернуть (false); key = rowKey закупки. Сохраняется сразу. */
  setHiddenLoss: (key: string, hidden: boolean) => void
  ackMarkChange: (key: string) => void
  setRowPack: (key: string, value: string) => void
  // Какой из нескольких неоднозначных вариантов (см. AmbiguousVariant в
  // lib/data.ts) реально купили — на ЭТУ ровно закупку (key = buildRowKey),
  // не на поставщик+товар вообще. Автосохраняется сразу, как rowComments/
  // rowColors, без «Сохранить».
  setAmbiguousChoice: (key: string, value: AmbiguousVariant | null) => void
  reset: () => void
  replaceAll: (e: Edits) => void
  undo: () => void
  canUndo: boolean
  // не null — последняя правка не подтвердилась сервером (см. reportOpResult)
  saveError: string | null
  dismissSaveError: () => void
  keepNoteDraft: (rowKey: string, text: string) => void
  failedMarksText: { text: string; canRetry: boolean } | null
  retryFailedMarks: () => void
  dismissFailedMarks: () => void
  staleMarksText: string | null
  dismissStaleMarks: () => void
  // Справочники — ручное сохранение (см. CatalogFields выше): true, пока
  // есть локальные правки компаний/точек/привязок, ещё не отправленные на
  // сервер. saveCatalog шлёт их все разом и возвращает, подтвердил ли
  // сервер все операции.
  catalogDirty: boolean
  catalogChanges: CatalogChange[]
  savingCatalog: boolean
  saveCatalog: () => Promise<boolean>
  revertCatalog: (refs: CatalogChange['refs']) => void   // отменить выбранные несохранённые правки (вернуть как было до них)
  revertAllCatalog: () => void                            // отменить все несохранённые правки Справочников
  lastSavedAt: number | null
}

const EditsContext = createContext<Ctx | null>(null)

export function EditsProvider({ children }: { children: ReactNode }) {
  const [edits, setEdits] = useState<Edits>(load)
  const [parsed, setParsed] = useState<Parsed>(BUNDLED)
  const [periodKey, setPeriodKey] = useState<string>(() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}` })
  // enableVenueByName ниже ждёт ответ сервера (await), и если пользователь
  // успеет переключить период за это время, обычный захват periodKey по
  // замыканию в useCallback перезагрузил бы данные УЖЕ СТАРОГО периода поверх
  // только что выбранного нового — ref всегда отражает текущий period на
  // момент, когда await действительно завершился, а не на момент клика.
  const periodKeyRef = useRef(periodKey)
  useEffect(() => { periodKeyRef.current = periodKey }, [periodKey])
  const [periods, setPeriods] = useState<PeriodMeta[]>(BUNDLED_PERIODS)
  const [status, setStatus] = useState<SyncStatus | null>(null)
  const [backendOnline, setBackendOnline] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [venues, setVenuesState] = useState<Venues>({ enabled: [], discovered: [] })
  // Матрица (план-цены) — читается из Google-таблицы через бэкенд (см.
  // sheets.js), отдельно от закупок. null = для этого периода ещё не
  // синхронизировали — тогда matching ниже падает на вшитую bundledMatching.
  const [backendMatching, setBackendMatching] = useState<MatchingTable | null>(null)
  // Справочники — ручное сохранение: baseline = последнее подтверждённое
  // сервером (или, до первого ответа сервера, то, что уже лежало в
  // localStorage) состояние пяти "каталожных" полей. catalogDirty сравнивает
  // текущие edits с этим baseline, а не просто "есть ли вообще правки" —
  // иначе после успешного сохранения индикатор продолжал бы гореть.
  const [catalogBaseline, setCatalogBaseline] = useState<CatalogFields>(() => pickCatalog(load()))
  const [savingCatalog, setSavingCatalog] = useState(false)
  // Черновик привязок «Нет в матрице», ещё не применённый к edits.productLinks
  // (см. Ctx.pendingProductLinks выше) — живёт только в памяти вкладки,
  // в localStorage не пишется: это буквально то же самое "несохранённое",
  // что и остальные каталожные поля, просто на уровень ближе к полю ввода.
  const [pendingProductLinks, setPendingProductLinks] = useState<Map<string, ProductLink | null>>(new Map())
  const stageProductLink = useCallback((key: string, value: ProductLink | null) => {
    setPendingProductLinks((prev) => new Map(prev).set(key, value))
  }, [])
  const history = useRef<Edits[]>([])
  const [canUndo, setCanUndo] = useState(false)
  // applyEditOp() раньше вызывался fire-and-forget — если бэкенд отклонял
  // операцию или сеть рвалась, правка оставалась только в localStorage
  // (выглядела сохранённой на этом устройстве), а на сервере и у других
  // пользователей/устройств её не было, без единого сигнала об этом.
  // saveError показывает баннер (см. App.tsx), пока не пройдёт следующая
  // операция того же рода — целиться в конкретную неудавшуюся правку не
  // пытаемся, достаточно "что-то не сохранилось, проверьте соединение".
  const [saveError, setSaveError] = useState<string | null>(null)
  const reportOpResult = useCallback((ok: boolean) => {
    setSaveError(ok ? null : 'Не удалось сохранить изменение на сервере — проверьте соединение. Локально оно применилось, но может потеряться на другом устройстве.')
  }, [])
  const dismissSaveError = useCallback(() => setSaveError(null), [])

  // Every mutation goes through here instead of setEdits directly, so each
  // committed change (not every keystroke — inputs only call onCommit on
  // blur/Enter) pushes the prior state onto a small undo stack.
  const updateEdits = useCallback((updater: (e: Edits) => Edits) => {
    setEdits((e) => {
      const next = updater(e)
      if (JSON.stringify(next) !== JSON.stringify(e)) {
        history.current = [...history.current.slice(-49), e]
        setCanUndo(true)
      }
      return next
    })
  }, [])

  // Отметки строк (цвет, заметка, скрытие, выбор варианта), не дошедшие до сервера (18.12.2026: моргнула сеть / истёк вход — цвет был
  // виден на экране, а после перезагрузки «пропадал»; общая плашка ошибки снималась следующей удачной правкой). На экране отметка
  // остаётся как есть, а id попадает в failedMarks — плашка с «Повторить» висит, пока её не отправят успешно (повтор шлёт ТЕКУЩЕЕ значение).
  type MarkField = 'rowColors' | 'rowComments' | 'hiddenLosses' | 'ambiguousChoices'
  const MARK_OPS: Record<MarkField, string> = { rowColors: 'setRowColor', rowComments: 'setRowComment', hiddenLosses: 'setHiddenLoss', ambiguousChoices: 'setAmbiguousChoice' }
  // строки, отметки которых сервер отклонил как устаревшие (409): копятся, пока человек не закроет плашку ✕ (её не снимают другие правки)
  const [staleMarks, setStaleMarks] = useState<string[]>([])
  const dismissStaleMarks = useCallback(() => setStaleMarks([]), [])
  const staleMarksText = staleMarks.length ? `Данные месяца обновились, строки перечитаны — проверьте эти строки и отметьте (или снимите отметку) ещё раз: ${staleMarks.slice(0, 5).join('; ')}${staleMarks.length > 5 ? ` и ещё ${staleMarks.length - 5}` : ''}.` : null
  const [failedMarks, setFailedMarks] = useState<Record<string, { field: MarkField; key: string; reason: string; expired?: boolean; was?: unknown }>>({})
  const markSeq = useRef<Record<string, number>>({})
  const reloadDataRef = useRef<() => Promise<void>>(async () => {})
  const markPending = useRef<Record<string, number>>({}) // id → сколько запросов этой отметки ещё в пути
  const markTick = useRef(0) // счётчик событий отметок (отправка и ответ) — reloadMarks не затирает то, что менялось, пока он шёл
  const markTouched = useRef<Record<string, number>>({})
  const failedMarksRef = useRef(failedMarks)
  failedMarksRef.current = failedMarks
  const editsNow = useRef(edits)
  editsNow.current = edits
  // was — что было на экране до снятия отметки: со страницы, открытой до перезагрузки месяца, сервер снимет ту же отметку с нынешней строки
  const sendMark = useCallback((field: MarkField, key: string, value: unknown, was?: unknown) => {
    const id = `${field}\u0001${key}`
    const seq = (markSeq.current[id] ?? 0) + 1
    markSeq.current[id] = seq
    const payload: Record<string, unknown> = { key, value: field === 'hiddenLosses' ? value === true : (value ?? null) }
    if (was !== undefined && was !== null) payload.was = was
    markPending.current[id] = (markPending.current[id] ?? 0) + 1
    markTouched.current[id] = ++markTick.current
    return applyEditOpStatus(MARK_OPS[field], payload).then((status) => {
      markTouched.current[id] = ++markTick.current
      markPending.current[id] -= 1
      if (markPending.current[id] <= 0) delete markPending.current[id]
      if (markSeq.current[id] !== seq) return status === 200 // пока шёл запрос, отметку поменяли ещё раз — решает более новый запрос
      if (status === 409) {
        // данные месяца обновились, строки этой отметки в загрузке уже нет: в список несохранённых не кладём (у новой строки другой ключ),
        // отметку на устаревшей строке сразу убираем с экрана (чтобы не казалось, что она сохранилась), перечитываем данные и копим строку
        // в жёлтую плашку. Побочные действия — снаружи функций обновления состояния (React может вызвать их дважды)
        setFailedMarks((m) => { if (!(id in m)) return m; const n = { ...m }; delete n[id]; return n })
        // на экране — то, что было до правки (на сервере она не записана); после перечитывания строка сменится новой
        setEdits((e) => { const mp = { ...((e[field] ?? {}) as Record<string, unknown>) }; if (was === undefined || was === null) delete mp[key]; else mp[key] = was; return { ...e, [field]: mp } })
        const p = key.split('::')
        // текст заметки не теряем: он попадает в плашку, чтобы его можно было скопировать на новую строку
        const note = field === 'rowComments' && typeof value === 'string' && value.trim() ? ` (заметка: «${value.trim()}»)` : ''
        const removing = value === null || value === undefined || value === '' || value === false
        const label = `${p[1] ?? ''} · ${p[3] ?? ''}${p[4] ? ` · ${p[4]}` : ''}${removing ? ' (снять отметку)' : note}`
        setStaleMarks((list) => list.includes(label) ? list : [...list, label])
        void reloadDataRef.current()
        return false
      }
      setFailedMarks((m) => {
        if (status === 200) { if (!(id in m)) return m; const n = { ...m }; delete n[id]; return n }
        return { ...m, [id]: { field, key, was, expired: status === 401 || status === 403, reason: status === 401 ? 'вход истёк' : status === 403 ? 'нет прав' : status === 0 ? 'нет связи с сервером' : `ошибка сервера ${status}` } }
      })
      return status === 200
    })
  }, [])
  const commitMark = useCallback((field: MarkField, key: string, value: unknown) => {
    const was = ((editsNow.current[field] ?? {}) as Record<string, unknown>)[key]
    updateEdits((e) => {
      const map = { ...((e[field] ?? {}) as Record<string, unknown>) }
      if (value === null || value === undefined || value === '' || value === false) delete map[key]
      else map[key] = value
      return { ...e, [field]: map }
    })
    void sendMark(field, key, value, was) // was — что было на экране (сервер сверяет со старой записью, если строка устарела)
  }, [updateEdits, sendMark])
  const retryFailedMarks = useCallback(() => {
    for (const { field, key, expired, was } of Object.values(failedMarks)) {
      if (expired) continue
      const cur = ((editsNow.current[field] ?? {}) as Record<string, unknown>)[key] ?? null
      void sendMark(field, key, cur, was) // с тем, что было на экране до правки (см. was)
    }
  }, [failedMarks, sendMark])
  // «Закрыть» — человек понял и записал/отметит сам: плашка и предупреждение при закрытии вкладки убираются
  const dismissFailedMarks = useCallback(() => setFailedMarks({}), [])
  const failedMarksCount = Object.keys(failedMarks).length
  useEffect(() => {
    if (!failedMarksCount) return
    const onBeforeUnload = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = '' }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [failedMarksCount])
  const failedMarksText = useMemo(() => {
    const list = Object.values(failedMarks)
    if (!list.length) return null
    const label = (f: MarkField) => f === 'rowColors' ? 'цвет' : f === 'rowComments' ? 'заметка' : f === 'hiddenLosses' ? 'скрытие' : 'выбор варианта'
    const expired = list.some((x) => x.expired)
    const retryable = list.some((x) => !x.expired)
    const items = (expired ? list : list.slice(0, 3)).map((x) => { const p = x.key.split('::'); return `${label(x.field)}: ${p[1] ?? ''} · ${p[3] ?? ''}` })
    // вход истёк: «Повторить» с тем же входом не поможет, а повторный вход сбрасывает несохранённое — показываем ВСЕ строки, чтобы их записать
    const exp = list.find((x) => x.expired)
    return { text: `Не сохранено на сервере (${expired ? `${exp!.reason}: запишите эти строки, войдите заново и отметьте их ещё раз` : list[0].reason}): ${items.join('; ')}${!expired && list.length > 3 ? ` и ещё ${list.length - 3}` : ''}. На экране видно, но после перезагрузки пропадёт.`, canRetry: retryable }
  }, [failedMarks])

  const undo = useCallback(() => {
    const hist = history.current
    if (hist.length === 0) return
    const prev = hist[hist.length - 1]
    history.current = hist.slice(0, -1)
    setCanUndo(history.current.length > 0)
    setEdits((current) => {
      // отметки строк (цвет, заметка, скрытие, выбор варианта) отмена НЕ трогает: в снимке истории — состояние до перечитывания данных,
      // и сравнение с ним сняло бы чужие и перенесённые отметки (ревью 18.12.2026). Отменяется всё остальное, как раньше
      const markFields: MarkField[] = ['rowColors', 'rowComments', 'hiddenLosses', 'ambiguousChoices']
      const rest = { ...prev }
      for (const f of markFields) (rest as any)[f] = current[f]
      syncUndoToServer(current, rest).then(reportOpResult)
      return rest
    })
  }, [reportOpResult])

  useEffect(() => {
    try { localStorage.setItem(KEY, JSON.stringify(edits)) } catch { /* ignore quota */ }
  }, [edits])

  const catalogDirty = useMemo(() =>
    catalogIsDirty(catalogBaseline, pickCatalog(edits)) || pendingProductLinks.size > 0,
  [catalogBaseline, edits, pendingProductLinks])
  // Черновые привязки ещё не попали в edits.productLinks (см. выше), так
  // что describeCatalogChanges их не видит сам по себе — дописываем
  // отдельно, тем же текстом, что и у уже применённых. null-значение —
  // снятие СУЩЕСТВУЮЩЕЙ привязки, у которой нет под рукой rawProduct —
  // показываем общей фразой.
  const pendingChanges = useMemo((): CatalogChange[] => [...pendingProductLinks.entries()].map(([key, v]) => {
    const was = edits.productLinks[key]
    const l = v ?? was
    return { id: `pp:${key}`, group: 'Товары', title: l ? `${l.restaurant} · ${l.rawProduct}${l.pack ? ` · фасовка «${l.pack}»` : ''}` : 'Товар', before: linkTarget(was) || (was ? 'отвязан' : 'без привязки'), after: linkTarget(v) || (v ? 'отвязан' : 'без привязки'), refs: [{ field: 'pending', key }], targets: linkTargets(key, was, v) }
  }), [pendingProductLinks, edits.productLinks])
  const catalogChanges = useMemo(() =>
    [...describeCatalogChanges(catalogBaseline, pickCatalog(edits)), ...pendingChanges],
  [catalogBaseline, edits, pendingChanges])
  // Отмена несохранённого: поле возвращается к последнему сохранённому (baseline). Сохранённое этим не откатывается.
  const revertCatalog = useCallback((refs: CatalogChange['refs']) => {
    if (savingCatalog) return // идёт сохранение: снимок уже отправлен, откат разошёлся бы с сервером
    const pend = refs.filter((r) => r.field === 'pending').map((r) => r.key)
    if (pend.length) setPendingProductLinks((prev) => { const m = new Map(prev); for (const k of pend) m.delete(k); return m })
    const rest = refs.filter((r) => r.field !== 'pending') as { field: keyof CatalogFields; key: string }[]
    if (!rest.length) return
    updateEdits((e) => {
      const next: Edits = { ...e }
      for (const { field, key } of rest) {
        const map = { ...(next[field] as Record<string, unknown>) }
        const base = (catalogBaseline[field] as Record<string, unknown>)[key]
        if (base === undefined) delete map[key]; else map[key] = base
        ;(next as any)[field] = map
      }
      return next
    })
  }, [catalogBaseline, updateEdits, savingCatalog])
  const revertAllCatalog = useCallback(() => {
    if (savingCatalog) return
    setPendingProductLinks(new Map())
    updateEdits((e) => ({ ...e, ...catalogBaseline }))
  }, [catalogBaseline, updateEdits, savingCatalog])
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(null)

  // Ручное сохранение — раз эти правки больше не улетают на сервер сами
  // по себе, случайно закрытая вкладка/обновление страницы молча теряла
  // бы их (localStorage переживёт перезагрузку, но следующий loadEdits()
  // всё равно перезатрёт его версией с сервера, см. loadEdits выше) —
  // предупреждаем явно, тот же приём, что в любом редакторе с ручным
  // сохранением (Google Docs черновики, формы и т.п.).
  useEffect(() => {
    if (!catalogDirty) return
    const onBeforeUnload = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = '' }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [catalogDirty])

  const saveCatalog = useCallback(async (): Promise<boolean> => {
    setSavingCatalog(true)
    try {
      let current = pickCatalog(edits)
      // Черновик «Нет в матрице» применяется по-настоящему только сейчас —
      // до этого момента rows/computeRows его не видели вовсе (см.
      // pendingProductLinks выше). Считаем итоговые productLinks тут же,
      // локально (не полагаясь на edits после setState — он обновится
      // только на следующий рендер), и используем именно их и для
      // реального применения, и для диффа/отправки на сервер ниже —
      // иначе на сервер мог бы уйти ещё старый, не содержащий черновик.
      if (pendingProductLinks.size > 0) {
        const nextLinks = { ...current.productLinks }
        for (const [k, v] of pendingProductLinks) { if (v == null) delete nextLinks[k]; else nextLinks[k] = v }
        current = { ...current, productLinks: nextLinks }
        updateEdits((e) => ({ ...e, productLinks: nextLinks }))
        setPendingProductLinks(new Map())
      }
      const ok = await pushCatalogDiff(catalogBaseline, current)
      reportOpResult(ok)
      if (ok) { setCatalogBaseline(current); setLastSavedAt(Date.now()) }
      return ok
    } finally {
      setSavingCatalog(false)
    }
  }, [edits, catalogBaseline, reportOpResult, pendingProductLinks, updateEdits])

  const [datasetPartial, setDatasetPartial] = useState<{ skippedItems: number; noDayItems?: number; monthsWithoutDays: string[] } | null>(null)
  const loadSeq = useRef(0) // ответ на устаревший запрос (быстро переключили период) не должен перезаписать свежий
  const allPeriodsRef = useRef(false) // Справочники открыты: вместо открытого месяца грузим закупки всех месяцев
  const [allDataLoaded, setAllPeriodsLoaded] = useState(false) // в провайдере уже закупки ВСЕХ месяцев (Справочники)
  const [allMatchingLoaded, setAllMatchingLoaded] = useState(false) // и матрица «все месяцы» (/api/matching-all)
  const allPeriodsLoaded = allDataLoaded && allMatchingLoaded
  const [allPeriodsMode, setAllPeriodsMode] = useState(false) // провайдер держит (или грузит) закупки всех месяцев — для Справочников
  const periodParsedRef = useRef<Parsed | null>(null) // последний набор по ОТКРЫТОМУ месяцу — возвращаем сразу при выходе из Справочников
  const loadData = useCallback(async (period: string) => {
    const seq = ++loadSeq.current
    const data = allPeriodsRef.current ? await fetchDatasetAll() : await fetchDataset(period)
    if (seq !== loadSeq.current) return
    setDatasetPartial(data?.partial && (data.partial.skippedItems || data.partial.noDayItems) ? data.partial : null)
    if (data && data.restaurants) { const ps = parseDataset(data); if (!allPeriodsRef.current) periodParsedRef.current = ps; setParsed(ps); setBackendOnline(true) }
    else setParsed(parseDataset(bundledDataset(period)))
    setAllPeriodsLoaded(allPeriodsRef.current) // и при ошибке загрузки — иначе Справочники вечно «Загружаю…»
  }, [])
  const setAllPeriods = useCallback((on: boolean) => {
    if (allPeriodsRef.current === on) return
    allPeriodsRef.current = on
    setAllPeriodsMode(on)
    setAllPeriodsLoaded(false)
    setAllMatchingLoaded(false)
    // выходим из Справочников — сразу возвращаем набор по открытому месяцу (иначе остальные страницы на миг покажут данные всех месяцев)
    if (!on && periodParsedRef.current) setParsed(periodParsedRef.current)
    void loadData(periodKeyRef.current)
    void loadMatchingRef.current?.() // в Справочниках — товары и поставщики из всех матриц, вне их — матрица открытого периода
  }, [loadData])
  const loadMatchingRef = useRef<(() => Promise<void>) | null>(null)
  const loadPeriods = useCallback(async () => {
    const list = await fetchPeriods()
    if (list && list.length) { setPeriods(list); setBackendOnline(true) }
    return list
  }, [])
  const reloadStatus = useCallback(async () => {
    const st = await fetchStatus()
    if (st) { setStatus(st); setBackendOnline(true) }
  }, [])
  // /api/sync теперь отвечает сразу, не дожидаясь реального синка (см.
  // комментарий у маршрута в index.js) — реальный ход/результат добираем
  // отсюда опросом /api/status, пока backend-флаг syncing не сбросится.
  // 2с * 90 — около 3 минут, этого достаточно даже полному месяцу у живого
  // iikoServer (внутренний таймаут там 60с на сам отчёт плюс авторизация).
  // null здесь — НЕ "синк завершился без результата", а "за ~3 минуты так и
  // не увидели, что синк закончился" (сам синк может быть жив и дотянуть
  // чуть позже — вызывающая сторона должна считать это неопределённостью,
  // не провалом, и не путать с содержимым st.lastResult от СОВСЕМ другого,
  // более раннего синка).
  // stop() — «Отменить» под «Обновить iiko»: перестаём ждать сразу (null), сервер дозагружает свой месяц сам
  const pollUntilSyncDone = useCallback(async (stop?: () => boolean): Promise<SyncStatus | null> => {
    for (let i = 0; i < 90; i++) {
      if (stop?.()) return null
      const st = await fetchStatus()
      // st === null — разовый сетевой сбой (не "синк закончился") — раньше
      // это обрывало весь опрос и ложно трактовалось как готовый результат.
      // Пробуем ещё раз, не бросая всю трёхминутную попытку из-за одной
      // короткой заминки сети/прокси.
      if (st) {
        setStatus(st); setBackendOnline(true)
        if (!st.syncing) return st
      }
      // ждём 2 с, но «Отменить» прерывает ожидание сразу (проверка каждые 200 мс)
      for (let w = 0; w < 10; w++) { if (stop?.()) return null; await new Promise((r) => setTimeout(r, 200)) }
    }
    return null
  }, [])
  // После загрузки месяца из iiko сервер переносит цвета/заметки/выбор варианта/скрытия со старых ключей строк (кол-во/сумма
  // изменились) на те же позиции (remapRowMarks) — берём с сервера только эти отметки, остальные правки (черновики Справочников) не трогаем
  const reloadMarks = useCallback(async () => {
    const tickAtStart = markTick.current
    const pendingAtStart = Object.keys(markPending.current)
    const data = await fetchEdits().catch(() => null)
    if (!data) return
    const n = normalize(data)
    // отметки, которые ещё не дошли до сервера (запрос в пути или не сохранился — failedMarks), оставляем как на экране
    // + отметки, которые меняли, пока шёл этот запрос (ответ мог прийти со старым состоянием сервера)
    const keep = new Set([...pendingAtStart, ...Object.keys(markPending.current), ...Object.keys(failedMarksRef.current),
      ...Object.keys(markTouched.current).filter((id) => markTouched.current[id] > tickAtStart)])
    setEdits((e) => {
      const merged = (f: 'rowColors' | 'rowComments' | 'hiddenLosses' | 'ambiguousChoices') => {
        const map = { ...((n[f] ?? {}) as Record<string, unknown>) }
        const local = (e[f] ?? {}) as Record<string, unknown>
        for (const id of keep) {
          const [field, key] = id.split('\u0001')
          if (field !== f) continue
          if (key in local) map[key] = local[key]; else delete map[key]
        }
        return map as any
      }
      return { ...e, rowColors: merged('rowColors'), rowComments: merged('rowComments'), ambiguousChoices: merged('ambiguousChoices'), hiddenLosses: merged('hiddenLosses'), markChanges: n.markChanges ?? {} }
    })
  }, [])
  const loadEdits = useCallback(async () => {
    const data = await fetchEdits()
    if (data) {
      const normalized = normalize(data)
      setEdits(normalized); setBackendOnline(true)
      // Это определённо то, что уже подтверждено сервером — baseline
      // для catalogDirty должен сдвинуться сюда же, иначе локальные
      // несохранённые правки (сделанные до перезагрузки страницы и
      // осевшие только в localStorage) выглядели бы "уже сохранёнными".
      setCatalogBaseline(pickCatalog(normalized))
    }
  }, [])
  // Список включённых точек живёт на бэкенде (per-org), а не в коде — см.
  // DEFAULT_RESTAURANT_SCOPE/setRestaurantScope в lib/data.ts. Без бэкенда
  // (демо/офлайн) остаётся дефолтный список как есть, ничего не меняем.
  const loadVenues = useCallback(async () => {
    const v = await fetchVenues()
    if (v) { setRestaurantScope(v.all ? null : v.enabled); setVenuesState(v); setBackendOnline(true) }
  }, [])
  // Матрица — свой источник, свой фетч, не завязан на loadData (закупки), но
  // действует по месяцам (снимки цен), поэтому берётся под выбранный период.
  // null у fetchMatching означает "ещё нет синка с таблицей вообще" — это
  // НЕ ошибка бэкенда, поэтому backendOnline не трогаем.
  // Если включены снимки (MATRIX_SNAPSHOTS, сейчас выключены — см. features.ts), матрица
  // действует по месяцам (resolveMatrixFor на сервере): снимок выбранного месяца, иначе
  // ближайший более ранний; иначе — одна общая матрица.
  const matchingReq = useRef(0)
  // выбранная вручную сохранённая матрица месяца (календарь в шапке Проверки цен). Запоминается ДЛЯ КАЖДОГО МЕСЯЦА в этом браузере
  // (localStorage) — не слетает при переходе на другие страницы, смене месяца туда-обратно и перезагрузке (решение заказчика 13.12.2026)
  const [matrixPick, setMatrixPick] = useState<string | null>(null)
  const matrixPickRef = useRef<string | null>(null)
  const PICKS_KEY = 'pricecheck-matrix-pick'
  const readPicks = (): Record<string, string> => { try { return JSON.parse(localStorage.getItem(PICKS_KEY) || '{}') || {} } catch { return {} } }
  const storePick = (period: string, pick: string | null) => {
    try { const all = readPicks(); if (pick) all[period] = pick; else delete all[period]; localStorage.setItem(PICKS_KEY, JSON.stringify(all)) } catch { /* нет доступа к хранилищу — выбор просто не запомнится */ }
  }
  const applyPickFor = (period: string, pick?: string | null) => {
    const p = pick === undefined ? (readPicks()[period] ?? null) : pick
    if (pick !== undefined) storePick(period, pick)
    matrixPickRef.current = p; setMatrixPick(p)
  }
  const loadMatching = useCallback(async (period?: string) => {
    const id = ++matchingReq.current
    // Справочники (allPeriods) — база для привязок: товары и поставщики из ВСЕХ матриц, в т.ч. зафиксированных за прошлые месяцы
    const m = allPeriodsRef.current ? await fetchMatchingAll() : await fetchMatching(MATRIX_SNAPSHOTS ? (period ?? periodKeyRef.current) : undefined, MATRIX_SNAPSHOTS ? matrixPickRef.current : null)
    if (id !== matchingReq.current) return // пока шёл запрос, выбрали другой период — не затираем его матрицу старым ответом
    // выбранного вручную сохранения больше нет (удалили) — сервер взял матрицу по правилу, сбрасываем выбор
    if (matrixPickRef.current && !allPeriodsRef.current && m && !(m as any).matrixPick) { storePick(period ?? periodKeyRef.current, null); matrixPickRef.current = null; setMatrixPick(null) }
    setBackendMatching(m && m.planPairs ? (m as MatchingTable) : null)
    setAllMatchingLoaded(allPeriodsRef.current)
  }, [])
  loadMatchingRef.current = () => loadMatching()

  // On mount: pull the list of available periods + status + shared
  // corrections from the backend (if present), then the latest period's
  // data — defaults to the newest available period, same as before periods existed.
  // Точки грузим/применяем ДО периодов и данных — иначе parseDataset уже
  // отработает по дефолтному списку точек, и придётся ждать следующего
  // обновления, чтобы увидеть реальный (сохранённый на сервере) список.
  useEffect(() => {
    reloadStatus()
    loadEdits()
    loadVenues().then(() => {
      loadPeriods().then((list) => {
        // по умолчанию — последний МЕСЯЦ («YYYY-MM»); отрезки «с … по …» сами периодом по умолчанию не становятся
        const months = (list ?? []).filter((p) => /^\d{4}-\d{2}$/.test(p.period))
        const initial = (months.length ? months[months.length - 1].period : list && list.length ? list[list.length - 1].period : null) ?? periodKey
        setPeriodKey(initial)
        applyPickFor(initial)
        loadData(initial)
        if (MATRIX_SNAPSHOTS) loadMatching(initial)
      })
    })
    loadMatching() // без ожидания периодов: если они не загрузятся, матрица всё равно придёт
  }, [])

  // Пересинхронизировать матрицу вручную (кнопка в Настройки iiko, после
  // «Обновить сейчас» самой Google-таблицы) — просто перечитывает уже
  // сохранённую бэкендом (единую, без периода) матрицу.
  const refreshMatrix = useCallback(async () => { await loadMatching(periodKeyRef.current); setDataVersion((n) => n + 1) }, [loadMatching])

  // Кнопка «Добавить» у обнаруженной, но пока не включённой точки
  // (Настройки iiko → «Точки сети»). Точка уже есть в данных (iiko прислал
  // закупки под этим Store, backend ничего не фильтрует) — включить это
  // просто снять фильтр по имени и пересчитать текущий период.
  const enableVenueByName = useCallback(async (name: string) => {
    const v = await enableVenue(name)
    if (!v) return
    setRestaurantScope(v.all ? null : v.enabled)
    setVenuesState(v)
    await loadData(periodKeyRef.current)
  }, [loadData])

  // Обратное к enableVenueByName — для точек, которые когда-то включили
  // (обычно самим стартовым DEFAULT_ENABLED_RESTAURANTS), а потом оказалось,
  // что они закрыты/не нужны вообще (как French bar/Камчатка).
  const disableVenueByName = useCallback(async (name: string) => {
    const v = await disableVenue(name)
    if (!v) return
    setRestaurantScope(v.all ? null : v.enabled)
    setVenuesState(v)
    await loadData(periodKeyRef.current)
  }, [loadData])

  const setPeriod = useCallback((period: string, matrix?: string | null) => {
    const changed = period !== periodKeyRef.current
    applyPickFor(period, matrix) // не передали матрицу — берётся запомненная для этого месяца
    periodKeyRef.current = period
    setPeriodKey(period)
    if (changed || matrix === undefined) loadData(period) // сменили только матрицу — закупки те же
    if (MATRIX_SNAPSHOTS) loadMatching(period)
  }, [loadData, loadMatching])

  // «Обновить» одной кнопкой: закупки из iiko за месяц(ы) открытого периода → пересчёт экрана (матрица — «Обновить матрицу» в «Сохранении матрицы»).
  // Ошибка одного шага не останавливает остальные — в итоге перечисляется, что не получилось.
  const [updateStep, setUpdateStep] = useState('')
  const [updateProgress, setUpdateProgress] = useState<{ done: number; total: number; current: string } | null>(null)
  const cancelRef = useRef(false)
  const cancelUpdate = useCallback(() => { cancelRef.current = true; setUpdateStep('Отменяю…') }, [])
  const [dataVersion, setDataVersion] = useState(0)
  const bumpData = useCallback(() => setDataVersion((n) => n + 1), [])
  const updateAll = useCallback(async (city?: string | null, period?: string | null, maxMonths = 4): Promise<{ ok: boolean; message: string }> => {
    setSyncing(true)
    cancelRef.current = false
    const key = period || periodKeyRef.current
    const problems: string[] = []
    const MONTHS_RU = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь']
    const monthName = (m: string) => `${MONTHS_RU[+m.slice(5, 7) - 1]} ${m.slice(0, 4)}`
    let cancelled = false, done = 0, processed = 0 // done — загружено успешно, processed — пройдено месяцев (для полоски)
    try {
      let months: string[] = []
      const range = /^(\d{4})-(\d{2})-\d{2}\.\.(\d{4})-(\d{2})-\d{2}$/.exec(key)
      if (/^\d{4}-\d{2}$/.test(key)) months = [key]
      else if (range) {
        let y = Number(range[1]), m = Number(range[2])
        while ((y < Number(range[3]) || (y === Number(range[3]) && m <= Number(range[4]))) && months.length < maxMonths) {
          months.push(`${y}-${String(m).padStart(2, '0')}`)
          if (++m > 12) { m = 1; y++ }
        }
      }
      if (!months.length) problems.push('закупки: этот период нельзя загрузить из iiko (выберите месяц или даты)')
      if (range && months.length >= maxMonths && (Number(range[3]) * 12 + Number(range[4])) - (Number(range[1]) * 12 + Number(range[2])) >= maxMonths) problems.push(`обновлены только первые ${maxMonths} мес. периода`)
      // много месяцев — сначала свежие: если отменить на середине, последние месяцы уже будут загружены
      if (months.length > 4) months.reverse()
      let stopped = false
      const stop = () => cancelRef.current
      for (const m of months) {
        if (stopped) break
        if (stop()) { cancelled = true; break }
        setUpdateProgress({ done: processed, total: months.length, current: monthName(m) })
        setUpdateStep('') // какой месяц и сколько из скольких — в полоске под кнопкой (UpdateProgress), на кнопке — коротко «Обновляю…»
        let started = await triggerSync(m, city || undefined)
        // кто-то другой уже обновляет — дожидаемся его и запускаем своё (у него мог быть другой город или месяц)
        for (let tries = 0; started.busy && tries < 2; tries++) {
          setUpdateStep('Уже идёт обновление другого пользователя — жду…')
          if ((await pollUntilSyncDone(stop)) === null) { stopped = true; break }
          started = await triggerSync(m, city || undefined)
        }
        if (stopped && stop()) { cancelled = true; break }
        setUpdateStep('') // «жду другого пользователя» больше не актуально — грузится свой месяц
        if (stopped) { problems.push('закупки: чужое обновление идёт дольше обычного — подождите и нажмите снова'); break }
        if (!started.ok) { problems.push(`закупки ${monthName(m)}: ${started.message ?? 'не удалось запустить'}`); processed++; continue }
        const final = await pollUntilSyncDone(stop)
        if (final === null && stop()) { cancelled = true; problems.push(`загрузка отменена: ${monthName(m)} ещё дозагружается на сервере (до пары минут)`); break }
        if (final === null) { problems.push(`закупки ${monthName(m)}: загрузка идёт дольше обычного — она продолжается на сервере, обновите страницу позже`); stopped = true }
        else if (final.lastResult !== 'ok') problems.push(`закупки ${monthName(m)}: ${final.message ?? 'ошибка загрузки'}`)
        else done++
        processed++
        setUpdateProgress({ done: processed, total: months.length, current: monthName(m) })
      }
      if (cancelled && !problems.some((p) => p.startsWith('загрузка отменена'))) problems.push('загрузка отменена')
      if (cancelled) problems.push(`загружено ${done} из ${months.length} мес.`)
      // месяцы пройдены — отменять больше нечего: полоску с «Отменить» убираем до пересчёта экрана
      setUpdateProgress(null)
      if (stopped && !cancelled) throw new Error('остановлено: загрузка закупок ещё идёт')
      setUpdateStep('Пересчитываю…')
      await loadVenues(); await loadPeriods(); await reloadMarks(); await loadData(periodKeyRef.current)
      await loadMatching(periodKeyRef.current)
    } catch (e) {
      problems.push(String((e as Error)?.message || e))
    } finally {
      setSyncing(false); setUpdateStep(''); setUpdateProgress(null); cancelRef.current = false; bumpData()
      // отменили — сервер ещё дозагружает свой месяц: следим за статусом, чтобы кнопка разблокировалась, когда он закончит
      if (cancelled) void pollUntilSyncDone()
    }
    if (cancelled) return { ok: false, message: problems.join('; ') }
    return problems.length ? { ok: false, message: 'Обновлено не полностью: ' + problems.join('; ') } : { ok: true, message: (city ? `${city}: закупки из iiko обновлены` : 'Закупки из iiko обновлены') }
  }, [loadData, loadMatching, loadPeriods, loadVenues, reloadMarks, pollUntilSyncDone, bumpData])

  // одно перечитывание за раз: пачка ответов «данные обновились» (409) или несколько поводов сразу не запускают параллельные загрузки
  // попросили ещё раз, пока шло — после текущего выполняется ещё один проход (текущий мог начаться до новой загрузки)
  const reloadInFlight = useRef<Promise<void> | null>(null)
  const reloadAgain = useRef(false)
  const reloadData = useCallback((): Promise<void> => {
    if (reloadInFlight.current) { reloadAgain.current = true; return reloadInFlight.current }
    const run = (async () => {
      try {
        do {
          reloadAgain.current = false
          try { await loadVenues(); await loadPeriods(); await reloadMarks(); await loadData(periodKeyRef.current); await loadMatching(periodKeyRef.current) } catch { /* сеть моргнула — данные обновятся при следующем действии */ }
          bumpData()
        } while (reloadAgain.current)
      } finally { reloadInFlight.current = null } // сразу после последней проверки — новый запрос запустит новый проход
    })()
    reloadInFlight.current = run
    return run
  }, [loadData, loadMatching, loadPeriods, loadVenues, reloadMarks, bumpData])
  // окно заметки/комментария, чья строка пропала после перечитывания (кол-во/сумма изменились): набранный текст — в жёлтую плашку
  const keepNoteDraft = useCallback((rowKey: string, text: string) => {
    if (!text.trim()) return
    const p = rowKey.split('::')
    const label = `${p[1] ?? ''} · ${p[3] ?? ''}${p[4] ? ` · ${p[4]}` : ''} (заметка: «${text.trim()}»)`
    setStaleMarks((list) => list.includes(label) ? list : [...list, label])
  }, [])
  reloadDataRef.current = reloadData

  // Матрица версионирована по периодам так же, как факты — цены реально
  // отличаются месяц к месяцу, так что план всегда должен браться из
  // матрицы ТОГО ЖЕ периода, что и просматриваемые факты. backendMatching
  // (синк с Google-таблицей) побеждает вшитую bundledMatching, когда для
  // этого периода она реально есть.
  const matching = useMemo(
    () => backendMatching ?? EMPTY_MATCHING,
    [backendMatching],
  )
  // Матрица не привязана к периоду — реально синканная (backendMatching)
  // всегда в ходу, какой бы период ни смотрели. "Устарела" только в одном
  // смысле: с Google-таблицей вообще ещё ни разу не синкались, и показана
  // вшитая демо-матрица вместо реальной.
  const matchingIsStale = !backendMatching
  const ownPrices = Object.keys((backendMatching as any)?.tabSnapshots ?? {}).length
  const matrixPriceLabel = MATRIX_SNAPSHOTS && backendMatching ? ((backendMatching as any).snapshotLabel ?? 'общая матрица') + ((backendMatching as any).fixedCities?.length ? ` (сохранена: ${(backendMatching as any).fixedCities.map((t: string) => t === 'astana' ? 'Астана' : 'Алматы').join(', ')})` : '') + (ownPrices ? ` · у ${ownPrices} ресторан${ownPrices === 1 ? 'а' : 'ов'} свои цены` : '') + ((backendMatching as any).matrixPick ? ' · выбрана вручную' : '') : null
  const manualMode = !!status?.manualLinks
  const rows = useMemo(() => computeRows(parsed.base, edits, matching, parsed.restaurants, manualMode), [parsed, edits, matching, manualMode])
  // Поставщик, которого вручную привязали к матрице (edits.supplierLinks), больше не «новый»
  const suppliers = useMemo(() => {
    const linked = new Set(Object.values(edits.supplierLinks).map((l) => l.rawSupplier))
    // ручной режим: «новый» = нет ручной привязки (автосопоставления больше нет)
    if (manualMode) return parsed.suppliers.map((s) => ({ ...s, isNew: !linked.has(s.name) }))
    return linked.size === 0 ? parsed.suppliers : parsed.suppliers.map((s) => (s.isNew && linked.has(s.name) ? { ...s, isNew: false } : s))
  }, [parsed.suppliers, edits.supplierLinks, manualMode])

  // key = "товар::поставщик" (composed by the caller — DataEditor). Ставит
  // значение или удаляет запись, если очистили поле.
  const renameProduct = useCallback((key: string, name: string) => {
    const v = name.trim()
    updateEdits((e) => {
      const next = { ...e.productRenames }
      if (!v) delete next[key]
      else next[key] = v
      return { ...e, productRenames: next }
    })
    applyEditOp('renameProduct', { original: key, name: v }).then(reportOpResult)
  }, [updateEdits, reportOpResult])

  // rawName = iiko-имя поставщика как есть. Только подпись — не влияет на
  // само сопоставление с матрицей (см. supplierDisplay в computeRows).
  const renameSupplier = useCallback((rawName: string, name: string) => {
    const v = name.trim()
    updateEdits((e) => {
      const next = { ...e.supplierRenames }
      if (!v) delete next[rawName]
      else next[rawName] = v
      return { ...e, supplierRenames: next }
    })
    // Справочники — ручное сохранение по кнопке (см. saveCatalog), сюда
    // больше не шлём сразу.
  }, [updateEdits])

  const setVenue = useCallback((restaurant: string, patch: VenuePatch) => {
    updateEdits((e) => {
      const next = { ...e.venueOverrides }
      const merged = { ...next[restaurant], ...patch }
      const cleaned: VenuePatch = {}
      if (merged.city) cleaned.city = merged.city
      if (merged.brand) cleaned.brand = merged.brand
      if (merged.entity) cleaned.entity = merged.entity
      if (merged.category) cleaned.category = merged.category
      if (merged.alias) cleaned.alias = merged.alias
      if (merged.matrix) cleaned.matrix = merged.matrix
      if (Object.keys(cleaned).length === 0) delete next[restaurant]
      else next[restaurant] = cleaned
      return { ...e, venueOverrides: next }
    })
  }, [updateEdits])

  // «Добавить» — отмечаем, что это реально новый поставщик (не опечатка/дубликат).
  const acknowledgeSupplier = useCallback((rawName: string) => {
    updateEdits((e) => ({ ...e, acknowledgedSuppliers: { ...e.acknowledgedSuppliers, [rawName]: true } }))
  }, [updateEdits])
  const unacknowledgeSupplier = useCallback((rawName: string) => {
    updateEdits((e) => { const n = { ...e.acknowledgedSuppliers }; delete n[rawName]; return { ...e, acknowledgedSuppliers: n } })
  }, [updateEdits])

  // Ручной override того, важна ли фасовка для сопоставления этого товара —
  // null возвращает к автоматике (см. resolveRowPlan/isPackSensitiveProduct).
  const setProductPackOverride = useCallback((product: string, value: boolean | null) => {
    updateEdits((e) => {
      const next = { ...e.productPackOverride }
      if (value === null) delete next[product]
      else next[product] = value
      return { ...e, productPackOverride: next }
    })
    applyEditOp('setProductPackOverride', { product, value }).then(reportOpResult)
  }, [updateEdits, reportOpResult])

  // "Эта фасовка из iiko на самом деле вот эта из матрицы" — key приходит
  // готовым из resolveRowPlan (Row.packFixKey) или из списка в Справочниках.
  // null — снять правку (вернуть автоматическое сопоставление как было).
  const setPackAlias = useCallback((key: string, value: PackAlias | null) => {
    updateEdits((e) => {
      const next = { ...e.packAliases }
      if (value === null) delete next[key]
      else next[key] = value
      return { ...e, packAliases: next }
    })
    applyEditOp('setPackAlias', { key, value }).then(reportOpResult)
  }, [updateEdits, reportOpResult])

  // "Это iiko-название на самом деле вот этот товар из матрицы" — key =
  // "поставщик(канон)::iiko-название" (норм.), см. Edits.productLinks и
  // resolveRowPlan. Назначается либо со стороны строки матрицы (колонка
  // «Название из iiko»), либо со стороны непривязанной закупки (секция
  // «Нет в матрице» — «это на самом деле…») — оба пути пишут в одну и ту
  // же карту. null — снять привязку.
  const setProductLink = useCallback((key: string, value: ProductLink | null) => {
    updateEdits((e) => {
      const next = { ...e.productLinks }
      if (value === null) delete next[key]
      else next[key] = value
      return { ...e, productLinks: next }
    })
  }, [updateEdits])

  const enableManualMode = useCallback(async () => {
    const ok = await setManualLinks(true, 3)
    if (ok) await reloadStatus()
    return ok
  }, [reloadStatus])

  const setSupplierLinks = useCallback((items: { key: string; value: SupplierLink | null }[]) => {
    updateEdits((e) => {
      const next = { ...e.supplierLinks }
      for (const { key, value } of items) { if (value === null) delete next[key]; else next[key] = value }
      return { ...e, supplierLinks: next }
    })
  }, [updateEdits])

  const setProductLinks = useCallback((items: { key: string; value: ProductLink | null }[]) => {
    updateEdits((e) => {
      const next = { ...e.productLinks }
      for (const { key, value } of items) { if (value === null) delete next[key]; else next[key] = value }
      return { ...e, productLinks: next }
    })
  }, [updateEdits])

  // Ручная плановая цена (Справочники → Товары → «План») — key в той же
  // ключевой области, что и matching.planPairsByPack/planPairs (см.
  // resolveRowPlan). null — снять правку, вернуться к цене из матрицы.
  const setPlanOverride = useCallback((key: string, value: number | null) => {
    updateEdits((e) => {
      const next = { ...e.planOverrides }
      if (value === null) delete next[key]
      else next[key] = value
      return { ...e, planOverrides: next }
    })
    applyEditOp('setPlanOverride', { key, value }).then(reportOpResult)
  }, [updateEdits, reportOpResult])

  // Свой комментарий/цвет строки (Проверка цен) — key = buildRowKey(...) из
  // lib/data.ts, не Row.id (тот меняется от парсинга к парсингу).
  const setRowComment = useCallback((key: string, value: string | null) => {
    commitMark('rowComments', key, value?.trim() || null) // только пробелы — это удаление заметки (как на сервере)
  }, [commitMark])
  const setRowColor = useCallback((key: string, value: RowColor | null) => {
    commitMark('rowColors', key, value)
  }, [commitMark])
  // «Проверено»: снять пометку «накладную в iiko поправили» (markChanges) со строки
  // фасовка строки матрицы (поле «Фасовка» в Справочниках): сохраняется сразу, на расчёт не влияет
  const setRowPack = useCallback((key: string, value: string) => {
    const v = value.trim()
    setEdits((e) => { const m = { ...(e.rowPacks ?? {}) }; if (v) m[key] = v; else delete m[key]; return { ...e, rowPacks: m } })
    applyEditOp('setRowPack', { key, value: v }).then(reportOpResult)
  }, [reportOpResult])
  const ackMarkChange = useCallback((key: string) => {
    setEdits((e) => { const m = { ...(e.markChanges ?? {}) }; delete m[key]; return { ...e, markChanges: m } })
    applyEditOp('ackMarkChange', { key }).then(reportOpResult)
  }, [reportOpResult])
  const setHiddenLoss = useCallback((key: string, hidden: boolean) => {
    commitMark('hiddenLosses', key, hidden ? true : null)
  }, [commitMark])
  const setAmbiguousChoice = useCallback((key: string, value: AmbiguousVariant | null) => {
    commitMark('ambiguousChoices', key, value)
  }, [commitMark])

  const reset = useCallback(() => {
    updateEdits(() => EMPTY_EDITS)
    applyEditOp('reset').then(reportOpResult)
  }, [updateEdits, reportOpResult])
  const replaceAll = useCallback((e: Edits) => {
    const next: Edits = {
      productRenames: e.productRenames ?? {},
      supplierRenames: e.supplierRenames ?? {},
      acknowledgedSuppliers: e.acknowledgedSuppliers ?? {},
      productPackOverride: e.productPackOverride ?? {},
      packAliases: e.packAliases ?? {},
      productLinks: e.productLinks ?? {},
      supplierLinks: e.supplierLinks ?? {},
      planOverrides: e.planOverrides ?? {},
      venueOverrides: e.venueOverrides ?? {},
      newVenues: e.newVenues ?? {},
      rowComments: e.rowComments ?? {},
      rowColors: e.rowColors ?? {},
      hiddenLosses: e.hiddenLosses ?? {},
      rowPacks: e.rowPacks ?? {},
      ambiguousChoices: e.ambiguousChoices ?? {},
    }
    updateEdits(() => next)
    saveEdits(next).then(reportOpResult) // whole-blob PUT — Импорт is an explicit, deliberate replace-everything action
  }, [updateEdits, reportOpResult])

  const editCount =
    Object.keys(edits.productRenames).length +
    Object.keys(edits.supplierRenames).length +
    Object.keys(edits.acknowledgedSuppliers).length +
    Object.keys(edits.productPackOverride).length +
    Object.keys(edits.packAliases).length +
    Object.keys(edits.productLinks).length +
    Object.keys(edits.supplierLinks).length +
    Object.keys(edits.planOverrides).length +
    Object.keys(edits.venueOverrides).length +
    Object.keys(edits.newVenues).length +
    Object.keys(edits.rowComments).length +
    Object.keys(edits.rowColors).length +
    Object.keys(edits.ambiguousChoices).length

  const restaurants = useMemo(
    () => applyVenueOverrides(parsed.restaurants, edits.venueOverrides),
    [parsed.restaurants, edits.venueOverrides],
  )

  const aliasByName = useMemo(() => new Map(restaurants.filter((r) => r.alias || r.matrix).map((r) => [r.name, (r.alias || r.matrix) as string])), [restaurants])
  const venueLabel = useCallback((name: string) => aliasByName.get(name) ?? name, [aliasByName])

  const value: Ctx = {
    edits, rows, rawBase: parsed.base, editCount,
    period: parsed.period, periodKey, periods, setPeriod, matrixPick, matching, matchingIsStale, matrixPriceLabel, city: parsed.city, category: parsed.category,
    restaurants, suppliers, setAllPeriods, allPeriodsLoaded, allPeriodsMode, products: parsed.products,
    backendOnline, datasetPartial, status, syncing: syncing || !!status?.syncing, updateAll, updateStep, updateProgress, cancelUpdate, dataVersion, reloadData, reloadStatus,
    venues, enableVenueByName, disableVenueByName, refreshMatrix,
    renameProduct, renameSupplier, setVenue,
    venueLabel,
    acknowledgeSupplier, unacknowledgeSupplier, setProductPackOverride, setPackAlias, setProductLink, setProductLinks, setSupplierLinks, manualMode, enableManualMode, pendingProductLinks, stageProductLink, setPlanOverride, setRowComment, setRowColor, setHiddenLoss, ackMarkChange, setRowPack, setAmbiguousChoice,
    reset, replaceAll, undo, canUndo,
    saveError, dismissSaveError, keepNoteDraft, failedMarksText, retryFailedMarks, dismissFailedMarks, staleMarksText, dismissStaleMarks,
    catalogDirty, catalogChanges, savingCatalog, saveCatalog, revertCatalog, revertAllCatalog, lastSavedAt,
  }
  return <EditsContext.Provider value={value}>{children}</EditsContext.Provider>
}

export function useEdits() {
  const c = useContext(EditsContext)
  if (!c) throw new Error('useEdits must be used within EditsProvider')
  return c
}
