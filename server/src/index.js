import express from 'express'
import { existsSync, mkdirSync, writeFileSync, unlinkSync } from 'node:fs'
import { join as joinPath, dirname, resolve as resolvePath, sep } from 'node:path'
import { networkInterfaces, tmpdir } from 'node:os'
import cron from 'node-cron'
import {
  getSettings, saveSettings, getStatus, saveStatus,
  getDataset, saveDataset, getVenues, listDatasetPeriods, getSeedPeriods,
  bootstrapOrgData, bootstrapAccounts,
  listOrgs, listUsersByOrg, findUserByEmail, createUser, deleteUser, getUser, updateUserPassword, updateUserRole,
  orgDataDir, wipeOrgKeepConnection, clearOrgFiles, CONNECTION_KEYS,
  getEnabledRestaurants, enableRestaurant, disableRestaurant, discoverRestaurants,
  getMatrix, saveMatrix, unionAllMatrices, snapshotMeta, getCatalog, saveCatalog, getMatrixSnapshot, saveMatrixSnapshot, listMatrixSnapshots, deleteMatrixSnapshot, saveMatrixTabSnapshot, getMatrixTabSnapshot, listMatrixTabSnapshots, deleteMatrixTabSnapshot, resolveMatrixFor, exportOrgData, resetOrgData, freezePastMonthsOnce,
  restoreUsersFromBackup, iikoLocked, iikoLockValues,
  datasetMtime,
} from './store.js'
import * as editsDb from './editsDb.js'
import { audit, auditUser, auditEdit, auditFailedLogin, CAT } from './audit.js'
import { buildDataTar, readTarFiles } from './migration.js'
import { fetchFacts, testConnection, fetchOlapColumns, iikoServerOlapSample, iikoServerInvoiceSample, iikoServerProductByNum, iikoServerStoresSample, iikoServerAssortmentDebug, iikoServerTransactionTypes, iikoServerInvoiceReconcile, iikoServerExtraFacts, iikoServerProductCategorySample, iikoServerExcludedCategoryList } from './iiko.js'
import { testConnection as testSheetsConnection, syncMatrix, mergeMatching, sliceMatching, stripTabs, DEFAULT_EXCLUDED_TABS, mergeCatalog, applyCatalog, norm as normKey, SHEET_TO_RESTAURANT, SHEET_TO_RESTAURANT_ASTANA } from './sheets.js'
import { composeRange, monthBounds } from './range.js'
import { buildDataset, resolveLivePeriod, periodLabelFor, cityForRestaurant } from './dataset.js'
import { isValidPeriod, periodBounds, MONTH_RE } from './period.js'
import { runIikoProbe } from './iikoProbe.js'
import { fillSupplierLinksOnce, fillBerryLinksOnce } from './fillSupplierLinks.js'
import { hashPassword, verifyPassword, signToken, requireAuth, requireAdmin, requireLevel, requireDeveloper, isDeveloper } from './auth.js'
import { roleLevel, ROLE_LEVELS } from './roles.js'

const app = express()
app.use(express.json({ limit: '2mb' }))
// Same-origin in prod (nginx proxies /api); permissive for local dev.
app.use((_req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*')
  res.set('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS')
  res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  next()
})
app.options('*', (_req, res) => res.sendStatus(204))

/* ---------- first-boot bootstrap: default org + admin account ---------- */

// Demo credentials for now — override with ADMIN_EMAIL / ADMIN_PASSWORD env
// vars once the real company account replaces this demo login.
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'admin@admin.com'
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'demo1234'

// Демо-данные (закупки из server/seed) кладутся организации ТОЛЬКО если явно включено DEMO_SEED=1 — по умолчанию программа пустая:
// ничьи чужие данные у нового пользователя не появляются
const DEMO_SEED = process.env.DEMO_SEED === '1'

function bootstrap() {
  const created = bootstrapAccounts({ email: ADMIN_EMAIL, passwordHash: hashPassword(ADMIN_PASSWORD), orgName: 'Основная сеть' })
  if (created) {
    bootstrapOrgData(created.org.id, { withSeed: DEMO_SEED })
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━')
    console.log('Создан первый админ-аккаунт (демо):')
    console.log(`  Почта:  ${ADMIN_EMAIL}`)
    console.log(`  Пароль: ${ADMIN_PASSWORD}`)
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━')
  }
  // Any org that predates multi-tenancy, was created without data yet, or is
  // missing a since-added seed period. Only orgs still on the demo/mock
  // provider get backfilled with seed data — a real iiko-connected org's
  // missing periods mean "not synced yet", not "needs demo numbers".
  for (const org of listOrgs()) bootstrapOrgData(org.id, { withSeed: DEMO_SEED && getSettings(org.id).provider === 'mock' })
// Одноразово: уже накопленные прошлые месяцы получают свой снимок матрицы (иначе их цены менялись бы вместе с общей матрицей).
for (const org of listOrgs()) {
  try {
    const r = freezePastMonthsOnce(org.id)
    if (r.frozen.length) console.log(`[matrix] ${org.name}: зафиксированы цены прошлых месяцев: ${r.frozen.join(', ')}`)
  } catch (e) { console.error('[matrix] не удалось зафиксировать прошлые месяцы', e) }
}
// Одноразово: привязки компаний iiko к поставщикам матрицы по колонке «Названия компаний как в iiko» (fillSupplierLinks.js)
for (const org of listOrgs()) {
  try {
    const r = fillSupplierLinksOnce(org.id)
    if (r) {
      const n = r.byPoint + r.byNet + r.fixed
      console.log(`[links] ${org.name}: записано привязок компаний из матрицы: ${n} (точка ${r.byPoint}, другие вкладки ${r.byNet}, вместо устаревших ${r.fixed})`)
      if (n) editsDb.logAudit(org.id, { email: 'система', category: CAT.EDITS, action: 'Записал компании iiko из матрицы', details: `${n} привязок по колонке «Названия компаний как в iiko»` })
    }
  } catch (e) { console.error('[links] не удалось записать привязки компаний из матрицы', e) }
}
// Отметки строк (цвет, заметка, выбор варианта, скрытие), «потерявшиеся» после повторной загрузки месяца, — на ту же позицию текущей загрузки
for (const org of listOrgs()) {
  try {
    let n = 0
    for (const { period } of listDatasetPeriods(org.id)) n += editsDb.remapRowMarks(org.id, period, getDataset(org.id, period))
    if (n) console.log(`[marks] ${org.name}: перенесено отметок строк после повторных загрузок: ${n}`)
  } catch (e) { console.error('[marks] не удалось перенести отметки строк', e) }
}
// Одноразово: ягоды и пюре «в асс» (название одно, ягода — в фасовке) — привязка на каждую такую строку матрицы
for (const org of listOrgs()) {
  try {
    const r = fillBerryLinksOnce(org.id)
    if (r) {
      const n = Object.values(r).reduce((a, b) => a + b, 0)
      console.log(`[links] ${org.name}: записано привязок ягод/пюре из матрицы: ${n}`, r)
      if (n) editsDb.logAudit(org.id, { email: 'система', category: CAT.EDITS, action: 'Записал ягоды и пюре из матрицы', details: Object.entries(r).map(([k, v]) => `${k}: ${v}`).join(', ') })
    }
  } catch (e) { console.error('[links] не удалось записать привязки ягод/пюре', e) }
}
}
bootstrap()

let syncing = {}

// Общая проверка формата периода ("YYYY-MM") — period отсюда идёт прямиком
// в имя файла на диске (orgDatasetPath в store.js), так что это не просто
// валидация формы, а единственная защита от выхода пути за пределы папки
// организации (см. аудит path traversal в /api/data). Один общий регэксп на
// оба места (/api/data, /api/sync), чтобы они не разъехались при правке.
/**
 * Pulls facts from the configured provider and rebuilds the dataset for one
 * org. 'mock' has no live "current period" of its own — it's a set of fixed
 * monthly snapshots baked into the seed files — so a sync re-fetches ALL of
 * them, one dataset per period. Real providers only ever fetch the single
 * period their settings point at (current/prev month) — unless explicitPeriod
 * ("YYYY-MM") is given, letting an admin backfill an older month on demand —
 * leaving whatever other periods are already stored untouched either way.
 */
async function runSync(orgId, trigger, explicitPeriod, city) {
  if (syncing[orgId]) return { ok: false, message: 'Обновление уже выполняется' }
  syncing[orgId] = true
  try {
    const settings = getSettings(orgId)
    const venues = getVenues(orgId)
    const targets = settings.provider === 'mock'
      ? getSeedPeriods().map((d) => ({ period: d.period, periodLabel: d.periodLabel }))
      : [explicitPeriod ? { period: explicitPeriod, periodLabel: periodLabelFor(explicitPeriod) } : resolveLivePeriod(settings)]
    if (!targets.length) throw new Error('Нет ни одного периода для загрузки')
    let positions = 0
    const loaded = [] // что именно загрузили: период и число строк — для индикатора на странице «Обновление»
    const fetchStatsByPeriod = []
    for (const periodMeta of targets) {
      const facts = await fetchFacts(settings, periodMeta.period)
      if (facts.fetchStats) fetchStatsByPeriod.push({ period: periodMeta.period, ...facts.fetchStats })
      if (!facts.length) continue
      const built = buildDataset(facts, venues, periodMeta)
      // buildDataset группирует только по фактам — точка без ни одной
      // закупки за этот период (есть план-цены, но просто ничего не
      // купили) в built.restaurants не попадёт вообще, не как "0 закупок",
      // а целиком: ни в выборе точек, ни строкой "не закупали" в "Проверка
      // цен" (computeRows строит её meta из base, а base для такой точки
      // пустой). Добираем явно включённые точки, которых нет среди фактов,
      // с пустым items — дальше фронт сам решит, показывать ли что-то по
      // ним (addPlanOnlyRow из матрицы), опираясь на их meta.
      const present = new Set(built.restaurants.map((r) => r.name))
      // только ЯВНО включённые: если список не настраивали (показаны все точки из закупок), ничего не добираем
      for (const name of (getSettings(orgId).enabledRestaurants ?? [])) {
        if (present.has(name)) continue
        const meta = venues.find((v) => v.name === name) || {}
        built.restaurants.push({ name, entity: meta.entity || '', brand: meta.brand || name, city: cityForRestaurant(name), category: meta.category || 'Кухня', items: [] })
      }
      // «Обновить» по выбранному городу: из свежей загрузки берём только точки этого города, остальные города остаются как были
      // (если месяца ещё не было — сохраняем целиком)
      let cityFacts = null
      if (city) {
        const cityOf = (r) => r.city || cityForRestaurant(r.name)
        cityFacts = facts.filter((f) => cityForRestaurant(f.restaurant) === city)
        // в загрузке нет закупок выбранного города — не затираем его прежние данные «успехом»
        // овощи/фрукты (`v`) не в счёт: по ним «Проверка цен» пустая
        if (!built.restaurants.some((r) => cityOf(r) === city && r.items.some((it) => !it.v))) throw new Error(`iiko не вернул закупок по городу «${city}» за ${periodMeta.periodLabel} — данные не менялись`)
        const prevDs = getDataset(orgId, periodMeta.period)
        if (prevDs?.restaurants?.length) built.restaurants = [...prevDs.restaurants.filter((r) => cityOf(r) !== city), ...built.restaurants.filter((r) => cityOf(r) === city)]
      }
      saveDataset(orgId, periodMeta.period, built)
      // кол-во/сумма позиций могли измениться — переносим цвета/заметки/скрытия со старых ключей строк на ту же позицию
      try { const n = editsDb.remapRowMarks(orgId, periodMeta.period, built); if (n) console.log(`[marks] ${periodMeta.period}: перенесено отметок строк: ${n}`) }
      catch (e) { console.error('[marks] не удалось перенести отметки строк', e) }
      positions += (cityFacts ?? facts).length
      loaded.push({ period: periodMeta.period, periodLabel: periodMeta.periodLabel, rows: (cityFacts ?? facts).length, ...(city ? { city } : {}) })
    }
    if (!positions) throw new Error('Провайдер вернул пустой список закупок')
    // Диагностика по сырому ответу iikoServer прямо в сообщении статуса —
    // rawCount намного меньше, чем видно глазами в самом iiko за тот же
    // период, значит теряем уже на самом OLAP-запросе (не та дата/фильтр
    // типа документа/лимит ответа), а не в нашей фильтрации по отделу.
    const statsNote = fetchStatsByPeriod.length
      ? ' — ' + fetchStatsByPeriod.map((s) =>
          `${s.period}: iikoServer вернул ${s.rawCount} строк, отсеяно без товара/кол-ва ${s.droppedNoData}, по отделу/бренду ${s.droppedDept}, осталось ${s.kept}`
          + (s.assortmentFacts != null ? `, товаров-ассортиментов по накладным: ${s.assortmentFacts}` : '')
          + (s.excludedProduce ? `, убрано (расходники): ${s.excludedProduce}` : '')
          + (s.produceKept ? `, овощи/фрукты (только для «Динамики цен»): ${s.produceKept}` : '')
          + (s.assortmentError ? ` [асс.: ${s.assortmentError}]` : '')
          + (s.daily ? `, по дням: привязано ${s.daily.attached}, без дней ${s.daily.missing}, суммы не сошлись ${s.daily.mismatch}` : '')
          + (s.dailyError ? ` [дни: ${s.dailyError}]` : ''),
        ).join('; ')
      : ''
    const status = {
      lastSync: new Date().toISOString(),
      lastResult: 'ok',
      source: settings.provider,
      trigger,
      positions,
      loaded,
      message: `Загружено ${positions} позиций${statsNote}`,
    }
    saveStatus(orgId, status)
    return { ok: true, ...status }
  } catch (e) {
    const status = { ...getStatus(orgId), lastAttempt: new Date().toISOString(), lastResult: 'error', message: String(e.message || e) }
    saveStatus(orgId, status)
    return { ok: false, message: status.message }
  } finally {
    syncing[orgId] = false
  }
}

