import { createContext, useCallback, useContext, useEffect, useState, ReactNode } from 'react'
import { clearLocalEditsCache } from './edits'
import { DEFAULT_RESTAURANT_SCOPE, setRestaurantScope } from './data'

const TOKEN_KEY = 'pricecheck-token'

/** email — это ЛОГИН (историческое имя поля); role — цифра 6/5/4/2 (см. server/src/roles.js) */
export interface AuthUser { id: string; email: string; orgId: string; role: number; developer?: boolean }

/**
 * Что разрешено роли (решение заказчика 2 декабря 2026). 6 — всё; 5 — без «Команды»; 4 — без «Сохранения матрицы» и «Команды»,
 * «Проверка цен» и «Справочники» только смотреть (+ «Обновить iiko»); 2 — только «Анализ потерь» и «Динамика цен».
 * Старые 'admin'/'employee' (если сервер ещё старый) = 6/5. Сервер проверяет то же самое сам.
 */
export const levelOf = (u: { role?: unknown } | null | undefined): number => {
  const r = u?.role
  if (r === 'admin') return 6
  if (r === 'employee') return 5
  const n = Number(r)
  return [6, 5, 4, 2].includes(n) ? n : 2
}
export const can = {
  team: (l: number) => l >= 6,          // «Команда», журнал, разделы разработчика
  matrix: (l: number) => l >= 5,        // «Сохранение матрицы»
  edit: (l: number) => l >= 5,          // покраска, заметки, выбор варианта, правки Справочников
  priceCheck: (l: number) => l >= 4,    // «Проверка цен», «Справочники» (просмотр); «Обновить iiko» — все роли
}
export const ROLE_INFO: { level: number; title: string; hint: string }[] = [
  { level: 6, title: 'Роль 6', hint: 'Все вкладки' },
  { level: 5, title: 'Роль 5', hint: 'Всё, кроме «Команды»' },
  { level: 4, title: 'Роль 4', hint: 'Без «Сохранения матрицы» и «Команды»; «Проверка цен» и «Справочники» — только смотреть' },
  { level: 2, title: 'Роль 2', hint: 'Только «Анализ потерь» и «Динамика цен»' },
]

export const getToken = () => { try { return localStorage.getItem(TOKEN_KEY) } catch { return null } }
export const authHeaders = (): Record<string, string> => {
  const t = getToken()
  return t ? { Authorization: `Bearer ${t}` } : {}
}

interface Ctx {
  user: AuthUser | null
  loading: boolean
  login: (email: string, password: string) => Promise<{ ok: boolean; message?: string }>
  logout: () => void
  changePassword: (currentPassword: string, newPassword: string) => Promise<{ ok: boolean; message?: string }>
}

const AuthContext = createContext<Ctx | null>(null)

// Правки (localStorage) держатся отдельным ключом, общим для браузера, а не
// по организации/пользователю — EditsProvider монтируется заново при каждом
// входе, так что без явной очистки на общем компьютере смена аккаунта на
// другую организацию первое время (а при сбое /api/edits — и дольше)
// показывала бы чужие правки поверх данных новой организации. Чистим и при
// явном logout(), и здесь — когда сохранённый токен оказался невалиден/
// истёк (та же смена личности, просто без клика «Выйти»).
//
// RESTAURANT_SCOPE — та же ловушка, но с другой стороны: это модульная
// переменная в lib/data.ts (не React state), выставленная предыдущим
// loadVenues() ДО logout — сама она не сбрасывается ни при перемонтировании
// EditsProvider, ни от очистки localStorage выше. Без сброса здесь новая
// EditsProvider короткое время (до своего loadVenues()) считала бы список
// точек ПРЕЖНЕЙ организации — сбрасываем на дефолт, чтобы в этот момент
// показывался нейтральный дефолтный список, а не чужой.
function clearLocalSession() {
  try { localStorage.removeItem(TOKEN_KEY); localStorage.removeItem('pricecheck-dev-ui') } catch { /* ignore */ }
  clearLocalEditsCache()
  setRestaurantScope(DEFAULT_RESTAURANT_SCOPE)
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    const token = getToken()
    if (!token) { setLoading(false); return }
    fetch('/api/auth/me', { headers: authHeaders() })
      .then((r) => (r.ok ? r.json() : null))
      .then((u) => { if (!u) clearLocalSession(); setUser(u) })
      .catch(() => setUser(null))
      .finally(() => setLoading(false))
  }, [])

  const login = useCallback(async (email: string, password: string) => {
    try {
      const r = await fetch('/api/auth/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ login: email, password }),
      })
      const data = await r.json()
      if (!r.ok || !data.ok) return { ok: false, message: data.message || 'Не удалось войти' }
      // Отдельный try — сервер уже принял логин (r.ok/data.ok выше), и его
      // не нужно превращать в "Сервер недоступен", если именно запись в
      // localStorage бросит (приватный режим браузера, запрещённое хранение
      // и т.п.): без токена сессия просто не переживёт перезагрузку
      // страницы, но вход в ЭТОТ раз всё равно должен пройти — раньше это
      // исключение ловилось общим catch ниже и выдавало ложную ошибку
      // сервера при реально успешном логине.
      try { localStorage.setItem(TOKEN_KEY, data.token) } catch { /* сессия не переживёт перезагрузку страницы, не более */ }
      setUser(data.user)
      return { ok: true }
    } catch {
      return { ok: false, message: 'Сервер недоступен' }
    }
  }, [])

  const logout = useCallback(() => {
    clearLocalSession()
    setUser(null)
  }, [])

  const changePassword = useCallback(async (currentPassword: string, newPassword: string) => {
    try {
      const r = await fetch('/api/auth/change-password', {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ currentPassword, newPassword }),
      })
      const data = await r.json()
      return r.ok && data.ok ? { ok: true } : { ok: false, message: data.message || 'Не удалось сменить пароль' }
    } catch {
      return { ok: false, message: 'Сервер недоступен' }
    }
  }, [])

  return <AuthContext.Provider value={{ user, loading, login, logout, changePassword }}>{children}</AuthContext.Provider>
}

export function useAuth() {
  const c = useContext(AuthContext)
  if (!c) throw new Error('useAuth must be used within AuthProvider')
  return c
}
