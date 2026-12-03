// Одноразово (3 декабря 2026, решение заказчика): записать привязки «компания из iiko → поставщик матрицы», которые называет
// сама матрица (колонка D «Названия компаний как в iiko»), для компаний, реально покупавшихся в точке. Дальше привязки —
// только вручную в Справочниках (кнопки нет). Правила — как у бывшей кнопки «Подставить компании из матрицы»:
//  1) запись колонки D этой же точки (supplierAlias['точка::компания'] общей матрицы; есть запись — решает только она);
//  2) нет записи точки — та же компания в колонке D других вкладок, если по всей матрице она указывает ровно на одного
//     поставщика и он есть в матрице этой точки (supplierOrder).
// Действующие привязки не трогаем; «мёртвые» (поставщика нет в матрице точки) заменяем. По товарам не угадываем.
import { join } from 'node:path'
import { getMatrix, getSettings, saveSettings, listDatasetPeriods, getDataset, dataDirPath, getEnabledRestaurants } from './store.js'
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
      if (enabled.size && !enabled.has(norm(r.name))) continue
      for (const it of r.items ?? []) {
        if (!it?.s) continue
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
  const plan = planSupplierLinks(orgId)
  if (!plan) return null
  if (plan.items.length) {
    editsDb.backupDbTo(join(dataDirPath(), `edits-before-supplier-fill-${new Date().toISOString().replace(/[:.]/g, '-')}.db`))
    editsDb.setSupplierLinks(orgId, plan.items)
  }
  saveSettings(orgId, { supplierLinksFromMatrix: true })
  return plan.stats
}