/* ---------- auth API (no token required to log in) ---------- */

// Пользователь для фронтенда: role — цифра (6/5/4/2), email — логин (историческое имя поля)
const publicUser = (user) => ({ id: user.id, email: user.email, orgId: user.orgId, role: roleLevel(user.role), developer: isDeveloper(user) })

app.post('/api/auth/login', (req, res) => {
  const { login, email, password } = req.body || {}
  const name = typeof login === 'string' && login.trim() ? login : email
  const user = typeof name === 'string' && name.trim() ? findUserByEmail(name) : null
  if (!user || !verifyPassword(password || '', user.passwordHash)) {
    if (user) auditFailedLogin(user)
    return res.status(401).json({ ok: false, message: 'Неверный логин или пароль' })
  }
  auditUser(user, CAT.LOGIN, 'Вошёл в программу')
  const token = signToken(user)
  res.json({ ok: true, token, user: publicUser(user) })
})

app.get('/api/auth/me', requireAuth, (req, res) => {
  const user = getUser(req.auth.id)
  if (!user) return res.status(401).json({ ok: false })
  res.json(publicUser(user))
})

app.post('/api/auth/change-password', requireAuth, (req, res) => {
  const { currentPassword, newPassword } = req.body || {}
  const user = getUser(req.auth.id)
  if (!user || !verifyPassword(currentPassword || '', user.passwordHash)) {
    return res.status(401).json({ ok: false, message: 'Неверный текущий пароль' })
  }
  if (!newPassword || newPassword.length < 6) {
    return res.status(400).json({ ok: false, message: 'Новый пароль должен быть не короче 6 символов' })
  }
  updateUserPassword(user.id, hashPassword(newPassword))
  audit(req, CAT.TEAM, 'Сменил свой пароль')
  res.json({ ok: true })
})

/* ---------- журнал действий (только админ своей организации) ---------- */

app.get('/api/audit', requireAuth, requireAdmin, (req, res) => {
  const q = req.query
  const page = editsDb.listAudit(req.auth.orgId, {
    limit: Number(q.limit) || 50, before: Number(q.before) || 0,
    q: typeof q.q === 'string' ? q.q.slice(0, 100) : '', email: typeof q.email === 'string' ? q.email : '', category: typeof q.category === 'string' ? q.category : '',
  })
  res.json({ ...page, filters: editsDb.auditFilters(req.auth.orgId) })
})
const pruneAuditSafe = () => { try { editsDb.pruneAudit() } catch (e) { console.error('[audit] чистка журнала:', e?.message || e) } }
pruneAuditSafe()
setInterval(pruneAuditSafe, 24 * 3600_000).unref()

/* ---------- team management (admin only, scoped to the admin's own org) ---------- */

app.get('/api/auth/users', requireAuth, requireAdmin, (req, res) => {
  res.json(listUsersByOrg(req.auth.orgId).map((u) => ({ id: u.id, email: u.email, role: roleLevel(u.role), createdAt: u.createdAt })))
})

// Логин: буквы (любой алфавит), цифры и . _ - @ +, без пробелов — 2…64 символа (старые логины-почты тоже подходят)
const LOGIN_RE = /^[\p{L}\p{N}._@+-]{2,64}$/u
const validRole = (r) => ROLE_LEVELS.includes(Number(r))
const orgHasOtherTop = (orgId, exceptId) => listUsersByOrg(orgId).some((u) => u.id !== exceptId && roleLevel(u.role) >= 6)

app.post('/api/auth/users', requireAuth, requireAdmin, (req, res) => {
  const { login, email, password, role } = req.body || {}
  const name = String((typeof login === 'string' ? login : email) || '').trim()
  if (!LOGIN_RE.test(name)) return res.status(400).json({ ok: false, message: 'Логин — 2–64 символа: буквы, цифры, точка, дефис или подчёркивание, без пробелов' })
  if (!password || password.length < 6) return res.status(400).json({ ok: false, message: 'Пароль — не короче 6 символов' })
  if (!validRole(role)) return res.status(400).json({ ok: false, message: 'Выберите роль: 6, 5, 4 или 2' })
  // логины уникальны на весь сервер (вход без выбора организации) — не говорим, где он занят
  if (findUserByEmail(name)) return res.status(409).json({ ok: false, message: 'Этот логин занят — выберите другой' })
  const user = createUser({ email: name, passwordHash: hashPassword(password), orgId: req.auth.orgId, role: Number(role) })
  audit(req, CAT.TEAM, 'Добавил пользователя', `${user.email} (роль ${user.role})`)
  res.json({ id: user.id, email: user.email, role: user.role, createdAt: user.createdAt })
})

// Сменить роль и/или задать новый пароль пользователю своей организации (роль 6)
app.patch('/api/auth/users/:id', requireAuth, requireAdmin, (req, res) => {
  const target = getUser(req.params.id)
  if (!target || target.orgId !== req.auth.orgId) return res.status(404).json({ ok: false, message: 'Пользователь не найден' })
  const { role, password } = req.body || {}
  // себе — нельзя: свой пароль меняют с вводом текущего («Сменить свой пароль»), свою роль — другой пользователь с ролью 6
  if (target.id === req.auth.id) return res.status(400).json({ ok: false, message: 'Свою роль и пароль здесь менять нельзя' })
  if (role !== undefined) {
    if (!validRole(role)) return res.status(400).json({ ok: false, message: 'Выберите роль: 6, 5, 4 или 2' })
    // не оставляем организацию без роли 6 — иначе управлять командой станет некому
    if (Number(role) < 6 && roleLevel(target.role) >= 6 && !orgHasOtherTop(req.auth.orgId, target.id)) {
      return res.status(400).json({ ok: false, message: 'Должен остаться хотя бы один пользователь с ролью 6' })
    }
  }
  if (password !== undefined && (typeof password !== 'string' || password.length < 6)) {
    return res.status(400).json({ ok: false, message: 'Пароль — не короче 6 символов' })
  }
  if (role !== undefined && roleLevel(target.role) !== Number(role)) {
    updateUserRole(target.id, req.auth.orgId, Number(role))
    audit(req, CAT.TEAM, 'Сменил роль', `${target.email}: ${roleLevel(target.role)} → ${Number(role)}`)
  }
  if (password !== undefined) {
    updateUserPassword(target.id, hashPassword(password), { logout: true }) // старые входы этого пользователя перестают работать
    audit(req, CAT.TEAM, 'Задал новый пароль', target.email)
  }
  res.json({ ok: true })
})

app.delete('/api/auth/users/:id', requireAuth, requireAdmin, (req, res) => {
  if (req.params.id === req.auth.id) return res.status(400).json({ ok: false, message: 'Нельзя удалить самого себя' })
  const gone = getUser(req.params.id)
  const ok = deleteUser(req.params.id, req.auth.orgId)
  if (ok) audit(req, CAT.TEAM, 'Удалил пользователя', gone?.email || '')
  res.json({ ok })
})

/* ---------- app data API (all scoped to req.auth.orgId) ---------- */

app.get('/api/health', (_req, res) => res.json({ ok: true }))

app.get('/api/periods', requireAuth, (req, res) => res.json(listDatasetPeriods(req.auth.orgId)))

// Закупки ВСЕХ загруженных месяцев одним набором (для Справочников: это база названий и привязок, месяц там не нужен). Одинаковые
// позиции (ресторан + поставщик + товар + фасовка) разных месяцев сливаются: количество и сумма складываются; по дням не раскладываем.
app.get('/api/data-all', requireAuth, (req, res) => {
  // только целые месяцы (YYYY-MM): отрезки дат из «загрузки за период» — те же закупки ещё раз, сложение удвоило бы суммы
  const periods = listDatasetPeriods(req.auth.orgId).map((p) => p.period).filter((p) => /^\d{4}-\d{2}$/.test(p)).sort() // старые месяцы первыми: описание точки берём из самого свежего
  const rests = new Map()
  let last = null
  for (const period of periods) {
    const ds = getDataset(req.auth.orgId, period)
    last = ds
    for (const r of ds?.restaurants ?? []) {
      let cur = rests.get(r.name)
      if (!cur) { cur = { meta: r, items: new Map() }; rests.set(r.name, cur) } else cur.meta = r
      for (const it of r.items ?? []) {
        if (!it || typeof it.p !== 'string') continue
        const key = `${it.s}::${it.p}::${it.k ?? ''}`
        const prev = cur.items.get(key)
        if (prev) { prev.q += Number(it.q) || 0; prev.m += Number(it.m) || 0 }
        else { const { d: _days, ...rest } = it; cur.items.set(key, { ...rest, q: Number(it.q) || 0, m: Number(it.m) || 0 }) }
      }
    }
  }
  res.json({
    period: 'all', periodLabel: 'Все месяцы', city: last?.city, category: last?.category,
    restaurants: [...rests.values()].map(({ meta, items }) => ({ ...meta, items: [...items.values()] })),
  })
})

