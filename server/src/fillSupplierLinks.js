// Одноразово (3 декабря 2026, решение заказчика): записать привязки «компания из iiko → поставщик матрицы», которые называет
// сама матрица (колонка D «Названия компаний как в iiko»), для компаний, реально покупавшихся в точке. Дальше привязки —
// только вручную в Справочниках (кнопки нет). Правила — как у бывшей кнопки «Подставить компании из матрицы»:
//  1) запись колонки D этой же точки (supplierAlias['точка::компания'] общей матрицы; есть запись — решает только она);
//  2) нет записи точки — та же компания в колонке D других вкладок, если по всей матрице она указывает ровно на одного
//     поставщика и он есть в матрице этой точки (supplierOrder).
// Действующие привязки не трогаем; «мёртвые» (поставщика нет в матрице точки) заменяем. По товарам не угадываем.
import { join } from 'node:path'
import { getMatrix, getSettings, saveSettings, listDatasetPeriods, getDataset, dataDirPath, getEnabledRestaurants, unionAllMatrices } from './store.js'
import * as editsDb from './editsDb.js'
import { MONTH_RE } from './period.js'

const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase()

export function planSupplierLinks(orgId) {
  const m = getMatrix(orgId)
  if (!m?.supplierAlias || !m?.supplierOrder) return null
  const edits = editsDb.getEditsForOrg(orgId)
  const restNorm = (name) => norm(edits.venueOverrides?.[name]?.matrix || name)
  const disp = new Map()
  for (const v of Object.values(m.supplierAlias)) disp.set(norm(v), v)
  const inMatrix = new Map()
  for (const k of Object.keys(m.supplierOrder)) {
    const [r, c] = k.split('::')
    if (!inMatrix.has(r)) inMatrix.set(r, new Set())
    inMatrix.get(r).add(c)
  }
  const net = new Map()
  for (const [k, v] of Object.entries(m.supplierAlias)) {
    const raw = k.split('::').slice(1).join('::')
    if (raw === norm(v)) continue
    if (!net.has(raw)) net.set(raw, new Set())
    net.get(raw).add(norm(v))
  }
  const current = new Map()
  for (const l of Object.values(edits.supplierLinks || {})) {
    if (!l) continue
    const k = `${restNorm(l.restaurant)}::${norm(l.rawSupplier)}`
    current.set(k, [...(current.get(k) ?? []), l])
  }
  // закупки всех загруженных месяцев: точка → компании (только включённые точки — как их видит «Проверка цен»)
  const enabled = new Set((getEnabledRestaurants(orgId) ?? []).map(norm))
  const bought = new Map()
  for (const { period } of listDatasetPeriods(orgId)) {
    if (!MONTH_RE.test(period)) continue
    for (const r of getDataset(orgId, period)?.restaurants ?? []) {
      if (!enabled.has(norm(r.name))) continue // getEnabledRestaurants уже отдаёт все точки, если список не настраивали
      for (const it of r.items ?? []) {
        if (!it?.s || it.v) continue // овощи/фрукты — только для «Динамики цен»
        const key = `${restNorm(r.name)}::${norm(it.s)}`
        if (!bought.has(key)) bought.set(key, { restaurant: r.name, raw: it.s })
      }
    }
  }
  const items = []
  const stats = { byPoint: 0, byNet: 0, fixed: 0 }
  for (const [key, b] of bought) {
    const R = key.split('::')[0]
    const here = inMatrix.get(R)
    if (!here) continue
    let canon = null, fromPoint = false
    const d = m.supplierAlias[key]
    if (d) { if (here.has(norm(d))) { canon = norm(d); fromPoint = true } }
    else {
      const c = [...(net.get(norm(b.raw)) ?? [])]
      if (c.length === 1 && here.has(c[0])) canon = c[0]
    }
    if (!canon) continue
    const cur = current.get(key) ?? []
    if (cur.some((l) => here.has(norm(l.canon)))) continue
    for (const [k, l] of Object.entries(edits.supplierLinks || {})) if (l && k !== key && restNorm(l.restaurant) === R && norm(l.rawSupplier) === norm(b.raw)) items.push({ key: k, value: null })
    items.push({ key, value: { restaurant: b.restaurant, rawSupplier: b.raw, canon: disp.get(canon) ?? canon } })
    if (cur.length) stats.fixed++; else if (fromPoint) stats.byPoint++; else stats.byNet++
  }
  return { items, stats }
}

