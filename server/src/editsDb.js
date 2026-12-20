import { DatabaseSync } from 'node:sqlite'
import { existsSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DATA_DIR = process.env.DATA_DIR || join(__dirname, '..', 'data')

// Built into Node itself (22.5+) — no native module to compile, so no
// build toolchain (python3/make/g++) needed in the Docker image at all.
const db = new DatabaseSync(join(DATA_DIR, 'edits.db'))
db.exec('PRAGMA journal_mode = WAL')

/** better-sqlite3 had db.transaction(fn); node:sqlite doesn't — same shape by hand. */
function tx(fn) {
  db.exec('BEGIN')
  try { fn(); db.exec('COMMIT') }
  catch (err) { db.exec('ROLLBACK'); throw err }
}

// Миграция: plan_overrides раньше была (org_id, product, plan) — ключ по
// одному названию товара, без ресторана/поставщика/фасовки (см. git-историю
// commit 00dac7c). Переехала на (org_id, key, price), где key — составной
// "ресторан::поставщик::товар[::фасовка]", как и везде в матрице. На базах,
// где таблица создалась ДО этого переезда, CREATE TABLE IF NOT EXISTS ниже
// её не трогает — столбца "key" там просто нет, и любой SELECT/INSERT с ним
// падает с "no such column: key" (ровно так и падал экспорт/сброс на проде).
// Старые строки (bare product-ключ) несовместимы с новым форматом по смыслу,
// переносить их некуда — пересоздаём таблицу пустой.
{
  const cols = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='plan_overrides'").get()
    ? db.prepare('PRAGMA table_info(plan_overrides)').all().map((c) => c.name)
    : null
  if (cols && !cols.includes('key')) db.exec('DROP TABLE plan_overrides')
}

db.exec(`
  CREATE TABLE IF NOT EXISTS product_renames  (org_id TEXT NOT NULL, original TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (org_id, original));
  CREATE TABLE IF NOT EXISTS supplier_renames (org_id TEXT NOT NULL, original TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (org_id, original));
  CREATE TABLE IF NOT EXISTS venue_overrides  (org_id TEXT NOT NULL, restaurant TEXT NOT NULL, city TEXT, brand TEXT, entity TEXT, category TEXT, PRIMARY KEY (org_id, restaurant));
  CREATE TABLE IF NOT EXISTS new_venues       (org_id TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (org_id, name));
  CREATE TABLE IF NOT EXISTS acknowledged_suppliers (org_id TEXT NOT NULL, raw_name TEXT NOT NULL, PRIMARY KEY (org_id, raw_name));
  CREATE TABLE IF NOT EXISTS product_pack_override (org_id TEXT NOT NULL, product TEXT NOT NULL, pack_matters INTEGER NOT NULL, PRIMARY KEY (org_id, product));
  CREATE TABLE IF NOT EXISTS pack_aliases     (org_id TEXT NOT NULL, key TEXT NOT NULL, target_pack TEXT NOT NULL, supplier TEXT NOT NULL, product TEXT NOT NULL, raw_pack TEXT NOT NULL, PRIMARY KEY (org_id, key));
  CREATE TABLE IF NOT EXISTS product_links    (org_id TEXT NOT NULL, key TEXT NOT NULL, target_product TEXT NOT NULL, supplier TEXT NOT NULL, raw_product TEXT NOT NULL, pack TEXT NOT NULL DEFAULT '', PRIMARY KEY (org_id, key));
  CREATE TABLE IF NOT EXISTS supplier_links   (org_id TEXT NOT NULL, key TEXT NOT NULL, restaurant TEXT NOT NULL, raw_supplier TEXT NOT NULL, canon TEXT NOT NULL, PRIMARY KEY (org_id, key));
  CREATE TABLE IF NOT EXISTS plan_overrides    (org_id TEXT NOT NULL, key TEXT NOT NULL, price REAL NOT NULL, PRIMARY KEY (org_id, key));
  CREATE TABLE IF NOT EXISTS row_comments      (org_id TEXT NOT NULL, key TEXT NOT NULL, text TEXT NOT NULL, PRIMARY KEY (org_id, key));
  CREATE TABLE IF NOT EXISTS row_colors        (org_id TEXT NOT NULL, key TEXT NOT NULL, color TEXT NOT NULL, PRIMARY KEY (org_id, key));
  CREATE TABLE IF NOT EXISTS ambiguous_choices (org_id TEXT NOT NULL, key TEXT NOT NULL, price REAL NOT NULL, label TEXT, PRIMARY KEY (org_id, key));
  CREATE TABLE IF NOT EXISTS hidden_losses     (org_id TEXT NOT NULL, key TEXT NOT NULL, PRIMARY KEY (org_id, key));
  CREATE TABLE IF NOT EXISTS row_packs         (org_id TEXT NOT NULL, key TEXT NOT NULL, pack TEXT NOT NULL, PRIMARY KEY (org_id, key));
  CREATE TABLE IF NOT EXISTS mark_changes      (org_id TEXT NOT NULL, key TEXT NOT NULL, old_key TEXT NOT NULL, ts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (org_id, key));
`)
// Время записи отметки строки (18.12.2026): при повторной загрузке месяца у позиции бывает несколько старых ключей — переносится
// последняя по времени (rowid не годится: ON CONFLICT DO UPDATE его не меняет). Старые записи — 0.
for (const t of ['row_comments', 'row_colors', 'ambiguous_choices', 'hidden_losses']) {
  if (!db.prepare(`PRAGMA table_info(${t})`).all().some((c) => c.name === 'ts')) db.exec(`ALTER TABLE ${t} ADD COLUMN ts INTEGER NOT NULL DEFAULT 0`)
}
// Миграция: product_links изначально была без pack (ключ привязки стал
// учитывать фасовку позже) — на уже существующих базах столбца может не
// быть; ALTER падает, если он уже есть, это и есть проверка "уже сделано".
try { db.exec("ALTER TABLE product_links ADD COLUMN pack TEXT NOT NULL DEFAULT ''") } catch { /* столбец уже есть */ }
// Своё название точки (только для этого приложения; iiko-название остаётся ключом).
try { db.exec('ALTER TABLE venue_overrides ADD COLUMN alias TEXT') } catch { /* столбец уже есть */ }
// Вкладка матрицы, к которой привязана точка из iiko (основное название вкладки); пусто — по совпадению названий.
try { db.exec('ALTER TABLE venue_overrides ADD COLUMN matrix TEXT') } catch { /* столбец уже есть */ }
// Миграция: привязка товара стала учитывать ресторан (ключ теперь
// "ресторан::поставщик::товар::фасовка") — на уже существующих базах
// столбца может не быть. Старые строки (без ресторана в ключе) после
// этого просто не найдутся новым ключом при сопоставлении — не опасно,
// максимум придётся привязать заново, зато не утекут в другой ресторан.
try { db.exec("ALTER TABLE product_links ADD COLUMN restaurant TEXT NOT NULL DEFAULT ''") } catch { /* столбец уже есть */ }

// Журнал действий («кто что сделал»): пишется всегда, стирать из программы нельзя; сброс правок и «стереть всё» его НЕ трогают
// (поэтому таблицы нет в TABLES). Хранится по организациям; в копию организации попадает вместе с остальным (есть org_id).
db.exec(`CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, org_id TEXT NOT NULL, ts TEXT NOT NULL, user_id TEXT, email TEXT,
  category TEXT NOT NULL, action TEXT NOT NULL, details TEXT NOT NULL DEFAULT '', search TEXT NOT NULL DEFAULT ''
)`)
db.exec('CREATE INDEX IF NOT EXISTS audit_log_org ON audit_log (org_id, id)')

const TABLES = ['product_renames', 'supplier_renames', 'venue_overrides', 'new_venues', 'acknowledged_suppliers', 'product_pack_override', 'pack_aliases', 'product_links', 'supplier_links', 'plan_overrides', 'row_comments', 'row_colors', 'ambiguous_choices', 'hidden_losses', 'row_packs']

/* ---------- reads: assemble the full Edits object a client expects ---------- */

export function getEditsForOrg(orgId) {
  migrateLegacyJsonIfNeeded(orgId)
  return readEdits(db, orgId)
}

/** Правки организации из ЛЮБОЙ базы правок (например, из файла edits.db внутри restore.tar). */
export function readEditsFromFile(path, orgId) {
  const d = new DatabaseSync(String(path))
  try {
    // копия могла быть снята на старой версии схемы — добавляем недостающие столбцы так же, как для живой базы
    for (const sql of ["ALTER TABLE product_links ADD COLUMN pack TEXT NOT NULL DEFAULT ''", 'ALTER TABLE venue_overrides ADD COLUMN alias TEXT', 'ALTER TABLE venue_overrides ADD COLUMN matrix TEXT', "ALTER TABLE product_links ADD COLUMN restaurant TEXT NOT NULL DEFAULT ''"]) {
      try { d.exec(sql) } catch { /* столбец уже есть или таблицы нет */ }
    }
    return readEdits(d, orgId, true)
  } finally { d.close() }
}

function readEdits(db, orgId, withTs = false) {
  const productRenames = Object.fromEntries(
    db.prepare('SELECT original, name FROM product_renames WHERE org_id=?').all(orgId).map((r) => [r.original, r.name]))
  const supplierRenames = Object.fromEntries(
    db.prepare('SELECT original, name FROM supplier_renames WHERE org_id=?').all(orgId).map((r) => [r.original, r.name]))
  const venueOverrides = Object.fromEntries(
    db.prepare('SELECT restaurant, city, brand, entity, category, alias, matrix FROM venue_overrides WHERE org_id=?').all(orgId).map((r) => {
      const patch = {}
      if (r.city) patch.city = r.city
      if (r.brand) patch.brand = r.brand
      if (r.entity) patch.entity = r.entity
      if (r.category) patch.category = r.category
      if (r.alias) patch.alias = r.alias
      if (r.matrix) patch.matrix = r.matrix
      return [r.restaurant, patch]
    }))
  const newVenues = Object.fromEntries(
    db.prepare('SELECT name FROM new_venues WHERE org_id=?').all(orgId).map((r) => [r.name, true]))
  const acknowledgedSuppliers = Object.fromEntries(
    db.prepare('SELECT raw_name FROM acknowledged_suppliers WHERE org_id=?').all(orgId).map((r) => [r.raw_name, true]))
  const productPackOverride = Object.fromEntries(
    db.prepare('SELECT product, pack_matters FROM product_pack_override WHERE org_id=?').all(orgId).map((r) => [r.product, !!r.pack_matters]))
  const packAliases = Object.fromEntries(
    db.prepare('SELECT key, target_pack, supplier, product, raw_pack FROM pack_aliases WHERE org_id=?').all(orgId)
      .map((r) => [r.key, { targetPack: r.target_pack, supplier: r.supplier, product: r.product, rawPack: r.raw_pack }]))
  const productLinks = Object.fromEntries(
    db.prepare('SELECT key, target_product, supplier, raw_product, pack, restaurant FROM product_links WHERE org_id=?').all(orgId)
      .map((r) => [r.key, { targetProduct: r.target_product, supplier: r.supplier, rawProduct: r.raw_product, pack: r.pack || '', restaurant: r.restaurant || '' }]))
  const supplierLinks = Object.fromEntries(
    db.prepare('SELECT key, restaurant, raw_supplier, canon FROM supplier_links WHERE org_id=?').all(orgId)
      .map((r) => [r.key, { restaurant: r.restaurant, rawSupplier: r.raw_supplier, canon: r.canon }]))
  const planOverrides = Object.fromEntries(
    db.prepare('SELECT key, price FROM plan_overrides WHERE org_id=?').all(orgId).map((r) => [r.key, r.price]))
  const rowComments = Object.fromEntries(
    db.prepare('SELECT key, text FROM row_comments WHERE org_id=? ORDER BY rowid').all(orgId).map((r) => [r.key, r.text]))
  const rowColors = Object.fromEntries(
    db.prepare('SELECT key, color FROM row_colors WHERE org_id=? ORDER BY rowid').all(orgId).map((r) => [r.key, r.color]))
  const ambiguousChoices = Object.fromEntries(
    db.prepare('SELECT key, price, label FROM ambiguous_choices WHERE org_id=? ORDER BY rowid').all(orgId).map((r) => [r.key, { price: r.price, label: r.label ?? null }]))
  // таблицы может не быть в старой копии базы (restore.tar до 17.12.2026) — тогда скрытых нет
  let hiddenLosses = {}
  try { hiddenLosses = Object.fromEntries(db.prepare('SELECT key FROM hidden_losses WHERE org_id=? ORDER BY rowid').all(orgId).map((r) => [r.key, true])) } catch { /* нет таблицы */ }
  // 20.12.2026: отметку перенесли на позицию с другими кол-вом/суммой (накладную в iiko поправили) — «перепроверьте» (новый ключ → старый)
  let markChanges = {}
  try { markChanges = Object.fromEntries(db.prepare('SELECT key, old_key FROM mark_changes WHERE org_id=?').all(orgId).map((r) => [r.key, r.old_key])) } catch { /* нет таблицы */ }
  // 20.12.2026: фасовка — просто поле у строки матрицы (ключ «точка::поставщик::название»), ни на что не влияет; старые копии без таблицы — пусто
  let rowPacks = {}
  try { rowPacks = Object.fromEntries(db.prepare('SELECT key, pack FROM row_packs WHERE org_id=? ORDER BY rowid').all(orgId).map((r) => [r.key, r.pack])) } catch { /* нет таблицы */ }
  const out = { rowPacks, productRenames, supplierRenames, venueOverrides, newVenues, acknowledgedSuppliers, productPackOverride, packAliases, productLinks, supplierLinks, planOverrides, rowComments, rowColors, ambiguousChoices, hiddenLosses, markChanges }
  // для восстановления из копии — время записи отметок (иначе после восстановления все отметки «одного возраста» и перенос выбрал бы
  // не последнюю); в старых копиях колонки ts нет — тогда без времени
  if (withTs) {
    const markTs = {}
    for (const [field, table] of [['rowColors', 'row_colors'], ['rowComments', 'row_comments'], ['hiddenLosses', 'hidden_losses'], ['ambiguousChoices', 'ambiguous_choices']]) {
      try { markTs[field] = Object.fromEntries(db.prepare(`SELECT key, ts FROM ${table} WHERE org_id=?`).all(orgId).map((r) => [r.key, Number(r.ts) || 0])) } catch { markTs[field] = {} }
    }
    out.markTs = markTs
  }
  return out
}

function hasAnyRows(orgId) {
  return TABLES.some((t) => db.prepare(`SELECT 1 FROM ${t} WHERE org_id=? LIMIT 1`).get(orgId))
}

/**
 * One-time upgrade path: orgs created before this SQLite migration kept
 * their edits in a single edits.json blob (DATA_DIR/orgs/<id>/edits.json).
 * If the DB is still empty for this org and that file exists, import it once.
 */
function migrateLegacyJsonIfNeeded(orgId) {
  // existsSync — один дешёвый syscall; hasAnyRows — до 11 SELECT-запросов
  // (по одному на таблицу). Проверяем дешёвое первым: для организации без
  // legacy-файла (все, кроме совсем старых) это каждый раз пропускает все
  // 11 запросов вместо того, чтобы гонять их на КАЖДЫЙ вызов getEditsForOrg
  // (а это GET /api/edits и /api/org-data/export) до конца жизни организации.
  const legacyPath = join(DATA_DIR, 'orgs', orgId, 'edits.json')
  if (!existsSync(legacyPath)) return
  if (hasAnyRows(orgId)) return
  try {
    const legacy = JSON.parse(readFileSync(legacyPath, 'utf8'))
    if (legacy && typeof legacy === 'object') replaceAllEdits(orgId, legacy)
  } catch { /* corrupt or unreadable — leave the org starting empty */ }
}

/* ---------- writes: one targeted operation per call — safe under concurrent editors ---------- */

// Every op below is reachable straight from an authenticated user's request
// body (see EDIT_OPS in index.js) — a required string key arriving as
// undefined/null/a number used to hit SQLite's bind check directly ("cannot
// be bound to SQLite parameter") and blow up as a 500 instead of just being
// ignored. Coerce-and-no-op on empty, same as the existing v/name handling
// below, so a malformed payload never corrupts data or crashes the request.
const str = (x) => String(x ?? '').trim()

export function renameProduct(orgId, original, name) {
  const orig = str(original)
  if (!orig) return
  const v = String(name || '').trim()
  if (!v || v === orig) db.prepare('DELETE FROM product_renames WHERE org_id=? AND original=?').run(orgId, orig)
  else db.prepare('INSERT INTO product_renames (org_id, original, name) VALUES (?,?,?) ON CONFLICT(org_id, original) DO UPDATE SET name=excluded.name').run(orgId, orig, v)
}

export function renameSupplier(orgId, original, name) {
  const orig = str(original)
  if (!orig) return
  const v = String(name || '').trim()
  if (!v || v === orig) db.prepare('DELETE FROM supplier_renames WHERE org_id=? AND original=?').run(orgId, orig)
  else db.prepare('INSERT INTO supplier_renames (org_id, original, name) VALUES (?,?,?) ON CONFLICT(org_id, original) DO UPDATE SET name=excluded.name').run(orgId, orig, v)
}

export function setVenue(orgId, restaurant, patch) {
  const r = str(restaurant)
  if (!r) return
  const p = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {}
  const row = db.prepare('SELECT city, brand, entity, category, alias, matrix FROM venue_overrides WHERE org_id=? AND restaurant=?').get(orgId, r) || {}
  const merged = { ...row, ...p }
  const city = merged.city || null, brand = merged.brand || null, entity = merged.entity || null, category = merged.category || null
  const alias = typeof merged.alias === 'string' ? merged.alias.trim().slice(0, 100) || null : null
  const matrix = typeof merged.matrix === 'string' ? merged.matrix.trim().slice(0, 100) || null : null
  if (!city && !brand && !entity && !category && !alias && !matrix) db.prepare('DELETE FROM venue_overrides WHERE org_id=? AND restaurant=?').run(orgId, r)
  else db.prepare(`
    INSERT INTO venue_overrides (org_id, restaurant, city, brand, entity, category, alias, matrix) VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(org_id, restaurant) DO UPDATE SET city=excluded.city, brand=excluded.brand, entity=excluded.entity, category=excluded.category, alias=excluded.alias, matrix=excluded.matrix
  `).run(orgId, r, city, brand, entity, category, alias, matrix)
}

export function clearVenue(orgId, restaurant) {
  const r = str(restaurant)
  if (!r) return
  db.prepare('DELETE FROM venue_overrides WHERE org_id=? AND restaurant=?').run(orgId, r)
}

export function addVenue(orgId, name, patch) {
  const v = String(name || '').trim()
  if (!v) return
  db.prepare('INSERT OR IGNORE INTO new_venues (org_id, name) VALUES (?,?)').run(orgId, v)
  if (patch) setVenue(orgId, v, patch)
}

export function removeVenue(orgId, name) {
  const n = str(name)
  if (!n) return
  tx(() => {
    db.prepare('DELETE FROM new_venues WHERE org_id=? AND name=?').run(orgId, n)
    db.prepare('DELETE FROM venue_overrides WHERE org_id=? AND restaurant=?').run(orgId, n)
  })
}

export function acknowledgeSupplier(orgId, rawName) {
  const n = str(rawName)
  if (!n) return
  db.prepare('INSERT OR IGNORE INTO acknowledged_suppliers (org_id, raw_name) VALUES (?,?)').run(orgId, n)
}

export function unacknowledgeSupplier(orgId, rawName) {
  const n = str(rawName)
  if (!n) return
  db.prepare('DELETE FROM acknowledged_suppliers WHERE org_id=? AND raw_name=?').run(orgId, n)
}

/** value: true = фасовка обязательна (строгое совпадение), false = не важна, null = вернуть к автоматике. */
export function setProductPackOverride(orgId, product, value) {
  const p = str(product)
  if (!p) return
  if (value === null || value === undefined) db.prepare('DELETE FROM product_pack_override WHERE org_id=? AND product=?').run(orgId, p)
  else db.prepare('INSERT INTO product_pack_override (org_id, product, pack_matters) VALUES (?,?,?) ON CONFLICT(org_id, product) DO UPDATE SET pack_matters=excluded.pack_matters')
    .run(orgId, p, value ? 1 : 0)
}

/** value: { targetPack, supplier, product, rawPack } — их же написание, для показа в Справочниках; null — снять правку. */
export function setPackAlias(orgId, key, value) {
  const k = str(key)
  if (!k) return
  if (value === null || value === undefined) db.prepare('DELETE FROM pack_aliases WHERE org_id=? AND key=?').run(orgId, k)
  else {
    const v = value && typeof value === 'object' ? value : {}
    db.prepare(`
      INSERT INTO pack_aliases (org_id, key, target_pack, supplier, product, raw_pack) VALUES (?,?,?,?,?,?)
      ON CONFLICT(org_id, key) DO UPDATE SET target_pack=excluded.target_pack, supplier=excluded.supplier, product=excluded.product, raw_pack=excluded.raw_pack
    `).run(orgId, k, String(v.targetPack || ''), String(v.supplier || ''), String(v.product || ''), String(v.rawPack || ''))
  }
}

/** value: { targetProduct, supplier, rawProduct, pack, restaurant } — "это iiko-название на самом деле вот этот товар из матрицы"; null — снять привязку. */
export function setProductLink(orgId, key, value) {
  const k = str(key)
  if (!k) return
  if (value === null || value === undefined) { db.prepare('DELETE FROM product_links WHERE org_id=? AND key=?').run(orgId, k); return }
  const v = value && typeof value === 'object' ? value : {}
  db.prepare(`
    INSERT INTO product_links (org_id, key, target_product, supplier, raw_product, pack, restaurant) VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(org_id, key) DO UPDATE SET target_product=excluded.target_product, supplier=excluded.supplier, raw_product=excluded.raw_product, pack=excluded.pack, restaurant=excluded.restaurant
  `).run(orgId, k, String(v.targetProduct || ''), String(v.supplier || ''), String(v.rawProduct || ''), String(v.pack || ''), String(v.restaurant || ''))
}

/** Для migrate-keys.js: все ручные привязки товаров организации «как лежат в базе» и смена цели привязки одной записи. */
export function listProductLinksRaw(orgId) {
  return db.prepare('SELECT key, target_product AS targetProduct, supplier, raw_product AS rawProduct, pack, restaurant FROM product_links WHERE org_id=?').all(orgId)
}
export function updateProductLinkTarget(orgId, key, targetProduct) {
  db.prepare('UPDATE product_links SET target_product=? WHERE org_id=? AND key=?').run(String(targetProduct), orgId, key)
}
/** Консистентная копия базы правок (VACUUM INTO) — для бэкапа перед миграцией. */
export function backupDbTo(file) { db.prepare('VACUUM INTO ?').run(String(file)) }
export const runInTransaction = (fn) => tx(fn)

/** value: { restaurant, rawSupplier, canon } — «это название поставщика из iiko в этой точке = вот этот поставщик из матрицы»; null — снять. */
export function setSupplierLink(orgId, key, value) {
  const k = str(key)
  if (!k) return
  if (value === null || value === undefined || !str(value.canon)) { db.prepare('DELETE FROM supplier_links WHERE org_id=? AND key=?').run(orgId, k); return }
  db.prepare(`
    INSERT INTO supplier_links (org_id, key, restaurant, raw_supplier, canon) VALUES (?,?,?,?,?)
    ON CONFLICT(org_id, key) DO UPDATE SET restaurant=excluded.restaurant, raw_supplier=excluded.raw_supplier, canon=excluded.canon
  `).run(orgId, k, String(value.restaurant || ''), String(value.rawSupplier || ''), String(value.canon))
}

export function setSupplierLinks(orgId, items) {
  if (!Array.isArray(items)) return
  tx(() => { for (const it of items) if (it && typeof it === 'object') setSupplierLink(orgId, it.key, it.value) })
}

/** items: [{ key, value }] — пачка setProductLink одной транзакцией («Зафиксировать связи» создаёт тысячи привязок разом). */
export function setProductLinks(orgId, items) {
  if (!Array.isArray(items)) return
  tx(() => { for (const it of items) if (it && typeof it === 'object') setProductLink(orgId, it.key, it.value) })
}

/** value: число — план цена вручную из Справочников; null — снять правку (вернуться к цене из матрицы). Не число (в т.ч. NaN от мусорного ввода) — молча игнорируем, не затираем существующую правку невалидным значением. */
export function setPlanOverride(orgId, key, value) {
  const k = str(key)
  if (!k) return
  if (value === null || value === undefined) { db.prepare('DELETE FROM plan_overrides WHERE org_id=? AND key=?').run(orgId, k); return }
  const price = Number(value)
  if (!Number.isFinite(price)) return
  db.prepare('INSERT INTO plan_overrides (org_id, key, price) VALUES (?,?,?) ON CONFLICT(org_id, key) DO UPDATE SET price=excluded.price')
    .run(orgId, k, price)
}

export function resetEdits(orgId) {
  tx(() => { for (const t of TABLES) db.prepare(`DELETE FROM ${t} WHERE org_id=?`).run(orgId) })
}

/** value: свой текст пользователя к этой ровно закупке (Проверка цен); null/пусто — снять. key = buildRowKey(...) из lib/data.ts. */
// Сняли отметку строки — снимаем и её старые копии у той же позиции (ключи прежних загрузок месяца с другими кол-вом/суммой), иначе
// при следующем переносе (remapRowMarks) старая отметка «воскресла» бы на строке. Только месяцы; ключи текущей загрузки (liveKeys) не
// трогаем — у двух строк одной позиции свои отметки.
export function clearOldMarkCopies(table, orgId, key, liveKeys, onlyValue = null) {
  const parts = key.split('::')
  if (parts.length < 7 || !/^\d{4}-\d{2}$/.test(parts[0])) return
  const prefix = parts.slice(0, 5).join('::') + '::'
  for (const r of db.prepare(`SELECT key FROM ${table} WHERE org_id=? AND key LIKE ?`).all(orgId, `${parts[0]}::%`)) { // сравнение префикса — в JS (длина строк в SQLite и JS считается по-разному)
    if (!r.key.startsWith(prefix)) continue
    if (onlyValue != null && markValue(table, orgId, r.key) !== onlyValue) continue
    if (r.key !== key && !liveKeys?.has(r.key) && r.key.split('::').length === parts.length) db.prepare(`DELETE FROM ${table} WHERE org_id=? AND key=?`).run(orgId, r.key)
  }
}
/** Текущее значение отметки для сравнения с тем, что видел человек (цвет / текст / true / «цена|подпись»), или null. */
export function markValue(table, orgId, key) {
  if (table === 'ambiguous_choices') {
    const r = db.prepare('SELECT price, label FROM ambiguous_choices WHERE org_id=? AND key=?').get(orgId, String(key))
    return r ? `${Number(r.price)}|${r.label ?? ''}` : null
  }
  const t = { row_colors: 'color', row_comments: 'text', hidden_losses: "'1'" }[table]
  if (!t) return null
  const r = db.prepare(`SELECT ${t} AS v FROM ${table} WHERE org_id=? AND key=?`).get(orgId, String(key))
  return r ? String(r.v) : null
}
export function setRowComment(orgId, key, value) {
  const k = str(key)
  if (!k) return
  const v = String(value || '').trim()
  if (!v) db.prepare('DELETE FROM row_comments WHERE org_id=? AND key=?').run(orgId, k)
  else db.prepare('INSERT INTO row_comments (org_id, key, text, ts) VALUES (?,?,?,?) ON CONFLICT(org_id, key) DO UPDATE SET text=excluded.text, ts=excluded.ts').run(orgId, k, v, Date.now())
}

/** Анализ потерь: строку «Заказ не по матрице» (key = rowKey закупки) скрыли — она не входит в список и итоги потерь. value: true — скрыть, иначе вернуть. */
export function setHiddenLoss(orgId, key, value) {
  const k = str(key)
  if (!k) return
  if (value === true) db.prepare('INSERT INTO hidden_losses (org_id, key, ts) VALUES (?,?,?) ON CONFLICT(org_id, key) DO UPDATE SET ts=excluded.ts').run(orgId, k, Date.now())
  else db.prepare('DELETE FROM hidden_losses WHERE org_id=? AND key=?').run(orgId, k)
}

// Та же палитра, что ROW_COLORS в lib/data.ts — держим списком тут же,
// чтобы не завести где-то произвольный текст цвета мимо палитры.
const VALID_ROW_COLORS = new Set(['red', 'orange', 'yellow', 'green', 'blue', 'purple'])
/** value: одна из VALID_ROW_COLORS; null — снять цветовую метку. */
export function setRowColor(orgId, key, value) {
  const k = str(key)
  if (!k) return
  if (value === null || value === undefined || !VALID_ROW_COLORS.has(value)) { db.prepare('DELETE FROM row_colors WHERE org_id=? AND key=?').run(orgId, k); return }
  db.prepare('INSERT INTO row_colors (org_id, key, color, ts) VALUES (?,?,?,?) ON CONFLICT(org_id, key) DO UPDATE SET color=excluded.color, ts=excluded.ts').run(orgId, k, value, Date.now())
}

/**
 * Какой из нескольких вариантов (см. AmbiguousVariant в lib/data.ts) реально
 * был куплен — выбор на ОДНУ ровно закупку (key = buildRowKey(...)), не на
 * поставщик+товар вообще: другая закупка той же неоднозначной пары в другом
 * месяце разруливается заново, этот выбор на неё не переносится (явное
 * требование — см. комментарий у Edits.ambiguousChoices). value: null —
 * снять выбор (строка снова показывается как неоднозначная).
 */
export function setAmbiguousChoice(orgId, key, value) {
  const k = str(key)
  if (!k) return
  if (value === null || value === undefined) { db.prepare('DELETE FROM ambiguous_choices WHERE org_id=? AND key=?').run(orgId, k); return }
  const price = Number(value.price)
  if (!Number.isFinite(price)) return
  const label = value.label == null ? null : String(value.label)
  db.prepare('INSERT INTO ambiguous_choices (org_id, key, price, label, ts) VALUES (?,?,?,?,?) ON CONFLICT(org_id, key) DO UPDATE SET price=excluded.price, label=excluded.label, ts=excluded.ts')
    .run(orgId, k, price, label, Date.now())
}

// e's fields are whatever JSON the client sent ("Импорт" uploads a file
// verbatim) — Object.entries()/keys() on a non-object (a string, an array)
// silently iterates its indices/characters instead of throwing, which used
// to insert garbage rows (numeric-string keys, single-char values) straight
// into the DB instead of being rejected. Only ever treat an actual plain
// object as a map to iterate; anything else becomes "no entries" (same as
// the field being absent), not corrupt data.
const plainObject = (x) => (x && typeof x === 'object' && !Array.isArray(x)) ? x : {}

/** Full-blob restore — used by "Импорт" (explicit, deliberate user action) and the legacy-JSON migration. */
export function replaceAllEdits(orgId, e) {
  // время записи отметок, которые уже есть: импорт без времени (выгрузка из программы его не содержит) сохраняет прежнее у тех же ключей
  const prevTs = {}
  for (const [field, table] of [['rowColors', 'row_colors'], ['rowComments', 'row_comments'], ['hiddenLosses', 'hidden_losses'], ['ambiguousChoices', 'ambiguous_choices']]) {
    prevTs[field] = new Map(db.prepare(`SELECT key, ts FROM ${table} WHERE org_id=?`).all(orgId).map((r) => [r.key, Number(r.ts) || 0]))
  }
  const edits = plainObject(e)
  tx(() => {
    for (const t of TABLES) db.prepare(`DELETE FROM ${t} WHERE org_id=?`).run(orgId)
    for (const [original, name] of Object.entries(plainObject(edits.productRenames))) {
      const orig = str(original); if (!orig) continue
      db.prepare('INSERT INTO product_renames (org_id, original, name) VALUES (?,?,?)').run(orgId, orig, String(name || ''))
    }
    for (const [original, name] of Object.entries(plainObject(edits.supplierRenames))) {
      const orig = str(original); if (!orig) continue
      db.prepare('INSERT INTO supplier_renames (org_id, original, name) VALUES (?,?,?)').run(orgId, orig, String(name || ''))
    }
    for (const [restaurant, patchRaw] of Object.entries(plainObject(edits.venueOverrides))) {
      const r = str(restaurant); if (!r) continue
      const patch = plainObject(patchRaw)
      const city = patch.city || null, brand = patch.brand || null, entity = patch.entity || null, category = patch.category || null
      const alias = typeof patch.alias === 'string' ? patch.alias.trim().slice(0, 100) || null : null
      const matrix = typeof patch.matrix === 'string' ? patch.matrix.trim().slice(0, 100) || null : null
      if (!city && !brand && !entity && !category && !alias && !matrix) continue // ничего реально не переопределено — не создавать пустую запись
      db.prepare('INSERT INTO venue_overrides (org_id, restaurant, city, brand, entity, category, alias, matrix) VALUES (?,?,?,?,?,?,?,?)')
        .run(orgId, r, city, brand, entity, category, alias, matrix)
    }
    for (const name of Object.keys(plainObject(edits.newVenues))) {
      const n = str(name); if (!n) continue
      db.prepare('INSERT INTO new_venues (org_id, name) VALUES (?,?)').run(orgId, n)
    }
    for (const rawName of Object.keys(plainObject(edits.acknowledgedSuppliers))) {
      const n = str(rawName); if (!n) continue
      db.prepare('INSERT INTO acknowledged_suppliers (org_id, raw_name) VALUES (?,?)').run(orgId, n)
    }
    for (const [product, matters] of Object.entries(plainObject(edits.productPackOverride))) {
      const p = str(product); if (!p) continue
      db.prepare('INSERT INTO product_pack_override (org_id, product, pack_matters) VALUES (?,?,?)').run(orgId, p, matters ? 1 : 0)
    }
    for (const [key, vRaw] of Object.entries(plainObject(edits.packAliases))) {
      const k = str(key); if (!k) continue
      const v = plainObject(vRaw)
      db.prepare('INSERT INTO pack_aliases (org_id, key, target_pack, supplier, product, raw_pack) VALUES (?,?,?,?,?,?)')
        .run(orgId, k, String(v.targetPack || ''), String(v.supplier || ''), String(v.product || ''), String(v.rawPack || ''))
    }
    for (const [key, vRaw] of Object.entries(plainObject(edits.productLinks))) {
      const k = str(key); if (!k) continue
      const v = plainObject(vRaw)
      db.prepare('INSERT INTO product_links (org_id, key, target_product, supplier, raw_product, pack, restaurant) VALUES (?,?,?,?,?,?,?)')
        .run(orgId, k, String(v.targetProduct || ''), String(v.supplier || ''), String(v.rawProduct || ''), String(v.pack || ''), String(v.restaurant || ''))
    }
    for (const [key, vRaw] of Object.entries(plainObject(edits.supplierLinks))) {
      const k = str(key); if (!k) continue
      const v = plainObject(vRaw)
      if (!str(v.canon)) continue
      db.prepare('INSERT INTO supplier_links (org_id, key, restaurant, raw_supplier, canon) VALUES (?,?,?,?,?)').run(orgId, k, String(v.restaurant || ''), String(v.rawSupplier || ''), String(v.canon))
    }
    for (const [key, price] of Object.entries(plainObject(edits.planOverrides))) {
      const k = str(key); if (!k) continue
      const p = Number(price); if (!Number.isFinite(p)) continue
      db.prepare('INSERT INTO plan_overrides (org_id, key, price) VALUES (?,?,?)').run(orgId, k, p)
    }
    // время из копии (в т.ч. 0 — старая запись); если в данных времени нет вовсе (импорт выгрузки) — прежнее время того же ключа
    const hasTs = edits.markTs && typeof edits.markTs === 'object'
    const tsOf = (field, k) => { if (hasTs) { const v = Number(plainObject(edits.markTs[field])[k]); return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0 } return prevTs[field]?.get(k) ?? 0 }
    for (const [key, text] of Object.entries(plainObject(edits.rowComments))) {
      const k = str(key); if (!k) continue
      const v = String(text || '').trim(); if (!v) continue
      db.prepare('INSERT INTO row_comments (org_id, key, text, ts) VALUES (?,?,?,?)').run(orgId, k, v, tsOf('rowComments', k))
    }
    for (const [key, pack] of Object.entries(plainObject(edits.rowPacks))) {
      const k = str(key); const v = String(pack ?? '').trim(); if (!k || !v) continue
      db.prepare('INSERT INTO row_packs (org_id, key, pack) VALUES (?,?,?) ON CONFLICT(org_id, key) DO UPDATE SET pack=excluded.pack').run(orgId, k, v)
    }
    for (const [key, on] of Object.entries(plainObject(edits.hiddenLosses))) {
      const k = str(key); if (!k || on !== true) continue
      db.prepare('INSERT INTO hidden_losses (org_id, key, ts) VALUES (?,?,?) ON CONFLICT(org_id, key) DO NOTHING').run(orgId, k, tsOf('hiddenLosses', k))
    }
    for (const [key, color] of Object.entries(plainObject(edits.rowColors))) {
      const k = str(key); if (!k || !VALID_ROW_COLORS.has(color)) continue
      db.prepare('INSERT INTO row_colors (org_id, key, color, ts) VALUES (?,?,?,?)').run(orgId, k, color, tsOf('rowColors', k))
    }
    for (const [key, vRaw] of Object.entries(plainObject(edits.ambiguousChoices))) {
      const k = str(key); if (!k) continue
      const v = plainObject(vRaw)
      const price = Number(v.price); if (!Number.isFinite(price)) continue
      const label = v.label == null ? null : String(v.label)
      db.prepare('INSERT INTO ambiguous_choices (org_id, key, price, label, ts) VALUES (?,?,?,?,?)').run(orgId, k, price, label, tsOf('ambiguousChoices', k))
    }
  })
}

/** Согласованный снимок базы правок в отдельный файл (для переноса на другой компьютер; «живой» файл с WAL копировать нельзя). */
export function snapshotTo(path) {
  db.exec(`VACUUM INTO '${String(path).replace(/'/g, "''")}'`)
}


/* ---------- журнал действий ---------- */

export function logAudit(orgId, { userId = null, email = null, category, action, details = '' }) {
  db.prepare('INSERT INTO audit_log (org_id, ts, user_id, email, category, action, details, search) VALUES (?,?,?,?,?,?,?,?)')
    .run(orgId, new Date().toISOString(), userId, email, String(category), String(action), String(details).slice(0, 600), `${email ?? ''} ${action} ${details}`.slice(0, 900).toLowerCase())
}

/** Страница журнала: новые сверху. before — id записи, ниже которой читаем (постраничная подгрузка). */
export function listAudit(orgId, { limit = 50, before = 0, q = '', email = '', category = '' } = {}) {
  const lim = Math.min(Math.max(Number(limit) || 50, 1), 200)
  const where = ['org_id = ?']; const args = [orgId]
  if (before > 0) { where.push('id < ?'); args.push(before) }
  if (email) { where.push('email = ?'); args.push(email) }
  if (category) { where.push('category = ?'); args.push(category) }
  if (q) {
    // SQLite LIKE не различает регистр только у латиницы, поэтому ищем по столбцу search (уже в нижнем регистре, JS понимает кириллицу)
    where.push("search LIKE ? ESCAPE '\\'")
    args.push(`%${String(q).toLowerCase().replace(/[\\%_]/g, (c) => '\\' + c)}%`)
  }
  const rows = db.prepare(`SELECT id, ts, user_id AS userId, email, category, action, details FROM audit_log WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`).all(...args, lim + 1)
  return { items: rows.slice(0, lim), more: rows.length > lim }
}

export function auditFilters(orgId) {
  return {
    users: db.prepare('SELECT DISTINCT email FROM audit_log WHERE org_id=? AND email IS NOT NULL ORDER BY email').all(orgId).map((r) => r.email),
    categories: db.prepare('SELECT DISTINCT category FROM audit_log WHERE org_id=? ORDER BY category').all(orgId).map((r) => r.category),
  }
}

/** Записи старше года убираем (журнал не должен расти бесконечно). */
export function pruneAudit(days = 365) {
  db.prepare('DELETE FROM audit_log WHERE ts < ?').run(new Date(Date.now() - days * 86400_000).toISOString())
}

// ── Отметки строк после повторной загрузки месяца (18.12.2026) ──
// Ключ строки Проверки цен (buildRowKey в src/lib/data.ts) = период::ресторан::поставщик::товар::фасовка::КОЛ-ВО::СУММА. Загрузили месяц
// из iiko заново, а там поправили накладные — у позиции другие кол-во/сумма, ключ другой, и цвет/заметка/выбор варианта/скрытие «висят»
// на старом ключе (на экране строка белая). Переносим такую отметку на ту же позицию (без кол-ва и суммы) текущей загрузки, если она там
// ровно одна и у неё нет своей отметки этого вида. Ничего не удаляет. Раньше — только скриптом tools/remap-row-marks.mjs.
const markNorm = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase()
const markPack = (s) => markNorm(s).replace(/(?<=\d),(?=\d)/g, '.').replace(/\.$/, '')
const markKeyOf = (period, rest, it) => [period, markNorm(rest), markNorm(it.s), markNorm(it.p), markPack(it.k), it.q, it.m].join('::')
export const markBaseOf = (key) => key.split('::').slice(0, 5).join('::')
const MARK_TABLES = ['row_colors', 'row_comments', 'ambiguous_choices', 'hidden_losses']
/** Ключи строк загрузки периода: множество живых ключей и «позиция без кол-ва и суммы» → ключи. */
export function markIndexOf(period, dataset) {
  const keys = new Set(), byBase = new Map()
  for (const r of dataset?.restaurants || []) for (const it of r.items || []) {
    const k = markKeyOf(period, r.name, it); keys.add(k) // живые — все строки загрузки (и с нулевым/отрицательным кол-вом)
    if (!(it.m > 0) || !(it.q > 0)) continue
    const b = markBaseOf(k); byBase.set(b, [...(byBase.get(b) || []), k])
  }
  return { keys, byBase }
}
/** dataset — загрузка периода как в dataset-<период>.json. Возвращает, сколько отметок перенесено. */
export function remapRowMarks(orgId, period, dataset) {
  if (!dataset?.restaurants?.length) return 0
  // только месяцы: старые загрузки «с … по …» экран собирает из более свежих месяцев (composeRange), их ключи с файлом отрезка не
  // совпадают — перенос по такому файлу увёл бы видимые отметки на строки, которых на экране нет
  if (!/^\d{4}-\d{2}$/.test(period)) return 0
  const { keys, byBase } = markIndexOf(period, dataset)
  let moved = 0
  tx(() => {
    for (const table of MARK_TABLES) {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) continue
      // свежие записи первыми: у позиции может быть несколько «мёртвых» ключей (красили после разных загрузок) — переносим последний
      const rows = db.prepare(`SELECT key FROM ${table} WHERE org_id=? AND key LIKE ? ORDER BY ts DESC, rowid DESC`).all(orgId, `${period}::%`)
      const has = new Set(rows.map((r) => r.key))
      for (const { key } of rows) {
        if (key.split('::')[0] !== period || keys.has(key)) continue // ключ живой
        const cand = byBase.get(markBaseOf(key)) || []
        if (cand.length !== 1 || has.has(cand[0])) continue // позиции нет, их несколько или у новой уже своя отметка
        db.prepare(`UPDATE ${table} SET key=? WHERE org_id=? AND key=?`).run(cand[0], orgId, key)
        // накладную поправили — пометка «перепроверьте» на новой строке (снимается кнопкой «Проверено», ackMarkChange); если старый
        // ключ сам был с пометкой, «было» берём самое первое
        const prev = db.prepare('SELECT old_key FROM mark_changes WHERE org_id=? AND key=?').get(orgId, key)
        db.prepare('INSERT INTO mark_changes (org_id, key, old_key, ts) VALUES (?,?,?,?) ON CONFLICT(org_id, key) DO NOTHING').run(orgId, cand[0], prev?.old_key ?? key, Date.now())
        if (prev) db.prepare('DELETE FROM mark_changes WHERE org_id=? AND key=?').run(orgId, key)
        has.add(cand[0]); moved++
      }
    }
  })
  return moved
}