app.get('/api/data', requireAuth, (req, res) => {
  // period отсюда идёт прямиком в имя файла (orgDatasetPath в store.js) —
  // без проверки формата "../../другая-папка" в query-параметре увело бы
  // путь за пределы папки своей организации (path.join схлопывает ".."),
  // потенциально к файлам другой организации. /api/sync уже проверяет
  // формат так же — здесь просто не хватало той же проверки.
  if (req.query.period !== undefined && !isValidPeriod(req.query.period)) {
    return res.status(400).json({ ok: false, message: 'period должен быть в формате YYYY-MM или ГГГГ-ММ-ДД..ГГГГ-ММ-ДД' })
  }
  const periods = listDatasetPeriods(req.auth.orgId)
  // по умолчанию — последний МЕСЯЦ (отрезки «с … по …» не должны становиться периодом по умолчанию)
  const period = req.query.period || (periods.filter((p) => MONTH_RE.test(p.period)).at(-1) ?? periods.at(-1))?.period
  if (!period) return res.json({ restaurants: [] })
  // Произвольный отрезок дат («с … по …»), который не загружали отдельно: собираем из месячных датасетов с подневной раскладкой (range.js)
  const rangeM = /^(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})$/.exec(String(period))
  if (rangeM) {
    const [, from, to] = rangeM
    if (from > to || Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to))) return res.status(400).json({ ok: false, message: 'Неверный отрезок дат: «с» позже «по» или дата не существует' })
    // месяцы, пересекающиеся с отрезком (датасеты большие, читать все на каждый запрос незачем)
    const overlap = periods.filter((p) => MONTH_RE.test(p.period)).filter((p) => { const b = monthBounds(p.period); return b.end >= from && b.start <= to })
    // Старая отдельная загрузка ровно этого отрезка берётся, если она свежее всех месяцев, из которых его можно собрать,
    // или если собрать отрезок целиком не получается (у месяцев нет раскладки по дням); иначе — сборка из месяцев
    // («1–31 октября», загруженное раньше месяца, показывало бы устаревшие закупки)
    const stored = periods.find((p) => p.period === period)
    if (stored && (!overlap.length || overlap.every((p) => (p.updatedAt ?? 0) <= (stored.updatedAt ?? 0)))) return res.json(getDataset(req.auth.orgId, period))
    const months = overlap.map((p) => ({ period: p.period, dataset: getDataset(req.auth.orgId, p.period) }))
    const composed = composeRange(months, from, to)
    // какой-то месяц отрезка не загружен или собрать целиком нельзя (нет раскладки по дням) — старая загрузка полнее
    const allMonths = []; for (let y = +from.slice(0, 4), m = +from.slice(5, 7); `${y}-${String(m).padStart(2, '0')}` <= to.slice(0, 7); m === 12 ? (y++, m = 1) : m++) allMonths.push(`${y}-${String(m).padStart(2, '0')}`)
    const incomplete = allMonths.some((m) => !overlap.some((p) => p.period === m)) || composed.partial?.skippedItems > 0 || composed.partial?.noDayItems > 0
    if (stored && incomplete) return res.json(getDataset(req.auth.orgId, period))
    return res.json(composed)
  }
  res.json(getDataset(req.auth.orgId, period))
})

app.get('/api/status', requireAuth, (req, res) => res.json({ ...getStatus(req.auth.orgId), syncing: !!syncing[req.auth.orgId], schedule: describeSchedule(req.auth.orgId), manualLinks: getSettings(req.auth.orgId).manualLinks === true, packPicker: process.env.PACK_PICKER !== '0', manualFreeze: Number(getSettings(req.auth.orgId).manualFreeze) || 0 }))

// Ручной режим сопоставления (см. CLAUDE.md): включается один раз после «Перейти на ручной режим» в Справочниках —
// все связи товаров и поставщиков фиксируются в программе, автоматика (совпадение по тексту, подбор по похожему названию) выключается.
app.post('/api/manual-links', requireAuth, requireAdmin, (req, res) => {
  const v = Number(req.body?.freezeVersion)
  saveSettings(req.auth.orgId, { manualLinks: req.body?.enabled === true, ...(req.body?.enabled === true && Number.isFinite(v) && v > 0 ? { manualFreeze: v } : {}) })
  audit(req, CAT.SYSTEM, req.body?.enabled === true ? 'Включил ручной режим связей' : 'Выключил ручной режим связей')
  res.json({ ok: true, manualLinks: req.body?.enabled === true })
})

// «Обновить iiko» (закупки) — всем ролям (решение заказчика 2.12.2026: запретов на обновление нет); занято — отвечаем busy, клиент дождётся и повторит
// один и тот же месяц — не чаще раза в минуту для ролей ниже 6 (чужие кнопки нельзя нажимать в цикле: каждый запуск — тяжёлая загрузка из iiko)
const lastManualSync = {}
app.post('/api/sync', requireAuth, (req, res) => {
  const period = req.body?.period
  if (period !== undefined && !isValidPeriod(period)) {
    return res.status(400).json({ ok: false, message: 'period должен быть в формате YYYY-MM или ГГГГ-ММ-ДД..ГГГГ-ММ-ДД' })
  }
  const city = req.body?.city
  if (city !== undefined && city !== 'Алматы' && city !== 'Астана') return res.status(400).json({ ok: false, message: 'city: Алматы или Астана' })
  const orgId = req.auth.orgId
  if (syncing[orgId]) return res.status(409).json({ ok: false, busy: true, message: 'Обновление уже выполняется' })
  // ограничение — на ПОВТОР того же месяца и города (не на любую загрузку): «Обновить iiko» за полугодие грузит месяцы подряд
  // отдельными запросами, и общий лимит «раз в минуту» обрывал бы второй месяц
  const rlKey = `${orgId}|${period ?? ''}|${city ?? ''}`
  if (!(req.auth?.level >= 6) && Date.now() - (lastManualSync[rlKey] ?? 0) < 60_000) return res.status(429).json({ ok: false, message: 'Этот месяц только что обновляли — подождите минуту и нажмите снова' })
  lastManualSync[rlKey] = Date.now()
  audit(req, CAT.DATA, 'Загрузил закупки из iiko', [period ? `период ${periodLabelFor(period)}` : 'текущий месяц', city ? `город ${city}` : ''].filter(Boolean).join(', '))
  // Не ждём runSync здесь — у реального iikoServer запрос за полный месяц
  // может идти десятками секунд (см. таймаут 60с в iikoServerFacts), а между
  // браузером и этим сервером обычно есть ещё reverse-proxy/CDN со своим
  // лимитом на длительность одного запроса (у nginx тут 120с, но перед ним
  // бывает более короткий внешний лимит) — тогда соединение рвётся раньше,
  // чем Express успевает ответить, и фронт получает не нормальный JSON с
  // причиной, а голую сетевую ошибку ("Бэкенд недоступен"), хотя сам синк
  // на сервере мог бы прекрасно досчитаться. Поэтому отвечаем сразу, что
  // запуск принят, а реальный результат клиент добирает через /api/status
  // (там уже есть флаг syncing) — один быстрый запрос вместо одного долгого.
  res.json({ ok: true, started: true })
  // runSync сама ловит всё внутри (try/catch целиком вокруг тела, см. выше) и
  // всегда возвращает {ok,...}, никогда не бросает — .catch() здесь просто
  // страховка на случай будущих правок, чтобы случайный синхронный throw
  // внутри неё не ушёл необработанным отказом промиса (ответ клиенту уже
  // отправлен выше, здесь ничего ждать не нужно).
  runSync(orgId, 'manual', period || undefined, city).catch((e) => {
    console.error('runSync: необработанная ошибка', e)
  })
})

// Секретные поля настроек — не отдаём их наружу как есть, только маской, и
// не даём случайно затереть маской при сохранении (см. mergeSecrets ниже).
const SECRET_FIELDS = ['password', 'apiLogin', 'googleServiceAccountKey']
const maskSecrets = (s, orgId) => {
  const out = { ...s }
  for (const f of SECRET_FIELDS) out[f] = s[f] ? '********' : ''
  out.iikoLocked = iikoLocked(orgId) // доступ к iiko задан на сервере (.env) — в программе не меняется
  return out
}

// Настройки/подключения (iiko, Google-таблица) — тот же уровень
// чувствительности, что у управления пользователями (requireAdmin), не
// requireAuth: любой сотрудник, иначе, мог бы подставить свой сервисный
// аккаунт/адрес сервера/пароль. Страница «Обновление» на фронте (App.tsx)
// теперь тоже adminOnly — это не расходится с ней, а закрывает то же самое
// с двух сторон.
app.get('/api/settings', requireAuth, requireAdmin, (req, res) => {
  const out = maskSecrets(getSettings(req.auth.orgId), req.auth.orgId)
  // не разработчику доступы не показываем: остаётся только факт «задано / не задано» (интерфейс проверяет лишь наличие)
  if (!isDeveloper(getUser(req.auth.id))) for (const k of CONNECTION_KEYS) out[k] = out[k] ? '********' : ''
  res.json(out)
})

app.put('/api/settings', requireAuth, requireDeveloper, (req, res) => {
  const incoming = { ...req.body }
  for (const f of SECRET_FIELDS) if (incoming[f] === '********') delete incoming[f]
  // эти поля меняются только своими действиями (Точки сети, ручной режим, миграции) — устаревшая форма в браузере не должна их затирать
  for (const f of ['enabledRestaurants', 'manualLinks', 'manualFreeze', 'matrixKeysV2', 'matrixHistoryFrozen', 'supplierLinksFromMatrix', 'berryLinksFromMatrix']) delete incoming[f]
  const before = getSettings(req.auth.orgId)
  const next = saveSettings(req.auth.orgId, incoming)
  armSchedule(req.auth.orgId)
  // в журнал — только если что-то реально изменилось (форма сохраняется и при обычной загрузке), без значений (там пароли)
  const changed = Object.keys(incoming).filter((k) => JSON.stringify(before[k] ?? '') !== JSON.stringify(next[k] ?? ''))
  if (changed.length) audit(req, CAT.SYSTEM, 'Изменил настройки подключения', `изменены поля: ${changed.join(', ')}`)
  res.json(maskSecrets(next, req.auth.orgId))
})

app.post('/api/test-connection', requireAuth, requireDeveloper, async (req, res) => {
  const s = getSettings(req.auth.orgId)
  const merged = { ...s, ...req.body, ...iikoLockValues(req.auth.orgId) }
  if (req.body?.password === '********') merged.password = s.password
  if (req.body?.apiLogin === '********') merged.apiLogin = s.apiLogin
  res.json(await testConnection(merged))
})

// «Проверить, что можно тянуть из iiko» — длинная диагностика только на чтение, результат — текстовый отчёт (см. iikoProbe.js).
// Идёт в фоне (занимает минуты), страница опрашивает GET.
const probeJobs = {}
app.post('/api/iiko/probe', requireAuth, requireDeveloper, (req, res) => {
  const orgId = req.auth.orgId
  const old = probeJobs[orgId]
  if (old?.running && Date.now() - old.startedAt < 20 * 60 * 1000) return res.json({ ok: true, running: true }) // старше 20 минут считаем зависшей
  const s = getSettings(orgId)
  if (s.provider !== 'iikoserver') return res.status(400).json({ ok: false, message: 'Проверка работает только с iikoServer (resto API). Сейчас выбран другой источник данных.' })
  if (syncing[orgId]) return res.status(409).json({ ok: false, message: 'Сейчас идёт загрузка данных из iiko — подождите её окончания и запустите проверку снова' })
  const job = { running: true, step: 'Подключаюсь к iiko…', startedAt: Date.now(), text: null, error: null }
  probeJobs[orgId] = job
  runIikoProbe(s, (step) => { job.step = step })
    .then((text) => { job.text = text })
    .catch((e) => { job.error = String(e.message || e) })
    .finally(() => { job.running = false })
  res.json({ ok: true, running: true })
})
app.get('/api/iiko/probe', requireAuth, requireDeveloper, (req, res) => {
  const j = probeJobs[req.auth.orgId]
  if (!j) return res.json({ ok: true, running: false, idle: true })
  res.json({ ok: true, running: j.running, step: j.step, seconds: Math.round((Date.now() - j.startedAt) / 1000), error: j.error, text: j.running ? null : j.text })
})