/** Один раз на организацию (флаг supplierLinksFromMatrix). Нет матрицы или закупок — флаг не ставим, попробуем при следующем запуске. */
export function fillSupplierLinksOnce(orgId) {
  const settings = getSettings(orgId)
  if (settings.supplierLinksFromMatrix || settings.provider === 'mock') return null
  if (!listDatasetPeriods(orgId).some((p) => MONTH_RE.test(p.period))) return null
  if (!(getEnabledRestaurants(orgId) ?? []).length) return null // все точки выключены — не тратим разовое заполнение, попробуем позже
  const plan = planSupplierLinks(orgId)
  if (!plan) return null
  if (plan.items.length) {
    editsDb.backupDbTo(join(dataDirPath(), `edits-before-supplier-fill-${new Date().toISOString().replace(/[:.]/g, '-')}.db`))
    editsDb.setSupplierLinks(orgId, plan.items)
  }
  saveSettings(orgId, { supplierLinksFromMatrix: true })
  return plan.stats
}

// Одноразово (3 декабря 2026, решение заказчика «записать все ягоды»): замороженные ягоды и пюре приходят из iiko одним названием
// («Ягода с/м в асс», «Пюре в асс»), а какая именно ягода — в фасовке («клюква», «1*ананас»). В матрице такие строки уже записаны так
// же (колонка E + F), но в ручном режиме без привязки закупка к ним не цепляется, а привязки ставились только на то, что уже покупали.
// Записываем привязку на КАЖДУЮ такую строку матрицы: ключ «точка::поставщик::название::фасовка» → эта же строка (с фасовкой — иначе
// все ягоды поставщика легли бы под один ключ). Уже существующие ключи (в т.ч. отвязки) не трогаем.
const ASSORTMENT_NAMES = new Set(['ягода с/м в асс', 'пюре в асс'])

export function planBerryLinks(orgId) {
  const base = getMatrix(orgId)
  if (!base?.planPairsByPack) return null
  // общая матрица + все сохранённые матрицы месяцев: строка, оставшаяся только в сохранённом месяце, тоже получает привязку
  const union = unionAllMatricesSafe(orgId)
  const all = union ? [base, union] : [base]
  const edits = editsDb.getEditsForOrg(orgId)
  // только включённые точки (служебные листы таблицы к ним не относятся); вкладка точки — «Вкладка матрицы» или её название
  const venueByTab = new Map()
  for (const v of getEnabledRestaurants(orgId) ?? []) venueByTab.set(norm(edits.venueOverrides?.[v]?.matrix || v), v)
  const disp = new Map()
  for (const m of all) for (const v of Object.values(m.supplierAlias ?? {})) disp.set(norm(v), v)
  // как iiko пишет название (регистр) — берём из уже записанных привязок, иначе с заглавной
  const rawDisplay = new Map()
  for (const l of Object.values(edits.productLinks || {})) if (l?.rawProduct && ASSORTMENT_NAMES.has(norm(l.rawProduct))) rawDisplay.set(norm(l.rawProduct), l.rawProduct)
  const items = []
  const seen = new Set()
  const counts = {}
  let candidates = 0
  for (const m of all) {
    for (const k of [...Object.keys(m.planPairsByPack ?? {}), ...Object.keys(m.noPriceExact ?? {})]) {
      const [r, s, seg, pack] = k.split('::')
      if (!pack || !ASSORTMENT_NAMES.has(seg) || m.noIikoName?.[k] || seen.has(k)) continue
      seen.add(k)
      const venue = venueByTab.get(r)
      if (!venue) continue
      candidates++
      // уже есть привязка с этой фасовкой — не трогаем; «плоская» (без фасовки) на это название — тоже, если это отвязка или привязка
      // к ДРУГОМУ товару (её ставил человек); плоская на то же название (так их записала заморозка связей) не мешает
      const flat = edits.productLinks?.[`${r}::${s}::${seg}::`]
      if (edits.productLinks?.[k] || (flat && norm(flat.targetProduct) !== seg)) continue
      const raw = rawDisplay.get(seg) ?? seg.charAt(0).toUpperCase() + seg.slice(1)
      items.push({ key: k, value: { targetProduct: seg, supplier: disp.get(s) ?? s, rawProduct: raw, pack, restaurant: venue } })
      counts[seg] = (counts[seg] ?? 0) + 1
    }
  }
  return { items, counts, candidates }
}

function unionAllMatricesSafe(orgId) {
  try { return unionAllMatrices(orgId) } catch { return null }
}

export function fillBerryLinksOnce(orgId) {
  const settings = getSettings(orgId)
  if (settings.berryLinksFromMatrix || settings.provider === 'mock') return null
  // ключи v2 (без фасовки в ключе) — так записывать нельзя; матрица без ягод/пюре (ещё не обновляли) — попробуем при следующем запуске
  if (settings.matrixKeysV2) return null
  const plan = planBerryLinks(orgId)
  if (!plan || !plan.candidates) return null
  if (plan.items.length) {
    editsDb.backupDbTo(join(dataDirPath(), `edits-before-berry-fill-${new Date().toISOString().replace(/[:.]/g, '-')}.db`))
    editsDb.setProductLinks(orgId, plan.items)
  }
  saveSettings(orgId, { berryLinksFromMatrix: true })
  return plan.counts
}