/** «Проверено»: снять пометку «накладную поправили» со строки */
export function ackMarkChange(orgId, key) {
  db.prepare('DELETE FROM mark_changes WHERE org_id=? AND key=?').run(orgId, String(key ?? ''))
}

/** Фасовка строки матрицы (поле для людей, на расчёт не влияет); пусто — убрать. */
export function setRowPack(orgId, key, value) {
  const k = str(key); if (!k) return
  const v = String(value ?? '').trim().slice(0, 120)
  if (!v) db.prepare('DELETE FROM row_packs WHERE org_id=? AND key=?').run(orgId, k)
  else db.prepare('INSERT INTO row_packs (org_id, key, pack) VALUES (?,?,?) ON CONFLICT(org_id, key) DO UPDATE SET pack=excluded.pack').run(orgId, k, v)
}
/** Для migrate-keys.js: проставить фасовки строк, не трогая уже введённые людьми. Возвращает, сколько добавлено. */
export function addRowPacksIfAbsent(orgId, map) {
  let n = 0
  tx(() => {
    for (const [k, v] of Object.entries(map)) {
      const r = db.prepare('INSERT INTO row_packs (org_id, key, pack) VALUES (?,?,?) ON CONFLICT(org_id, key) DO NOTHING').run(orgId, k, String(v).slice(0, 120))
      n += Number(r.changes) || 0
    }
  })
  return n
}
export function listRowPackKeys(orgId) {
  return new Set(db.prepare('SELECT key FROM row_packs WHERE org_id=?').all(orgId).map((r) => r.key))
}