/**
 * «Показать доступные поля отчёта» в Настройках iiko — вместо того чтобы
 * гадать по одному полю за раз через "Unknown OLAP field", сразу спрашивает
 * у iikoServer, что у него реально есть для этого типа отчёта.
 */
app.get('/api/iiko/olap-columns', requireAuth, requireDeveloper, async (req, res) => {
  const s = getSettings(req.auth.orgId)
  try {
    res.json({ ok: true, columns: await fetchOlapColumns(s, req.query.reportType || 'TRANSACTIONS') })
  } catch (e) {
    res.status(502).json({ ok: false, message: String(e.message || e) })
  }
})

/**
 * «Проверить сырые поля» в Настройках iiko — одноразовая диагностика:
 * Comment не оказался полем с фасовкой/вкусом (живой тест не совпал),
 * так что тащим сразу несколько вероятных полей и несколько строк отчёта,
 * похожих на искомый товар, чтобы увидеть текст глазами вместо того,
 * чтобы перебирать поля по одному через деплой.
 */
app.get('/api/iiko/olap-sample', requireAuth, requireDeveloper, async (req, res) => {
  const s = getSettings(req.auth.orgId)
  try {
    const period = String(req.query.period || resolveLivePeriod(s).period)
    const search = String(req.query.search || 'ягода')
    const extraFields = String(req.query.fields || 'Product.Num,Document,InvoiceDate.Typed,DateTime.DateTyped')
      .split(',').map((f) => f.trim()).filter(Boolean)
    const allTypes = req.query.allTypes === '1'
    const types = String(req.query.types || '').split(',').map((t) => t.trim()).filter(Boolean)
    res.json({ ok: true, rows: await iikoServerOlapSample(s, period, { search, extraFields, allTypes, types }) })
  } catch (e) {
    res.status(502).json({ ok: false, message: String(e.message || e) })
  }
})

/**
 * «Показать типы операций» — дешёвая разведка перед allTypes (см.
 * iikoServerTransactionTypes): агрегат по одному полю TransactionType без
 * разбивки по товарам/складам, должен отвечать быстро даже на всю сеть.
 */
app.get('/api/iiko/olap-types', requireAuth, requireDeveloper, async (req, res) => {
  const s = getSettings(req.auth.orgId)
  try {
    const period = String(req.query.period || resolveLivePeriod(s).period)
    res.json({ ok: true, rows: await iikoServerTransactionTypes(s, period) })
  } catch (e) {
    res.status(502).json({ ok: false, message: String(e.message || e) })
  }
})

app.get('/api/iiko/extra-facts', requireAuth, requireDeveloper, async (req, res) => {
  const s = getSettings(req.auth.orgId)
  try {
    const period = String(req.query.period || resolveLivePeriod(s).period)
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) return res.status(400).json({ ok: false, message: 'Период должен быть в формате ГГГГ-ММ' })
    res.json({ ok: true, period, rows: await iikoServerExtraFacts(s, period) })
  } catch (e) {
    res.status(502).json({ ok: false, message: String(e.message || e) })
  }
})

app.get('/api/iiko/invoice-reconcile', requireAuth, requireDeveloper, async (req, res) => {
  const s = getSettings(req.auth.orgId)
  try {
    const period = String(req.query.period || resolveLivePeriod(s).period)
    res.json({ ok: true, rows: await iikoServerInvoiceReconcile(s, period) })
  } catch (e) {
    res.status(502).json({ ok: false, message: String(e.message || e) })
  }
})

/**
 * «Проверить накладную (XML)» — следующий шаг диагностики: OLAP ни по
 * одному полю не отдал фасовку/вкус (см. olap-sample), а по документации
 * iiko "фасовка" — это выбор при вводе самой накладной, который OLAP
 * (агрегат, всегда в базовых единицах) не видит вовсе. Тащим саму
 * накладную напрямую (documents/export/incomingInvoice, отдельный от OLAP
 * эндпоинт) и возвращаем кусок сырого XML вокруг искомого товара —
 * нужные имена полей будут видны глазами.
 */
app.get('/api/iiko/invoice-sample', requireAuth, requireDeveloper, async (req, res) => {
  const s = getSettings(req.auth.orgId)
  try {
    const period = String(req.query.period || resolveLivePeriod(s).period)
    const search = String(req.query.search || 'ягода')
    res.json({ ok: true, xml: await iikoServerInvoiceSample(s, period, search) })
  } catch (e) {
    res.status(502).json({ ok: false, message: String(e.message || e) })
  }
})

/**
 * «Проверить товар (артикул)» — следующий шаг: сама строка накладной несёт
 * <amountUnit>/<containerId> как голые GUID. Запрашиваем номенклатуру по
 * артикулу товара (см. iikoServerProductByNum) — там должен быть список
 * сконфигурированных для него фасовок/тар с именами, которые и resolve-ят
 * эти GUID в текст типа "брусника".
 */
app.get('/api/iiko/product-sample', requireAuth, requireDeveloper, async (req, res) => {
  const s = getSettings(req.auth.orgId)
  try {
    const num = String(req.query.num || '')
    if (!num) return res.status(400).json({ ok: false, message: 'Нужен артикул (num)' })
    res.json({ ok: true, xml: await iikoServerProductByNum(s, num) })
  } catch (e) {
    // Временно отдаём имя класса ошибки и стек — предыдущие два сообщения
    // ("<!DOCTYPE") и ("не авторизовано" при прямом переходе) не совпали
    // с гипотезами (роут жив, не OOM), так что дальше гадать бессмысленно —
    // нужен настоящий стек, откуда это реально бросается.
    res.status(502).json({ ok: false, message: String(e.message || e), errorName: e?.name, errorStack: String(e?.stack || '').split('\n').slice(0, 6) })
  }
})

/**
 * «Проверить склад (GUID)» — анчоусы на Олово 1 насчитали в разы больше,
 * чем в их же отчёте: подозрение на extractIdNameMap, который считает
 * список складов плоским, хотя corporateItemDto — иерархия подразделений
 * (см. iikoServerStoresSample). Смотрим вживую, что реально за GUID.
 */
/**
 * «Проверить сохранённый датасет» — живая диагностика (assortment-debug)
 * даёт 2000 для анчоусов/Олово 1, а в самом приложении после подтверждённо
 * успешного пересинка (статус без ошибок) всё равно 125000 — расходятся
 * РЕЗУЛЬТАТ синка и его ЖИВАЯ проверка, хотя обе должны считать одно и то
 * же. Смотрим прямо в то, что реально ЛЕЖИТ в датасете после синка — без
 * догадок, тот ли код его посчитал.
 */
app.get('/api/debug/dataset-items', requireAuth, requireDeveloper, (req, res) => {
  if (req.query.period !== undefined && !isValidPeriod(req.query.period)) {
    return res.status(400).json({ ok: false, message: 'period должен быть в формате YYYY-MM или ГГГГ-ММ-ДД..ГГГГ-ММ-ДД' })
  }
  const periods = listDatasetPeriods(req.auth.orgId)
  const period = req.query.period || periods.at(-1)?.period
  if (!period) return res.json({ ok: true, items: [] })
  const needle = String(req.query.search || '').toLowerCase()
  const dataset = getDataset(req.auth.orgId, period)
  const items = []
  for (const r of dataset.restaurants || []) {
    for (const it of r.items || []) {
      if (needle && !String(it.p || '').toLowerCase().includes(needle)) continue
      items.push({ restaurant: r.name, supplier: it.s, product: it.p, pack: it.k, qty: it.q, sum: it.m })
    }
  }
  res.json({ ok: true, period, items })
})

app.get('/api/iiko/stores-sample', requireAuth, requireDeveloper, async (req, res) => {
  const s = getSettings(req.auth.orgId)
  try {
    const search = String(req.query.search || '')
    if (!search) return res.status(400).json({ ok: false, message: 'Нужен текст поиска (search)' })
    res.json({ ok: true, xml: await iikoServerStoresSample(s, search) })
  } catch (e) {
    res.status(502).json({ ok: false, message: String(e.message || e) })
  }
})

/**
 * «Проверить категорию товара» — прямой ответ iiko "в какой категории
 * заведён товар" (см. iikoServerProductCategorySample) — диагностика
 * EXCLUDED_CATEGORIES, без пересинка и без риска временно замусорить
 * живую "Проверку цен" у всех остальных.
 */
app.get('/api/iiko/product-category-sample', requireAuth, requireDeveloper, async (req, res) => {
  const s = getSettings(req.auth.orgId)
  try {
    const search = String(req.query.search || '')
    if (!search) return res.status(400).json({ ok: false, message: 'Нужен текст поиска (search)' })
    res.json(await iikoServerProductCategorySample(s, search))
  } catch (e) {
    res.status(502).json({ ok: false, message: String(e.message || e) })
  }
})

/**
 * «Список исключённых категорий» — весь список товаров, которые сейчас
 * вообще не попадают в Проверку цен из-за категории в номенклатуре (см.
 * iikoServerExcludedCategoryList) — чтобы разобрать его целиком и руками
 * решить, что из этого на самом деле нужно сверять, а не искать по
 * одному названию за раз.
 */
app.get('/api/iiko/excluded-category-list', requireAuth, requireDeveloper, async (req, res) => {
  const s = getSettings(req.auth.orgId)
  try {
    res.json(await iikoServerExcludedCategoryList(s))
  } catch (e) {
    res.status(502).json({ ok: false, message: String(e.message || e) })
  }
})

/**
 * «Проверить разброс по ресторанам» — прогоняет ТУ ЖЕ логику, что и
 * настоящий fetchAssortmentFacts (см. iikoServerAssortmentDebug), для
 * товара по текстовому фильтру, но возвращает КАЖДУЮ строку до
 * схлопывания — чтобы увидеть разом все вклады в сумму по ресторанам/
 * складам, без ручного перебора по одному GUID через окна XML.
 */
app.get('/api/iiko/assortment-debug', requireAuth, requireDeveloper, async (req, res) => {
  const s = getSettings(req.auth.orgId)
  try {
    const period = String(req.query.period || resolveLivePeriod(s).period)
    const search = String(req.query.search || '')
    if (!search) return res.status(400).json({ ok: false, message: 'Нужен текст поиска (search)' })
    res.json(await iikoServerAssortmentDebug(s, period, search))
  } catch (e) {
    res.status(502).json({ ok: false, message: String(e.message || e) })
  }
})

/**
 * Матрица (план-цены) — отдельный источник от iiko, читается напрямую из
 * Google-таблицы через сервисный аккаунт (см. sheets.js). test-connection
 * только проверяет доступ; sync читает таблицу целиком и сохраняет как
 * ЕДИНУЮ актуальную матрицу этой организации (без привязки к месяцу — план-
 * цены сами по себе не "за такой-то период", таблица живая) — дальше
 * /api/matching отдаёт её фронтенду вместо вшитой в код.
 */
