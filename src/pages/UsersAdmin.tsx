import { useEffect, useState } from 'react'
import { fetchUsers, addUser, removeUser, updateUser, TeamUser } from '../lib/api'
import { useAuth, ROLE_INFO } from '../lib/auth'
import { Section } from '../components/ui'
import AuditLog from '../components/AuditLog'
import { IPlus, ITrash, IUser } from '../components/icons'

export default function UsersAdmin() {
  const { user: me, changePassword } = useAuth()
  const [view, setView] = useState<'team' | 'log'>('team')
  const [users, setUsers] = useState<TeamUser[] | null>(null)
  const [addOpen, setAddOpen] = useState(false)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [role, setRole] = useState(4)
  const [pwFor, setPwFor] = useState<string | null>(null) // кому задаём новый пароль
  const [pwNew, setPwNew] = useState('')
  const [rowMsg, setRowMsg] = useState<{ id: string; ok: boolean; text: string } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const [curPw, setCurPw] = useState('')
  const [newPw, setNewPw] = useState('')
  const [pwMsg, setPwMsg] = useState<{ ok: boolean; text: string } | null>(null)

  const load = () => fetchUsers().then(setUsers)
  useEffect(() => { load() }, [])

  const submitAdd = async () => {
    if (!email.trim() || password.length < 6) { setError('Нужны логин и пароль от 6 символов'); return }
    setBusy(true)
    const res = await addUser(email.trim(), password, role)
    setBusy(false)
    if (!res.ok) { setError(res.message || 'Не удалось добавить'); return }
    setEmail(''); setPassword(''); setRole(4); setAddOpen(false); setError(null)
    load()
  }

  const submitRemove = async (id: string) => {
    if (!confirm('Удалить этого пользователя? Он больше не сможет войти.')) return
    // Админ только что явно подтвердил удаление через confirm() выше — если
    // оно не удалось (сеть, или сервер отказал — напр. "нельзя удалить
    // самого себя"), молчать не стоит: раньше строка просто остаётся как
    // была, без единого объяснения почему.
    if (await removeUser(id)) load()
    else alert('Не удалось удалить пользователя — проверьте соединение и попробуйте снова.')
  }

  const changeRole = async (u: TeamUser, level: number) => {
    const res = await updateUser(u.id, { role: level })
    setRowMsg(res.ok ? { id: u.id, ok: true, text: `Теперь роль ${level}` } : { id: u.id, ok: false, text: res.message || 'Не получилось' })
    load()
  }
  const submitUserPassword = async (u: TeamUser) => {
    if (pwNew.length < 6) { setRowMsg({ id: u.id, ok: false, text: 'Пароль — от 6 символов' }); return }
    const res = await updateUser(u.id, { password: pwNew })
    setRowMsg(res.ok ? { id: u.id, ok: true, text: 'Пароль задан — передайте его сотруднику' } : { id: u.id, ok: false, text: res.message || 'Не получилось' })
    if (res.ok) { setPwFor(null); setPwNew('') }
  }

  const submitChangePassword = async () => {
    if (newPw.length < 6) { setPwMsg({ ok: false, text: 'Новый пароль — от 6 символов' }); return }
    const res = await changePassword(curPw, newPw)
    setPwMsg(res.ok ? { ok: true, text: 'Пароль изменён' } : { ok: false, text: res.message || 'Ошибка' })
    if (res.ok) { setCurPw(''); setNewPw('') }
  }

  return (
    <div className="space-y-5">
      <div className="inline-flex rounded-lg border border-ink-700 bg-ink-900 p-0.5">
        {([['team', 'Участники'], ['log', 'Журнал действий']] as const).map(([id, label]) => (
          <button key={id} onClick={() => setView(id)} className={`h-9 rounded-md px-4 text-sm ${view === id ? 'bg-brand-500/20 font-medium text-fg-50' : 'text-fg-300 hover:bg-ink-800 hover:text-fg-50'}`}>{label}</button>
        ))}
      </div>
      {view === 'log' ? <AuditLog /> : (<>
      <Section
        title="Команда"
        subtitle="Вход — по логину и паролю. Что видит человек, задаёт роль: чем больше цифра, тем больше можно."
        right={
          <button onClick={() => setAddOpen((v) => !v)} className="btn border border-ink-600 bg-ink-800/70 px-3 py-2 text-xs text-fg-300 hover:bg-ink-750">
            <IPlus width={14} height={14} /> Добавить пользователя
          </button>
        }
      >
        {addOpen && (
          <div className="mb-4 flex flex-wrap items-end gap-2 rounded-xl border border-brand-500/30 bg-brand-500/[0.04] p-3">
            <div className="min-w-[200px] flex-1">
              <label className="mb-1 block text-[11px] text-fg-500">Логин</label>
              <input value={email} onChange={(e) => setEmail(e.target.value)} autoFocus type="text" placeholder="Например, Evgeniy" autoCapitalize="none" spellCheck={false}
                className="w-full rounded-md border border-ink-600 bg-ink-900/60 px-2 py-1.5 text-sm text-fg-100 focus:border-brand-500 focus:outline-none" />
            </div>
            <div className="min-w-[160px]">
              <label className="mb-1 block text-[11px] text-fg-500">Пароль</label>
              <input value={password} onChange={(e) => setPassword(e.target.value)} type="password" placeholder="от 6 символов"
                className="w-full rounded-md border border-ink-600 bg-ink-900/60 px-2 py-1.5 text-sm text-fg-100 focus:border-brand-500 focus:outline-none" />
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-fg-500">Роль</label>
              <select value={role} onChange={(e) => setRole(Number(e.target.value))} title={ROLE_INFO.find((r) => r.level === role)?.hint}
                className="rounded-md border border-ink-600 bg-ink-900/60 px-2 py-1.5 text-sm text-fg-100 focus:border-brand-500 focus:outline-none">
                {ROLE_INFO.map((r) => <option key={r.level} value={r.level}>{r.title}</option>)}
              </select>
            </div>
            <button onClick={submitAdd} disabled={busy} className="btn border border-brand-500/50 bg-brand-500/15 px-3 py-1.5 text-xs text-brand-200 hover:bg-brand-500/25 disabled:opacity-40">Добавить</button>
            <button onClick={() => { setAddOpen(false); setError(null) }} className="btn px-3 py-1.5 text-xs text-fg-500 hover:text-fg-300">Отмена</button>
            {error && <p className="w-full text-xs text-bad">{error}</p>}
          </div>
        )}

        <div className="mb-4 grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
          {ROLE_INFO.map((r) => (
            <div key={r.level} className="rounded-xl border border-ink-700 bg-ink-900/40 px-3 py-2">
              <div className="text-sm font-semibold text-fg-100">{r.title}</div>
              <div className="text-xs text-fg-500">{r.hint}</div>
            </div>
          ))}
        </div>
        <div className="overflow-x-auto rounded-xl border border-ink-700/50">
          <table className="w-full">
            <thead className="bg-ink-800/50">
              <tr>
                <th className="th">Логин</th>
                <th className="th">Роль</th>
                <th className="th">Пароль</th>
                <th className="th text-center">Действие</th>
              </tr>
            </thead>
            <tbody>
              {(users ?? []).map((u) => (
                <tr key={u.id} className="row-hover hover:bg-ink-800/40">
                  <td className="td text-fg-100">
                    <span className="inline-flex items-center gap-2"><IUser width={14} height={14} className="text-fg-600" />{u.email}{u.id === me?.id && <span className="chip border-transparent bg-brand-500/10 text-[10px] text-brand-300">это вы</span>}</span>
                  </td>
                  <td className="td">
                    <select value={u.role} onChange={(e) => changeRole(u, Number(e.target.value))} disabled={u.id === me?.id}
                      title={u.id === me?.id ? 'Свою роль меняет другой пользователь с ролью 6' : ROLE_INFO.find((r) => r.level === u.role)?.hint}
                      className="h-9 rounded-md border border-ink-600 bg-ink-900/60 px-2 text-sm text-fg-100 focus:border-brand-500 focus:outline-none disabled:opacity-60">
                      {ROLE_INFO.map((r) => <option key={r.level} value={r.level}>{r.title}</option>)}
                    </select>
                  </td>
                  <td className="td">
                    {u.id === me?.id ? <span className="text-xs text-fg-500">ниже — «Сменить свой пароль»</span> : pwFor === u.id ? (
                      <span className="inline-flex items-center gap-1.5">
                        <input value={pwNew} onChange={(e) => setPwNew(e.target.value)} type="text" autoFocus placeholder="новый, от 6 символов"
                          className="h-9 w-44 rounded-md border border-ink-600 bg-ink-900/60 px-2 text-sm text-fg-100 focus:border-brand-500 focus:outline-none" />
                        <button onClick={() => submitUserPassword(u)} className="btn border border-brand-500/50 bg-brand-500/15 px-2.5 py-1.5 text-xs text-brand-200 hover:bg-brand-500/25">Задать</button>
                        <button onClick={() => { setPwFor(null); setPwNew('') }} className="btn px-2 py-1.5 text-xs text-fg-500 hover:text-fg-300">Отмена</button>
                      </span>
                    ) : (
                      <button onClick={() => { setPwFor(u.id); setPwNew(''); setRowMsg(null) }} className="btn whitespace-nowrap px-2 py-1 text-xs text-fg-400 hover:text-fg-100">Задать новый</button>
                    )}
                    {rowMsg?.id === u.id && <div className={`mt-1 text-xs ${rowMsg.ok ? 'text-good' : 'text-bad'}`}>{rowMsg.text}</div>}
                  </td>
                  <td className="td text-center">
                    {u.id !== me?.id && (
                      <button onClick={() => submitRemove(u.id)} className="btn mx-auto px-2 py-1 text-xs text-fg-500 hover:text-bad" title="Удалить пользователя">
                        <ITrash width={13} height={13} />
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {users != null && users.length === 0 && <div className="py-10 text-center text-sm text-fg-500">Пока только вы.</div>}
        </div>
      </Section>

      <Section title="Сменить свой пароль">
        <div className="flex flex-wrap items-end gap-2">
          <div className="min-w-[180px]">
            <label className="mb-1 block text-[11px] text-fg-500">Текущий пароль</label>
            <input value={curPw} onChange={(e) => setCurPw(e.target.value)} type="password"
              className="w-full rounded-md border border-ink-600 bg-ink-900/60 px-2 py-1.5 text-sm text-fg-100 focus:border-brand-500 focus:outline-none" />
          </div>
          <div className="min-w-[180px]">
            <label className="mb-1 block text-[11px] text-fg-500">Новый пароль</label>
            <input value={newPw} onChange={(e) => setNewPw(e.target.value)} type="password" placeholder="от 6 символов"
              className="w-full rounded-md border border-ink-600 bg-ink-900/60 px-2 py-1.5 text-sm text-fg-100 focus:border-brand-500 focus:outline-none" />
          </div>
          <button onClick={submitChangePassword} className="btn border border-ink-600 bg-ink-800/70 px-3 py-1.5 text-xs text-fg-200 hover:bg-ink-750">Сохранить</button>
          {pwMsg && <p className={`text-xs ${pwMsg.ok ? 'text-good' : 'text-bad'}`}>{pwMsg.text}</p>}
        </div>
      </Section>
      </>)}
    </div>
  )
}
