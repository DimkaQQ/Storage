import { getUser } from './store.js'
import { roleLevel } from './roles.js'
import bcrypt from 'bcryptjs'
import jwt from 'jsonwebtoken'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DATA_DIR = process.env.DATA_DIR || join(__dirname, '..', 'data')
const SECRET_PATH = join(DATA_DIR, 'jwt-secret.txt')

/** A stable signing secret across restarts — env var wins, else persisted to disk once. */
function loadSecret() {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET
  if (existsSync(SECRET_PATH)) return readFileSync(SECRET_PATH, 'utf8').trim()
  const secret = randomBytes(48).toString('hex')
  writeFileSync(SECRET_PATH, secret)
  return secret
}
const SECRET = loadSecret()
const EXPIRY = '30d'

export const hashPassword = (password) => bcrypt.hashSync(password, 10)
export const verifyPassword = (password, hash) => bcrypt.compareSync(password, hash)

export function signToken(user) {
  return jwt.sign({ sub: user.id, orgId: user.orgId, role: user.role, email: user.email, tv: Number(user.tokenVersion) || 0 }, SECRET, { expiresIn: EXPIRY })
}

export function verifyToken(token) {
  try { return jwt.verify(token, SECRET) } catch { return null }
}

/** Express middleware: requires a valid Bearer token, attaches req.auth = {id, orgId, role, email}. */
export function requireAuth(req, res, next) {
  const header = req.headers.authorization || ''
  const token = header.startsWith('Bearer ') ? header.slice(7) : null
  const payload = token && verifyToken(token)
  if (!payload) return res.status(401).json({ ok: false, message: 'Не авторизовано' })
  // Роль берём из актуальной записи пользователя, а не из токена: смена роли в «Команде» действует сразу, удалённый — выходит
  const user = getUser(payload.sub)
  if (!user || user.orgId !== payload.orgId || (Number(payload.tv) || 0) !== (Number(user.tokenVersion) || 0)) return res.status(401).json({ ok: false, message: 'Не авторизовано' })
  const level = roleLevel(user.role)
  req.auth = { id: user.id, orgId: user.orgId, role: level, level, email: user.email }
  next()
}

/** Express middleware (после requireAuth): роль не ниже n (см. roles.js). */
export const requireLevel = (n) => (req, res, next) => {
  if (!(req.auth?.level >= n)) return res.status(403).json({ ok: false, message: 'Недостаточно прав для этого действия' })
  next()
}

/** Express middleware: только роль 6 («Команда», журнал, настройки). */
export const requireAdmin = (req, res, next) => {
  if (!(req.auth?.level >= 6)) return res.status(403).json({ ok: false, message: 'Только для роли 6' })
  next()
}

/**
 * «Разработчик» = администратор. Пароля и ключа нет (решение заказчика): кнопка «Для разработчика» в «Ценах на период» просто
 * показывает скрытые разделы (доступы, точки сети, автообновление, резервные копии) администратору; сотрудникам они закрыты на сервере.
 */
export function isDeveloper(user) {
  return !!user && roleLevel(user.role) >= 6
}

/** Express middleware (после requireAuth): только разработчик. Проверяется по актуальной записи пользователя, а не по токену входа. */
export function requireDeveloper(req, res, next) {
  const user = getUser(req.auth?.id)
  if (!isDeveloper(user)) return res.status(403).json({ ok: false, message: 'Только для разработчика' })
  next()
}