// target: 'almaty' (по умолчанию) | 'astana' — какую из двух таблиц
// проверяем/синкаем; у Астаны свой googleSheetId (astanaSheetId), но тот
// же сервисный аккаунт (googleServiceAccountKey), поэтому не отдельные
// настройки целиком, а просто другой sheetId + другой маппинг вкладок.
app.post('/api/matrix/test-connection', requireAuth, requireDeveloper, async (req, res) => {
  const s = getSettings(req.auth.orgId)
  const astana = req.body?.target === 'astana'
  const merged = { ...s, ...req.body }
  if (req.body?.googleServiceAccountKey === '********') merged.googleServiceAccountKey = s.googleServiceAccountKey
  const googleSheetId = astana ? (req.body?.astanaSheetId ?? s.astanaSheetId) : merged.googleSheetId
  res.json(await testSheetsConnection({ googleSheetId, googleServiceAccountKey: merged.googleServiceAccountKey }, astana ? SHEET_TO_RESTAURANT_ASTANA : undefined))
})

// Цены матрицы по периодам (снимки: месяц, неделя, день или любой отрезок) — включены. Аварийно выключить:
// MATRIX_SNAPSHOTS=0 здесь и MATRIX_SNAPSHOTS=false в src/lib/features.ts.
const MATRIX_SNAPSHOTS = process.env.MATRIX_SNAPSHOTS !== '0'

// Листы таблицы, которые не берём (по умолчанию служебные; настраивается в Настройки iiko → «Листы таблицы»)
// Листы = точки; какие НЕ берём — список исключений в Настройки iiko → «Точки сети» (по умолчанию берутся все)
const excludedTabsOf = (settings) => (Array.isArray(settings.excludedTabs) ? settings.excludedTabs : DEFAULT_EXCLUDED_TABS)

// Синки матрицы идут строго по одному: read-modify-write matrix.json иначе терял бы город при параллельных запросах
let matrixSyncQueue = Promise.resolve()
const inMatrixQueue = (fn) => { const run = matrixSyncQueue.then(fn, fn); matrixSyncQueue = run.catch(() => {}); return run }

async function matrixSyncHandler(req, res) {
  const orgId = req.auth.orgId
  const settings = getSettings(orgId)
  const astana = req.body?.target === 'astana'
  const googleSheetId = astana ? settings.astanaSheetId : settings.googleSheetId
  try {
    const sheetMap = astana ? SHEET_TO_RESTAURANT_ASTANA : SHEET_TO_RESTAURANT
    const rawPeriod = MATRIX_SNAPSHOTS ? req.body?.period : undefined
    if (rawPeriod != null && (typeof rawPeriod !== 'string' || !isValidPeriod(rawPeriod))) {
      return res.status(400).json({ ok: false, message: 'Период должен быть месяцем (ГГГГ-ММ, например 2026-06) или отрезком (ГГГГ-ММ-ДД..ГГГГ-ММ-ДД, не длиннее ~3 месяцев)' })
    }
    // Без периода («Обновить матрицу» в «Сохранении матрицы») — таблица города читается в общую матрицу программы (matrix.json) целиком:
    // новые строки добавляются, цены обновляются, удалённые из таблицы строки уходят. Зафиксированные месяцы (снимки) не меняются.
    // С периодом — ФИКСАЦИЯ: Google-таблица НЕ читается, общая матрица города (или одного ресторана) как есть копируется в снимок
    // за этот период. Поэтому перед фиксацией нужно «Обновить матрицу», если таблицу меняли.
    const period = rawPeriod ?? null
    const excludeTabs = excludedTabsOf(settings)
    const keysV2 = settings.matrixKeysV2 === true // включается командой migrate-keys.js после переноса старых связей
    // tab — зафиксировать цены ТОЛЬКО одного ресторана (вкладки таблицы) за период, а не всей сети
    const tab = MATRIX_SNAPSHOTS && typeof req.body?.tab === 'string' && req.body.tab.trim() ? req.body.tab.trim() : null
    if (tab && !period) return res.status(400).json({ ok: false, message: 'Для одного ресторана нужен период' })
    const target = astana ? 'astana' : 'almaty'
    const otherTarget = astana ? 'almaty' : 'astana'
    const otherMap = astana ? SHEET_TO_RESTAURANT : SHEET_TO_RESTAURANT_ASTANA
    if (period) return fixMatrixFromBase(req, res, { orgId, period, tab, target }) // сохранение таблицу не читает — ID таблицы не нужен
    if (!googleSheetId) return res.status(400).json({ ok: false, message: `Не указан ID таблицы (${astana ? 'Астана' : 'Алматы'})` })
    const prev = getMatrix(orgId)
    // имена вкладок другого города — занятые: одноимённая вкладка этого города не должна затереть их
    // (свои вкладки — из sheetMap и прошлых синков этого города — не считаются занятыми)
    const own = new Set([...Object.values(sheetMap), ...(prev?.tabsByTarget?.[target] ?? [])].map(normKey))
    const reserved = [...Object.values(otherMap), ...(prev?.tabsByTarget?.[otherTarget] ?? [])].filter((n) => !own.has(normKey(n)))
    const t0 = Date.now()
    let { matching, summary } = await syncMatrix(
      { googleSheetId, googleServiceAccountKey: settings.googleServiceAccountKey },
      sheetMap,
      reserved,
      { keysV2, excludeTabs },
    )
    if (summary.headerWarnings?.length) console.warn(`[matrix] ${target}: на листах не найдены колонки цены/названия (правее L или переименованы): ${summary.headerWarnings.join(', ')}`)
    console.log(`[matrix] ${target}: таблица прочитана за ${Math.round((Date.now() - t0) / 1000)} с (листов: ${summary.sheets}, строк матрицы: ${summary.rows}, ячеек получено: ${summary.cells ?? '?'})`)
    // Каталог названий iiko: пока колонки D/E/F в таблице есть — запоминаем их; когда их удалят — накладываем каталог.
    // applyCatalog трогает только строки без iiko-названия, поэтому его безопасно применять всегда (в т.ч. к смешанным вкладкам).
    // keysV2 (после migrate-keys.js): строки по ресторану+поставщику+названию (I), колонки D/E/F не читаются — каталог не нужен
    const catalog = keysV2 ? null : getCatalog(orgId)
    if (!keysV2 && !summary.hasIikoNames && !catalog) {
      // Не затираем хорошую матрицу «ободранной»: без каталога синк не делаем вовсе
      return res.status(409).json({ ok: false, message: 'В таблице нет колонки «Наименования как в iiko» (или нет строк матрицы), а каталога названий в программе ещё нет — синк отменён, прежняя матрица сохранена. Сначала синхронизируйте таблицу, пока колонки D/E/F на месте.' })
    }
    if (catalog) {
      matching = applyCatalog(matching, catalog)
      if (!summary.hasIikoNames) { summary.catalogOverlay = true; summary.catalogUnmatched = Object.keys(matching.noIikoName ?? {}).length }
    }
    if (!keysV2 && summary.hasIikoNames) saveCatalog(orgId, mergeCatalog(catalog, matching))
    summary.catalogRows = Object.keys((getCatalog(orgId) ?? {}).rows ?? {}).length
    if (summary.conflicts.length) console.warn(`[matrix] ${target}: пропущены вкладки с занятым названием: ${summary.conflicts.join(', ')}`)
    // Мёрджим с уже сохранённой матрицей, а не перезаписываем — иначе синк
    // Астаны стирал бы уже синканную Алматы (и наоборот), т.к. обе живут в
    // одном файле matrix.json. Рестораны ИМЕННО этого города передаём
    // явно (Object.values(sheetMap)) — mergeMatching полностью заменяет их
    // данные свежими (строка/цена, которую убрали из таблицы, не должна
    // жить в сторонном matrix.json вечно), не трогая другой город.
    // Вкладки, прочитанные в ПРОШЛЫЙ синк этого же города (tabsByTarget), тоже
    // входят в область замены — иначе вкладка, из которой убрали все строки
    // (или удалили целиком), не вычищалась бы из matrix.json никогда.
    const freshNames = Object.values(matching.restaurantNames || {})
    // имена, записанные за обоими городами (старые данные), в область замены не берём — иначе стёрли бы чужой город
    const ownTabs = [...new Set([...(prev?.tabsByTarget?.[target] ?? []), ...freshNames])]
      .filter((n) => freshNames.includes(n) || !(prev?.tabsByTarget?.[otherTarget] ?? []).includes(n))
    const merged = mergeMatching(prev, matching, [...Object.values(sheetMap), ...ownTabs])
    merged.tabsByTarget = { ...(prev?.tabsByTarget ?? {}), [target]: ownTabs }
    merged.allTabsByTarget = { ...(prev?.allTabsByTarget ?? {}), [target]: summary.allTabs ?? [] }
    merged.syncedAt = { ...(prev?.syncedAt ?? {}), [target]: new Date().toISOString() }
    saveMatrix(orgId, merged)
    res.json({ ok: true, target, period: null, ...summary })
  } catch (e) {
    console.warn(`[matrix] ошибка синка: ${String(e.message || e)}`)
    res.status(502).json({ ok: false, message: String(e.message || e) })
  }
}

/**
 * Фиксация матрицы за период БЕЗ чтения Google-таблицы: город (или один ресторан, tab) копируется из общей матрицы программы
 * в снимок периода. Снимок этого периода, если уже есть, служит основой — второй город в нём остаётся как был.
 */
const rowKeys = (m) => [...new Set([...Object.keys(m.planPairs ?? {}), ...Object.keys(m.planPairsByPack ?? {}), ...Object.keys(m.noPriceExact ?? {})])]
function fixMatrixFromBase(req, res, { orgId, period, tab, target }) {
  const base = getMatrix(orgId)
  const names = new Set(Object.values(base?.restaurantNames ?? {}))
  const cityTabs = (base?.tabsByTarget?.[target] ?? []).filter((n) => names.has(n))
  const cityRu = target === 'astana' ? 'Астана' : 'Алматы'
  if (!base || !cityTabs.length) return res.status(409).json({ ok: false, message: `Матрицы (${cityRu}) в программе ещё нет — сначала нажмите «Обновить матрицу» в «Сохранении матрицы»` })
  if (tab) {
    const hit = cityTabs.find((n) => normKey(n) === normKey(tab))
    if (!hit) return res.status(400).json({ ok: false, message: `Вкладки «${tab}» нет в матрице (${cityRu}). Если её недавно добавили в таблицу — нажмите «Обновить матрицу» в «Сохранении матрицы»` })
    const slice = sliceMatching(base, [hit])
    saveMatrixTabSnapshot(orgId, hit, period, slice)
    return res.json({ ok: true, target, period, tab: hit, rows: rowKeys(slice).length, syncedAt: base.syncedAt?.[target] ?? null })
  }
  const prevSnap = getMatrixSnapshot(orgId, period)
  // Своего снимка у периода нет, но на его даты уже действует другой сохранённый (например, сохраняем 3–10 ноя для Алматы, а ноябрь
  // сохранён для Астаны): основой берём ТОТ снимок, и сохранённые в нём города остаются из него (legacy) — иначе новый, более узкий
  // снимок отдал бы другому городу на эти дни живые цены вместо сохранённых.
  let inherited = null
  if (!prevSnap) {
    const r = resolveMatrixFor(orgId, period, { withTabs: false, allowLater: false })
    if (r.snapshotPeriod && r.snapshotPeriod !== period) inherited = getMatrixSnapshot(orgId, r.snapshotPeriod)
  }
  const basis = prevSnap ?? inherited ?? base
  // область замены — и рестораны города, которые были в основе (вкладку удалили из таблицы — её строки не должны остаться в снимке)
  const otherTabs = new Set(Object.entries(basis.tabsByTarget ?? {}).filter(([t]) => t !== target).flatMap(([, v]) => (v ?? []).map(normKey)))
  // старый снимок без tabsByTarget — рестораны города по словарю вкладок (как у «Обновить матрицу»)
  const dictTabs = (t) => [...new Set([...Object.values(t === 'astana' ? SHEET_TO_RESTAURANT_ASTANA : SHEET_TO_RESTAURANT), ...(base.tabsByTarget?.[t] ?? [])])]
  const prevCity = basis.tabsByTarget?.[target] ?? dictTabs(target)
  const replaceTabs = [...new Set([...prevCity.filter((n) => !otherTabs.has(normKey(n))), ...cityTabs])]
  const merged = { ...basis, ...mergeMatching(basis, sliceMatching(base, cityTabs), replaceTabs) }
  // у старого снимка без tabsByTarget вкладки другого города — по словарю (иначе resolveMatrixFor не знал бы, чьи это рестораны)
  const otherT = target === 'astana' ? 'almaty' : 'astana'
  const basisTabs = basis.tabsByTarget ?? { [otherT]: dictTabs(otherT).filter((n) => !cityTabs.some((c) => normKey(c) === normKey(n))) }
  merged.tabsByTarget = { ...basisTabs, [target]: cityTabs }
  merged.allTabsByTarget = { ...(basis.allTabsByTarget ?? {}), [target]: base.allTabsByTarget?.[target] ?? [] }
  {
    // с 3.12.2026 сохраняется не только месяц, но и любой отрезок дат («Сохранение матрицы» → календарь) — отметка ставится всегда.
    // отметки берём только у снимка ЭТОГО же периода; старый снимок без отметок (авто-копия) — цены другого города в нём остаются его (legacyTargets)
    const prevFixed = prevSnap ? (Array.isArray(prevSnap.fixedTargets) ? prevSnap.fixedTargets : null) : []
    merged.fixedTargets = [...new Set([...(prevFixed ?? []), target])]
    if (inherited) {
      // города, сохранённые в унаследованном снимке (его fixedTargets + legacy; у совсем старого снимка — все), остаются его ценами
      // (fixedTargets без legacyTargets — снимок до 29.11.2026: resolveMatrixFor и сейчас берёт из него ВСЕ города, повторяем то же)
      const keepOld = Array.isArray(inherited.fixedTargets)
        ? [...inherited.fixedTargets, ...(Array.isArray(inherited.legacyTargets) ? inherited.legacyTargets : inherited.tabsByTarget ? Object.keys(inherited.tabsByTarget) : ALL_CITIES)]
        : inherited.tabsByTarget ? Object.keys(inherited.tabsByTarget) : ALL_CITIES
      merged.legacyTargets = [...new Set(keepOld)].filter((t) => t !== target)
    } else merged.legacyTargets = prevFixed === null
      ? (prevSnap.tabsByTarget ? Object.keys(prevSnap.tabsByTarget) : ALL_CITIES).filter((t) => t !== target)
      : (Array.isArray(prevSnap?.legacyTargets) ? prevSnap.legacyTargets
        : prevSnap ? (prevSnap.tabsByTarget ? Object.keys(prevSnap.tabsByTarget) : ALL_CITIES) : []).filter((t) => t !== target) // нет legacyTargets — старый снимок: все города его
  }
  merged.legacyTargets = merged.legacyTargets.filter((t) => !merged.fixedTargets.includes(t))
  saveMatrixSnapshot(orgId, period, merged)
  // «весь город» за тот же период перекрывает прежние отдельные фиксации ресторанов этого города за него
  const mine = new Set(cityTabs.map(normKey))
  for (const t of listMatrixTabSnapshots(orgId)) if (t.period === period && mine.has(normKey(t.tab))) deleteMatrixTabSnapshot(orgId, t.tab, t.period)
  const rows = rowKeys(merged).filter((k) => mine.has(k.split('::')[0])).length
  return res.json({ ok: true, target, period, rows, syncedAt: base.syncedAt?.[target] ?? null })
}

// Синк таблицы идёт долго (десяток вкладок + сеть до Google), а перед сервером бывает прокси с коротким
// лимитом — тогда браузер получал не JSON, а страницу ошибки («The string did not match the expected pattern»).
// Поэтому отвечаем сразу «принято», а результат клиент берёт опросом GET /api/matrix/sync-status.
const matrixJobs = {}
function startMatrixJob(req, res) {
  const key = `${req.auth.orgId}:${req.body?.target === 'astana' ? 'astana' : 'almaty'}`
  if (matrixJobs[key]?.running) return res.status(409).json({ ok: false, busy: true, message: 'Обновление матрицы уже выполняется' })
  matrixJobs[key] = { running: true }
  res.json({ ok: true, started: true })
  inMatrixQueue(async () => {
    const out = { code: 200, body: null, status(c) { this.code = c; return this }, json(b) { this.body = b } }
    try { await matrixSyncHandler(req, out) } catch (e) { out.body = { ok: false, message: String(e?.message || e) } }
    matrixJobs[key] = { running: false, result: out.body ?? { ok: false, message: 'Нет ответа' } }
    // в журнал — по итогу: что реально получилось (повторные нажатия, отклонённые запросом «занято» и сбои не дают ложных записей)
    const fix = !!(req.body?.period || req.body?.tab)
    const where = [req.body?.period && isValidPeriod(req.body.period) ? `за ${periodLabelFor(req.body.period)}` : '', req.body?.tab ? `вкладка ${req.body.tab}` : '', req.body?.target ? `таблица ${req.body.target === 'astana' ? 'Астаны' : 'Алматы'}` : ''].filter(Boolean).join(', ')
    if (out.body?.ok) audit(req, fix ? CAT.PRICES : CAT.DATA, fix ? 'Сохранил матрицу' : 'Обновил матрицу из Google-таблицы', where)
    else if (fix) audit(req, CAT.PRICES, 'Не удалось сохранить матрицу', [where, String(out.body?.message || '').slice(0, 150)].filter(Boolean).join(': '))
  })
}
// «Обновить матрицу» (Google-таблица → общая матрица: строки и цены) и ФИКСАЦИЯ матрицы за период (period/tab) —
// ролям 5 и 6 (роли по цифрам, 02.12.2026; у роли 4 и 2 «Сохранения матрицы» нет).
app.post('/api/matrix/sync', requireAuth, requireLevel(5), (req, res, next) => {
  next()
}, startMatrixJob)

app.get('/api/matrix/sync-status', requireAuth, (req, res) => {
  const j = matrixJobs[`${req.auth.orgId}:${req.query.target === 'astana' ? 'astana' : 'almaty'}`]
  res.json(j ? { running: !!j.running, result: j.result ?? null } : { running: false, result: null })
})

app.get('/api/matching', requireAuth, (req, res) => {
  // ?period=YYYY-MM — матрица, действующая для этого месяца (см. resolveMatrixFor);
  // null, если ещё не синхронизировали вообще — фронт сам падает на вшитую матрицу
  const period = MATRIX_SNAPSHOTS && typeof req.query.period === 'string' && isValidPeriod(req.query.period) ? req.query.period : null
  // ?matrix=<период сохранения города> — выбор в календаре месяца (Проверка цен, 13.12.2026): проверить месяц ДРУГОЙ сохранённой
  // матрицей города, задевающей этот месяц (например, «16–30 ноя» вместо «весь ноябрь»). Только существующий снимок, иначе — правило.
  const pickRaw = typeof req.query.matrix === 'string' ? req.query.matrix : ''
  const overlaps = (a, b) => { const x = periodBounds(a), y = periodBounds(b); return x.start <= y.end && y.start <= x.end }
  const forceCity = period && pickRaw && isValidPeriod(pickRaw) && overlaps(pickRaw, period) ? pickRaw : null
  const resolved = resolveMatrixFor(req.auth.orgId, period, { forceCity })
  const { snapshotPeriod, tabSnapshots, fixedCities } = resolved
  const pick = resolved.forced ?? null
  const matching = stripTabs(resolved.matching, excludedTabsOf(getSettings(req.auth.orgId))) // служебные листы в программу не попадают
  res.json(matching ? { ...matching, snapshotPeriod, snapshotLabel: snapshotPeriod ? periodLabelFor(snapshotPeriod) : null, tabSnapshots, fixedCities, matrixPick: pick } : null)
})

const ALL_CITIES = ['almaty', 'astana']

app.delete('/api/matrix/snapshots', requireAuth, requireLevel(5), (req, res) => {
  const period = String(req.query.period ?? '')
  if (!MATRIX_SNAPSHOTS || !isValidPeriod(period)) return res.status(400).json({ ok: false, message: 'Некорректный период' })
  const tab = typeof req.query.tab === 'string' && req.query.tab ? req.query.tab : null
  // удалять любые сохранённые матрицы могут роли 5 и 6 (решение заказчика 5.12.2026)
  // уже удалили (другой пользователь) — удалять нечего, это не ошибка прав
  if (!(tab ? getMatrixTabSnapshot(req.auth.orgId, tab, period) : getMatrixSnapshot(req.auth.orgId, period))) return res.json({ ok: true, missing: true })
  const okDel = tab ? deleteMatrixTabSnapshot(req.auth.orgId, tab, period) : deleteMatrixSnapshot(req.auth.orgId, period)
  if (okDel) audit(req, CAT.PRICES, 'Удалил сохранённую матрицу', `за ${periodLabelFor(period)}${tab ? `, вкладка ${tab}` : ''}`)
  res.json({ ok: okDel })
})
app.get('/api/matrix/snapshots', requireAuth, (req, res) => {
  const orgId = req.auth.orgId
  res.json({
    // fixedTargets — какие города зафиксированы этим снимком за месяц; fixedAt — время записи снимка
    periods: !MATRIX_SNAPSHOTS ? [] : listMatrixSnapshots(orgId).map((p) => ({ period: p, periodLabel: periodLabelFor(p), ...snapshotMeta(orgId, p)})),
    tabs: !MATRIX_SNAPSHOTS ? [] : listMatrixTabSnapshots(orgId).map((t) => ({ ...t, periodLabel: periodLabelFor(t.period), fixedAt: t.fixedAt ?? null })),
    // когда матрица города последний раз обновлялась из Google-таблицы («Обновить») — фиксация берёт именно её
    syncedAt: getMatrix(orgId)?.syncedAt ?? {},
    // у каких городов указана Google-таблица (без самих ID — сотрудник настроек не видит)
    sheets: { almaty: !!getSettings(orgId).googleSheetId, astana: !!getSettings(orgId).astanaSheetId },
    // вкладки городов общей матрицы — «удалить вложенные периоды?» при сохранении города не трогает рестораны другого города
    tabsByTarget: getMatrix(orgId)?.tabsByTarget ?? {},
  })
})

// Справочники: товары и поставщики из всех матриц (общей и зафиксированных), см. unionAllMatrices
app.get('/api/matching-all', requireAuth, (req, res) => {
  const m = stripTabs(unionAllMatrices(req.auth.orgId), excludedTabsOf(getSettings(req.auth.orgId)))
  res.json(m ? { ...m, snapshotPeriod: null, snapshotLabel: null, tabSnapshots: {} } : null)
})


/**
 * «Точки сети» (Настройки iiko): enabled — сейчас показываются в
 * приложении; discovered — реально встречались в закупках этой
 * организации (по сохранённым датасетам всех периодов), но пока не
 * включены. buildDataset (dataset.js) не фильтрует факты по точкам сам —
 * всё, что вернул iiko, уже лежит в датасете, так что "включить" здесь —
 * это только снять фильтр на фронте, без пересинхронизации.
 */
app.get('/api/venues', requireAuth, (req, res) => {
  // all: список не настраивали — показаны ВСЕ точки из закупок (фронт тогда не фильтрует по именам)
  res.json({ enabled: getEnabledRestaurants(req.auth.orgId), all: getSettings(req.auth.orgId).enabledRestaurants == null, discovered: discoverRestaurants(req.auth.orgId) })
})

app.post('/api/venues/enable', requireAuth, requireDeveloper, (req, res) => {
  const name = String(req.body?.name || '').trim()
  if (!name) return res.status(400).json({ ok: false, message: 'Не указано название точки' })
  const enabled = enableRestaurant(req.auth.orgId, name)
  audit(req, CAT.SYSTEM, 'Включил точку сети', name)
  res.json({ enabled, all: false, discovered: discoverRestaurants(req.auth.orgId) })
})

app.post('/api/venues/disable', requireAuth, requireDeveloper, (req, res) => {
  const name = String(req.body?.name || '').trim()
  if (!name) return res.status(400).json({ ok: false, message: 'Не указано название точки' })
  const enabled = disableRestaurant(req.auth.orgId, name)
  audit(req, CAT.SYSTEM, 'Выключил точку сети', name)
  res.json({ enabled, all: false, discovered: discoverRestaurants(req.auth.orgId) })
})

/**
 * Полный бэкап данных организации (датасеты+матрицы за все периоды,
 * venues.json, включённые точки, статус, правки) — ДО «Сбросить всё»,
 * чтобы было куда вернуться. Настройки подключения к iiko/Google сюда не
 * входят (их не трогаем ни при экспорте, ни при сбросе — см. store.js).
 */
app.get('/api/org-data/export', requireAuth, requireDeveloper, (req, res) => {
  try {
    const out = { ...exportOrgData(req.auth.orgId), edits: editsDb.getEditsForOrg(req.auth.orgId) }
    audit(req, CAT.SYSTEM, 'Скачал выгрузку правок')
    res.json(out)
  } catch (e) {
    res.status(500).json({ ok: false, message: String(e?.stack || e?.message || e) })
  }
})

// Полная копия ВСЕЙ папки данных (включая пароли и ключи) — для переноса на другой компьютер / бэкапа с возможностью восстановления.
app.get('/api/org-data/full-export', requireAuth, requireDeveloper, (req, res) => {
  try {
    const withSecrets = req.query.secrets !== '0' // ?secrets=0 — копия без паролей и пользователей (можно отправлять разработчику)
    const tar = buildDataTar(withSecrets, req.auth.orgId, { orgs: listOrgs(), users: listUsersByOrg(req.auth.orgId) }) // только своя организация
    audit(req, CAT.SYSTEM, 'Скачал резервную копию', withSecrets ? 'с паролями и доступами' : 'без паролей')
    res.set({ 'Content-Type': 'application/x-tar', 'Content-Disposition': `attachment; filename="${withSecrets ? 'restore.tar' : 'data-no-passwords.tar'}"`, 'Content-Length': String(tar.length) })
    res.send(tar)
  } catch (e) {
    res.status(500).json({ ok: false, message: String(e?.message || e) })
  }
})

/**
 * Полный сброс данных организации — факты закупок и матрицы за все
 * периоды, список включённых точек, все ручные правки. Настройки
 * подключения не трогаем. Безвозвратно — кнопка на фронте перед вызовом
 * должна явно предупредить и посоветовать сначала скачать бэкап выше.
 */
app.post('/api/org-data/reset', requireAuth, requireDeveloper, (req, res) => {
  try {
    resetOrgData(req.auth.orgId)
    editsDb.resetEdits(req.auth.orgId)
    audit(req, CAT.SYSTEM, 'Сбросил данные организации', 'закупки, матрицы, правки')
    res.json({ ok: true })
  } catch (e) {
    res.status(500).json({ ok: false, message: String(e?.stack || e?.message || e) })
  }
})

// «Стереть всё, кроме подключения»: закупки, матрицы, снимки, каталог, точки, правки/привязки и настройки (кроме доступов к iiko и Google).
// Вернуть всё можно из ранее скачанной копии (restore.tar): Резервная копия → «Восстановить всё из копии».
app.post('/api/org-data/wipe', requireAuth, requireDeveloper, (req, res) => {
  try {
    const backup = wipeOrgKeepConnection(req.auth.orgId, (file) => editsDb.backupDbTo(file))
    editsDb.resetEdits(req.auth.orgId)
    audit(req, CAT.SYSTEM, 'Стёр все данные, кроме подключения')
    console.log(`[wipe] организация ${req.auth.orgId}: стёрто всё, кроме подключения; копия — data/${backup}`)
    res.json({ ok: true, backup })
  } catch (e) {
    res.status(500).json({ ok: false, message: String(e?.message || e) })
  }
})

// «Восстановить всё из копии»: из restore.tar (полная копия папки данных) разом возвращается всё для ЭТОЙ организации — закупки, матрицы и
// снимки, каталог, точки, настройки, правки/привязки, доступы к iiko/Google (группой — только если группа в копии полная, иначе остаётся
// нынешняя) и пользователи (недостающие добавляются; существующие и их пароли не меняются).
app.post('/api/org-data/restore', requireAuth, requireDeveloper, express.raw({ type: () => true, limit: '600mb' }), (req, res) => {
  const tmp = joinPath(tmpdir(), `pricecheck-restore-${Date.now()}.db`)
  try {
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ ok: false, message: 'Файл не получен' })
    const orgId = req.auth.orgId
    const files = readTarFiles(req.body, (n) => /^orgs\/[^/]+\/[^/]+$/.test(n) || n === 'edits.db' || n === 'users.json')
    const srcOrgs = new Set([...files.keys()].filter((n) => n.startsWith('orgs/')).map((n) => n.split('/')[1]))
    // копия этой организации (по id), иначе единственная в файле
    const srcOrg = srcOrgs.has(orgId) ? orgId : (srcOrgs.size === 1 ? [...srcOrgs][0] : null)
    if (!srcOrg) return res.status(400).json({ ok: false, message: srcOrgs.size ? 'В копии несколько организаций, и нет вашей — восстановление остановлено.' : 'В файле нет данных организации — это не restore.tar.' })
    const dir = resolvePath(orgDataDir(orgId))
    // 1) всё проверяем ДО записи: известные имена файлов, корректный JSON, база правок читается — иначе ничего не меняем
    const KNOWN = /^(settings|status|venues|matrix|catalog)\.json$|^dataset-[\w.-]+\.json$|^matrixsnap-[\w.-]+\.json$|^matrixtab-[\w.-]+\.json$/
    const plan = []
    let savedSettings = null
    for (const [name, data] of files) {
      if (!name.startsWith(`orgs/${srcOrg}/`)) continue
      const rel = name.slice(`orgs/${srcOrg}/`.length)
      if (!KNOWN.test(rel)) continue
      let parsed
      try { parsed = JSON.parse(data.toString('utf8')) } catch { return res.status(400).json({ ok: false, message: `Файл «${rel}» в копии повреждён — ничего не восстановлено.` }) }
      if (rel === 'settings.json') savedSettings = parsed
      else plan.push({ target: resolvePath(dir, rel), data })
    }
    if (!plan.length && !savedSettings) return res.status(400).json({ ok: false, message: 'В копии нет данных этой организации.' })
    let backupUsers = null
    const usersFile = files.get('users.json')
    if (usersFile) { try { backupUsers = JSON.parse(usersFile.toString('utf8')) } catch { return res.status(400).json({ ok: false, message: 'Список пользователей в копии повреждён — ничего не восстановлено.' }) } }
    let edits = null
    const db = files.get('edits.db')
    if (db) {
      writeFileSync(tmp, db)
      try { edits = editsDb.readEditsFromFile(tmp, srcOrg) } catch (e) { return res.status(400).json({ ok: false, message: `База привязок в копии не читается (${String(e?.message || e)}) — ничего не восстановлено.` }) }
    }
    // 2) заменяем: сначала убираем текущие файлы данных, чтобы не осталось лишнего, потом пишем из копии
    clearOrgFiles(orgId)
    const current = getSettings(orgId)
    let connection = false
    for (const { target, data } of plan) {
      if (!target.startsWith(dir + sep)) continue
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, data)
    }
    if (savedSettings) {
      // доступы берутся из копии ГРУППАМИ и только если в копии группа полная (иначе вышла бы смесь чужого адреса с нынешним паролем);
      // неполная группа (копия «без паролей») — остаётся нынешней целиком
      const okVal = (x) => typeof x === 'string' && x.trim() && x !== '********'
      const sv = savedSettings
      const groups = [
        { keys: ['provider', 'serverUrl', 'login', 'password', 'apiLogin', 'organizationId'], complete: !iikoLocked(orgId) && ((okVal(sv.serverUrl) && okVal(sv.login) && okVal(sv.password)) || (okVal(sv.apiLogin) && okVal(sv.organizationId))) },
        { keys: ['googleServiceAccountKey', 'googleSheetId'], complete: okVal(sv.googleServiceAccountKey) && okVal(sv.googleSheetId) },
        { keys: ['astanaSheetId'], complete: okVal(sv.astanaSheetId) },
      ]
      const next = { ...savedSettings }
      for (const g of groups) {
        if (g.complete) connection = true
        else for (const k of g.keys) { if (current[k] !== undefined) next[k] = current[k]; else delete next[k] }
      }
      saveSettings(orgId, next)
    }
    if (edits) editsDb.replaceAllEdits(orgId, edits)
    // отметки строк из копии могут лежать на ключах прежних загрузок — сразу переносим на нынешние строки (иначе ждали бы перезапуска)
    if (edits) remapAllMarks(orgId)
    // пользователи из копии: добавляются недостающие, существующие и пароли входа не трогаются
    const usersAdded = backupUsers ? restoreUsersFromBackup(orgId, srcOrg, backupUsers) : 0
    const written = plan.length + (savedSettings ? 1 : 0)
    armSchedule(orgId)
    console.log(`[restore] организация ${orgId}: получено ${Math.round(req.body.length / 1048576)} МБ, восстановлено файлов ${written}${edits ? ' и привязки' : ''}`)
    audit(req, CAT.SYSTEM, 'Восстановил данные из копии', `файлов: ${written}`)
    res.json({ ok: true, files: written, edits: !!edits, connection, users: usersAdded, periods: listDatasetPeriods(orgId).length })
  } catch (e) {
    res.status(500).json({ ok: false, message: String(e?.message || e) })
  } finally {
    try { unlinkSync(tmp) } catch { /* временного файла может не быть */ }
  }
})

app.get('/api/edits', requireAuth, (req, res) => res.json(editsDb.getEditsForOrg(req.auth.orgId)))

// Explicit full restore (used by "Импорт") — everyone else's правки go
// through /api/edits/op below, which applies one targeted change at a time
// so two people editing different things never clobber each other.
// requireAdmin — это полная ЗАМЕНА всех правок организации сразу (не одна
// правка), та же чувствительность, что у /api/org-data/reset ниже, который
// уже requireAdmin — обычный сотрудник не должен мочь одним запросом стереть
// переименования/комментарии/цвета, которые накопили все остальные.
app.put('/api/edits', requireAuth, requireAdmin, (req, res) => {
  editsDb.replaceAllEdits(req.auth.orgId, req.body || {})
  remapAllMarks(req.auth.orgId)
  audit(req, CAT.EDITS, 'Импортировал правки целиком', 'заменены все правки организации')
  res.json({ ok: true })
})

// Отметки строк (цвет, заметка, скрытие, выбор варианта) со страницы, открытой ДО повторной загрузки месяца, приходят со старым ключом
// (кол-во/сумма с тех пор другие). Угадывать, на какую нынешнюю строку их положить, сервер НЕ пытается (ревью 18.12.2026: угадывание
// затирало чужие отметки и склеивало разные строки) — отвечает 409 «данные обновились», страница перечитывает данные и просит отметить ещё раз.
const markIdxCache = new Map()
function markIndexFor(orgId, period) {
  if (!/^\d{4}-\d{2}$/.test(period)) return null
  const mtime = datasetMtime(orgId, period)
  if (!mtime) return null
  const id = `${orgId}\u0001${period}`
  let c = markIdxCache.get(id)
  if (!c || c.mtime !== mtime) { c = { mtime, index: editsDb.markIndexOf(period, getDataset(orgId, period)) }; markIdxCache.set(id, c) }
  return c.index
}
const MARK_OPS = { setRowColor: 'row_colors', setRowComment: 'row_comments', setHiddenLoss: 'hidden_losses', setAmbiguousChoice: 'ambiguous_choices' }
// пустая или нечитаемая загрузка (0 строк) — ничего не считаем устаревшим, иначе за этот месяц нельзя было бы отметить ни одну строку
const isDeadMarkKey = (orgId, key) => { const idx = markIndexFor(orgId, String(key || '').split('::')[0]); return !!idx && idx.keys.size > 0 && !idx.keys.has(String(key)) }
// сняли отметку с живой строки — убираем её копии на ключах прежних загрузок той же позиции (иначе перенос вернул бы её); только если
// позиция в загрузке одна (иначе копии могли принадлежать другой строке)
// was — снятое значение: если строк у позиции несколько, убираем только копии с ТЕМ ЖЕ значением (остальные могли быть у другой строки)
function clearedMark(table, orgId, key, was) {
  const idx = markIndexFor(orgId, String(key || '').split('::')[0])
  if (!idx || !idx.keys.has(key)) return
  const single = (idx.byBase.get(editsDb.markBaseOf(key)) || []).length === 1
  if (!single && was == null) return
  editsDb.clearOldMarkCopies(table, orgId, key, idx.keys, single ? null : was)
}
// уборка копий — вспомогательная: её сбой не должен превращать уже записанную отметку в «не сохранено»
const safeCleared = (...args) => { try { clearedMark(...args) } catch (e) { console.error('[marks] не удалось убрать старые копии отметки', e) } }
const wasOf = (type, was) => was == null ? null : type === 'setAmbiguousChoice' ? `${Number(was?.price)}|${was?.label ?? ''}` : type === 'setHiddenLoss' ? '1' : type === 'setRowComment' ? String(was).trim() : String(was)
function remapAllMarks(orgId) {
  try { for (const { period } of listDatasetPeriods(orgId)) editsDb.remapRowMarks(orgId, period, getDataset(orgId, period)) }
  catch (e) { console.error('[marks] не удалось перенести отметки строк', e) }
}
const EDIT_OPS = {
  renameProduct: (orgId, { original, name }) => editsDb.renameProduct(orgId, original, name),
  renameSupplier: (orgId, { original, name }) => editsDb.renameSupplier(orgId, original, name),
  setVenue: (orgId, { restaurant, patch }) => editsDb.setVenue(orgId, restaurant, patch),
  clearVenue: (orgId, { restaurant }) => editsDb.clearVenue(orgId, restaurant),
  addVenue: (orgId, { name, patch }) => editsDb.addVenue(orgId, name, patch),
  removeVenue: (orgId, { name }) => editsDb.removeVenue(orgId, name),
  acknowledgeSupplier: (orgId, { rawName }) => editsDb.acknowledgeSupplier(orgId, rawName),
  unacknowledgeSupplier: (orgId, { rawName }) => editsDb.unacknowledgeSupplier(orgId, rawName),
  setProductPackOverride: (orgId, { product, value }) => editsDb.setProductPackOverride(orgId, product, value),
  setPackAlias: (orgId, { key, value }) => editsDb.setPackAlias(orgId, key, value),
  setProductLink: (orgId, { key, value }) => editsDb.setProductLink(orgId, key, value),
  setProductLinks: (orgId, { items }) => editsDb.setProductLinks(orgId, items),
  setSupplierLinks: (orgId, { items }) => editsDb.setSupplierLinks(orgId, items),
  setPlanOverride: (orgId, { key, value }) => editsDb.setPlanOverride(orgId, key, value),
  setRowComment: (orgId, { key, value, was }) => { editsDb.setRowComment(orgId, key, value); if (!String(value ?? '').trim()) safeCleared('row_comments', orgId, key, wasOf('setRowComment', was)) },
  setRowColor: (orgId, { key, value, was }) => { editsDb.setRowColor(orgId, key, value); if (value == null) safeCleared('row_colors', orgId, key, wasOf('setRowColor', was)) },
  ackMarkChange: (orgId, { key }) => editsDb.ackMarkChange(orgId, key),
  setRowPack: (orgId, { key, value }) => editsDb.setRowPack(orgId, key, value),
  setHiddenLoss: (orgId, { key, value, was }) => { editsDb.setHiddenLoss(orgId, key, value); if (value !== true) safeCleared('hidden_losses', orgId, key, wasOf('setHiddenLoss', was)) },
  setAmbiguousChoice: (orgId, { key, value, was }) => { editsDb.setAmbiguousChoice(orgId, key, value); if (value == null) safeCleared('ambiguous_choices', orgId, key, wasOf('setAmbiguousChoice', was)) },
  reset: (orgId) => editsDb.resetEdits(orgId),
}

app.post('/api/edits/op', requireAuth, requireLevel(5), (req, res) => {
  const { type, ...payload } = req.body || {}
  // EDIT_OPS — обычный объектный литерал, поэтому 'constructor'/'toString'/
  // 'hasOwnProperty' и т.п. без этой проверки резолвились бы в методы
  // Object.prototype вместо undefined — apply(orgId, payload) на них сейчас
  // безвредно (просто no-op), но это случайность, не гарантия.
  const apply = Object.prototype.hasOwnProperty.call(EDIT_OPS, type) ? EDIT_OPS[type] : undefined
  if (!apply) return res.status(400).json({ ok: false, message: `Неизвестная операция: ${type}` })
  // 'reset' стирает ВСЕ правки организации сразу (не одну строку, как
  // остальные операции здесь) — та же чувствительность, что у
  // /api/org-data/reset, который уже requireAdmin. Остальные правки (привязки, покраска, заметки) — ролям 5 и 6
  // (requireLevel(5) на роуте); роль 4 только смотрит, роль 2 «Проверки цен» и «Справочников» не видит.
  if (type === 'reset' && !(req.auth.level >= 6)) {
    return res.status(403).json({ ok: false, message: 'Только для роли 6' })
  }
  // отметка на строку, которой в загрузке месяца уже нет (страница открыта до перезагрузки месяца) — не пишем, страница перечитает данные
  if (MARK_OPS[type] && isDeadMarkKey(req.auth.orgId, payload.key)) {
    // СНЯТИЕ отметки со старой страницы, когда старая запись ещё лежит и это та самая отметка (was), — снимаем её. Если отметку уже
    // перенесли на нынешнюю строку, сервер её там НЕ снимает (не может доказать, что это та же, а не чужая) — 409, человек снимет на
    // перечитанной странице
    const removing = (type === 'setHiddenLoss' && payload.value !== true) || (type === 'setRowComment' && !String(payload.value ?? '').trim()) || ((type === 'setRowColor' || type === 'setAmbiguousChoice') && payload.value == null)
    const table = MARK_OPS[type], orgId = req.auth.orgId
    if (payload.was !== undefined && payload.was !== null) {
      const was = type === 'setAmbiguousChoice' ? `${Number(payload.was?.price)}|${payload.was?.label ?? ''}` : type === 'setHiddenLoss' ? '1' : type === 'setRowComment' ? String(payload.was).trim() : String(payload.was)
      const deadVal = editsDb.markValue(table, orgId, String(payload.key))
      // старая запись ещё лежит и это та самая отметка: её СНЯТИЕ — снимаем (200); изменение не пишем — 409, ставят на перечитанной странице
      if (removing && deadVal != null && deadVal === was) {
        try { apply(orgId, { key: payload.key, value: null }); auditEdit(req, type, payload); return res.json({ ok: true }) }
        catch (err) { return res.status(500).json({ ok: false, message: String(err?.message || err) }) }
      }
    }
    return res.status(409).json({ ok: false, stale: true, message: 'Данные месяца обновились — строка изменилась. Обновите страницу и отметьте ещё раз.' })
  }
  try {
    apply(req.auth.orgId, payload)
    auditEdit(req, type, payload)
    res.json({ ok: true })
  } catch (err) {
    res.status(500).json({ ok: false, message: String(err?.message || err) })
  }
})

/* ---------- локальный режим: сервер сам отдаёт сайт (без nginx) ---------- */
// STATIC_DIR — папка с собранным фронтендом (dist). Задан в «локальной установке» на одном компьютере:
// тогда сайт и API работают с одного адреса/порта, и открыть его можно с любого компьютера в той же сети.
const STATIC_DIR = process.env.STATIC_DIR
if (STATIC_DIR && existsSync(joinPath(STATIC_DIR, 'index.html'))) {
  app.use(express.static(STATIC_DIR, {
    setHeaders: (res, filePath) => {
      if (filePath.includes('/assets/') || filePath.includes('\\assets\\')) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
      else res.setHeader('Cache-Control', 'no-cache, must-revalidate')
    },
  }))
  // любая не-API страница — index.html (SPA)
  app.get(/^\/(?!api\/).*/, (_req, res) => res.sendFile(joinPath(STATIC_DIR, 'index.html')))
}

/* ---------- scheduler (one cron task per org) ---------- */

const CRON = { hourly: '0 * * * *', daily: '0 3 * * *', weekly: '0 3 * * 1', monthly: '0 3 1 * *' }
const tasks = {}

function describeSchedule(orgId) {
  const s = getSettings(orgId)
  return { autoEnabled: s.autoEnabled, interval: s.interval }
}
function armSchedule(orgId) {
  if (tasks[orgId]) { tasks[orgId].stop(); delete tasks[orgId] }
  const s = getSettings(orgId)
  if (!s.autoEnabled) return
  const expr = CRON[s.interval] || CRON.daily
  tasks[orgId] = cron.schedule(expr, () => {
    runSync(orgId, 'schedule').catch((e) => console.error('runSync (cron): необработанная ошибка', e))
  }, { timezone: process.env.TZ || 'Asia/Almaty' })
}

const PORT = process.env.PORT || 8090
app.listen(PORT, () => {
  for (const org of listOrgs()) armSchedule(org.id)
  console.log(`pricecheck-api on :${PORT} (${listOrgs().length} орг., мультитенант)`)
  if (STATIC_DIR) {
    const ips = Object.values(networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address)
    console.log(`Откройте в браузере: http://localhost:${PORT}`)
    for (const ip of ips) console.log(`Для других компьютеров в этой сети:  http://${ip}:${PORT}`)
  }
})
