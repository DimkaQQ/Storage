import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { summarize } from './lib/data'
import { useEdits } from './lib/edits'
import { useAuth, levelOf } from './lib/auth'
import { IGauge, IScale, ISpark, IChart, IDatabase, ISync, IUser, ILogout, ILayers, IPin } from './components/icons'
import ScopePicker from './components/ScopePicker'
import ThemePicker from './components/ThemePicker'
import FilterDropdown from './components/FilterDropdown'
import PeriodPicker, { periodTitle } from './components/PeriodPicker'
import { DYNAMICS } from './lib/features'

// Pages are code-split: only the open page's code is downloaded.
const Dashboard = lazy(() => import('./pages/Dashboard'))
const PriceCheck = lazy(() => import('./pages/PriceCheck'))
const DataEditor = lazy(() => import('./pages/DataEditor'))
const IikoSettings = lazy(() => import('./pages/IikoSettings'))
const UsersAdmin = lazy(() => import('./pages/UsersAdmin'))
const PriceDynamics = lazy(() => import('./pages/PriceDynamics'))

declare const __BUILD_TIME__: string

type PageId = 'dashboard' | 'pricecheck' | 'dynamics' | 'data' | 'iiko' | 'users'

// min — с какой роли видна вкладка (роли 6/5/4/2, `can` в lib/auth.tsx; сервер проверяет права сам)
const NAV: { id: PageId; label: string; icon: (p: any) => JSX.Element; hint: string; min: number }[] = [
  { id: 'dashboard', label: 'Анализ потерь', icon: IGauge, hint: 'Ключевые показатели', min: 2 },
  { id: 'pricecheck', label: 'Проверка цен', icon: IScale, hint: 'План против факта', min: 4 },
  ...(DYNAMICS ? [{ id: 'dynamics' as const, label: 'Динамика цен', icon: IChart, hint: 'История цены по позициям', min: 2 }] : []),
  { id: 'data', label: 'Справочники', icon: IDatabase, hint: 'Компании, товары, точки', min: 4 },
  { id: 'iiko', label: 'Сохранение матрицы', icon: ISync, hint: 'Матрица и цены за месяц', min: 5 },
  { id: 'users', label: 'Команда', icon: IUser, hint: 'Пользователи вашей сети', min: 6 },
]

export default function App() {
  const [page, setPage] = useState<PageId>('dashboard')
  // Страницы монтируются один раз, при первом заходе, и дальше просто
  // скрываются/показываются (display:none), а не размонтируются — иначе
  // переключение вкладок туда-обратно каждый раз заново гоняло все эффекты
  // загрузки/пересчёта и сбрасывало несохранённое состояние страницы
  // (ровно так один раз потерялась форма в «Настройки iiko» — вкладка
  // размонтировалась, эффект перезапросил настройки с сервера, а то, что
  // было введено, но не сохранено, пропало).
  const [visited, setVisited] = useState<PageId[]>(['dashboard'])
  const mainRef = useRef<HTMLElement>(null)
  const scrollPositions = useRef<Map<PageId, number>>(new Map())
  const { user, logout } = useAuth()
  const goTo = (p: PageId) => {
    if (levelOf(user) < (NAV.find((n) => n.id === p)?.min ?? 6)) return // вкладка не положена этой роли
    if (mainRef.current) scrollPositions.current.set(page, mainRef.current.scrollTop)
    setPage(p)
    setVisited((v) => (v.includes(p) ? v : [...v, p]))
  }
  // Восстанавливаем прокрутку страницы, на которую перешли — свою для
  // каждой вкладки, а не общую (иначе скролл с одной страницы протекал бы
  // на другую, т.к. <main> у них один и тот же контейнер).
  useLayoutEffect(() => {
    if (mainRef.current) mainRef.current.scrollTop = scrollPositions.current.get(page) ?? 0
  }, [page])
  // Фильтры «точки» и «категория» — независимые для каждой вкладки:
  // Обзор показывает свой срез, Проверка цен — свой. Период при этом
  // общий (датасет грузится с сервера под период).
  const [scopeByPage, setScopeByPage] = useState<{ dashboard: Set<string>; pricecheck: Set<string> }>({
    dashboard: new Set(),
    pricecheck: new Set(),
  })
  const [categoryByPage, setCategoryByPage] = useState<{ dashboard: string | null; pricecheck: string | null }>({
    dashboard: null,
    pricecheck: null,
  })
  // Город — только в Проверке цен: сужает и список точек, и таблицу (город точки — Справочники → Точки)
  const [cityPricecheck, setCityPricecheck] = useState<string | null>(null)
  const { rows: allRows, period, periodKey, periods, setPeriod, matrixPick, restaurants, matchingIsStale, matrixPriceLabel, saveError, dismissSaveError, failedMarksText, retryFailedMarks, dismissFailedMarks, staleMarksText, dismissStaleMarks, datasetPartial, setAllPeriods, catalogChanges, allPeriodsMode } = useEdits()
  // Справочники — база названий и привязок: месяц там ни при чём. Пока открыта эта страница, весь набор данных — закупки ВСЕХ загруженных
  // месяцев и обоих городов; уходим со страницы — возвращается открытый месяц. (Страницы остаются смонтированными, поэтому следим за page.)
  useEffect(() => { setAllPeriods(page === 'data') }, [page, setAllPeriods])
  const level = levelOf(user)
  // у месяца без загруженных закупок своей подписи нет — берём название выбранного периода («Декабрь 2026»)
  const periodShown = period || periodTitle(periodKey)
  const nav = NAV.filter((n) => level >= n.min)

  const categories = useMemo(() => [...new Set(allRows.map((r) => r.category))].sort(), [allRows])

  const venueLabels = useMemo(
    () => Object.fromEntries(restaurants.filter((r) => r.alias || r.matrix).map((r) => [r.name, (r.alias || r.matrix) as string])),
    [restaurants],
  )

  const applySlice = (rows: typeof allRows, category: string | null, scope: Set<string>) => {
    let r = rows
    if (category) r = r.filter((x) => x.category === category)
    if (scope.size > 0) r = r.filter((x) => scope.has(x.restaurant))
    return r
  }

  const dashboardRows = useMemo(
    () => applySlice(allRows, categoryByPage.dashboard, scopeByPage.dashboard),
    [allRows, categoryByPage.dashboard, scopeByPage.dashboard],
  )
  const cities = useMemo(() => [...new Set(restaurants.map((r) => r.city).filter(Boolean))].sort((a, b) => a.localeCompare(b)), [restaurants])
  const priceCheckRows = useMemo(() => {
    const rows = applySlice(allRows, categoryByPage.pricecheck, scopeByPage.pricecheck)
    return cityPricecheck ? rows.filter((x) => x.city === cityPricecheck) : rows
  }, [allRows, categoryByPage.pricecheck, scopeByPage.pricecheck, cityPricecheck])
  // Значок у «Проверки цен» — по ОТКРЫТОМУ месяцу. В Справочниках провайдер держит закупки всех месяцев сразу — там число не
  // пересчитываем (оставляем последнее), иначе значок прыгал 27 → 5194 → 27 при каждом заходе в Справочники.
  const openIssuesNow = useMemo(() => summarize(allRows).openIssues, [allRows])
  const openIssuesRef = useRef(openIssuesNow)
  if (page !== 'data' && !allPeriodsMode) openIssuesRef.current = openIssuesNow
  const openIssues = openIssuesRef.current

  // Пикеры в шапке читают/пишут состояние ТЕКУЩЕЙ открытой вкладки.
  const activePage: 'dashboard' | 'pricecheck' = page === 'pricecheck' ? 'pricecheck' : 'dashboard'
  const activeScope = scopeByPage[activePage]
  const setActiveScope = (s: Set<string>) => setScopeByPage((prev) => ({ ...prev, [activePage]: s }))
  const activeCategory = categoryByPage[activePage]
  const setActiveCategory = (c: string | null) => setCategoryByPage((prev) => ({ ...prev, [activePage]: c }))

  // Период и категория доступны на Обзоре и Проверке цен; точки —
  // тоже на этих двух страницах; город — только в Проверке цен.
  const showFilters = page !== 'data' && page !== 'iiko' && page !== 'users' && page !== 'dynamics'
  // в Справочниках месяц не выбираем; в Проверке цен выбор периода — рядом с «Обновить iiko», а в шапке — какая матрица действует
  const showPeriodPicker = page !== 'iiko' && page !== 'users' && page !== 'dynamics' && page !== 'data' && page !== 'pricecheck'
  const [pcHeaderSlot, setPcHeaderSlot] = useState<HTMLDivElement | null>(null)
  // Тема — слева от фильтров, когда они есть (рядом с заголовком), и в конце
  // ряда на страницах без фильтров (Справочники), чтобы не висела одна.
  const themeBeforeFilters = showFilters

  return (
    <>
      <div className="hidden h-screen overflow-hidden min-[1100px]:flex">
        {/* Sidebar */}
        <aside className="fixed inset-y-0 left-0 z-20 flex w-64 flex-col border-r border-ink-700/50 bg-ink-900">
          <div className="flex items-center gap-3 px-5 py-5">
            <div className="grid h-10 w-10 place-items-center rounded-xl bg-brand-500 shadow-[0_8px_24px_-6px_rgb(var(--brand-500)/0.55)]">
              <ISpark className="text-white" />
            </div>
            <div>
              <div className="text-[15px] font-bold leading-tight text-fg-50">HoReCa Закупки.kz</div>
              <div className="text-[11px] text-fg-500">Мониторинг закупок</div>
            </div>
          </div>

          <nav className="mt-2 min-h-0 flex-1 space-y-1 overflow-y-auto px-3">
            {nav.map((n) => {
              const active = page === n.id
              return (
                <button
                  key={n.id}
                  onClick={() => goTo(n.id)}
                  className={`group relative flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left transition-all duration-200 ${
                    active ? 'bg-brand-500/15 text-fg-50' : 'text-fg-400 hover:translate-x-0.5 hover:bg-ink-800/70 hover:text-fg-200'
                  }`}
                >
                  <span className={`transition-transform duration-200 group-hover:scale-110 ${active ? 'text-brand-300' : 'text-fg-500 group-hover:text-fg-300'}`}>
                    <n.icon />
                  </span>
                  <span className="flex-1">
                    <span className="flex items-center gap-2 text-sm font-medium">
                      {n.label}
                      {n.id === 'pricecheck' && openIssues > 0 && (
                        <span className="rounded-full bg-warn/20 px-1.5 text-[10px] font-semibold text-warn">{openIssues}</span>
                      )}
                    </span>
                    <span className="block text-[11px] text-fg-500">{n.hint}</span>
                  </span>
                  <span className={`absolute left-0 top-1/2 h-6 w-1 -translate-y-1/2 rounded-r-full bg-brand-400 transition-all duration-300 ${active ? 'opacity-100' : 'opacity-0'}`} />
                </button>
              )
            })}
          </nav>

          <div className="border-t border-ink-700/50 px-5 py-3 text-[11px] text-fg-500">
            <div className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate text-fg-400" title={user?.email}>{user?.email}</span>
              <button onClick={logout} className="shrink-0 rounded-md p-1 text-fg-500 hover:bg-ink-800 hover:text-fg-50" title="Выйти">
                <ILogout width={14} height={14} />
              </button>
            </div>
          </div>
        </aside>

        {/* Main — колонка на всю высоту экрана: шапка не скроллится сама
            (она просто выше скролл-области), а скроллится только <main>.
            Поэтому шапке таблицы внутри достаточно обычного sticky top-0,
            как и у самой шапки приложения — без вычисления отступов. */}
        <div className="flex h-full min-w-0 flex-1 flex-col ml-64">
          <header className="shrink-0 border-b border-ink-700/50 bg-ink-950">
            {matchingIsStale && (
              <div className="border-b border-warn/30 bg-warn/10 px-8 py-1.5 text-center text-[11px] font-medium text-warn">
                План-цены ещё не загружены: подключите Google-таблицу и нажмите «Обновить матрицу» в «Сохранении матрицы» — тогда появится сверка с матрицей.
              </div>
            )}
            {datasetPartial && (
              <div className="border-b border-warn/30 bg-warn/10 px-8 py-1.5 text-center text-[11px] font-medium text-warn">
                {datasetPartial.skippedItems > 0 && <>Часть позиций ({datasetPartial.skippedItems}) не вошла в выбранные даты: у месяца {datasetPartial.monthsWithoutDays.map((m) => periods.find((x) => x.period === m)?.periodLabel ?? m).join(', ')} нет раскладки по дням. Нажмите «Обновить» в «Проверке цен», чтобы загрузить этот месяц заново. </>}
                {(datasetPartial.noDayItems ?? 0) > 0 && <>Ещё {datasetPartial.noDayItems} позиций (ассортименты и позиции, где iiko не дал раскладку по дням) в выбранные даты не входят.</>}
              </div>
            )}
            {staleMarksText && (
              <div className="flex items-center justify-center gap-3 border-b border-warn/30 bg-warn/15 px-8 py-2 text-center text-xs font-semibold text-warn">
                <span className="select-text">{staleMarksText}</span>
                <button onClick={dismissStaleMarks} className="shrink-0 rounded px-1.5 hover:bg-warn/20" title="Закрыть">✕</button>
              </div>
            )}
            {failedMarksText && (
              <div className="flex items-center justify-center gap-3 border-b border-bad/30 bg-bad/15 px-8 py-2 text-center text-xs font-semibold text-bad">
                <span>{failedMarksText.text}</span>
                {failedMarksText.canRetry && <button onClick={retryFailedMarks} className="shrink-0 rounded-md bg-bad px-2.5 py-1 text-white hover:opacity-90">Повторить</button>}
                <button onClick={dismissFailedMarks} className="shrink-0 rounded px-1.5 text-bad/80 hover:bg-bad/20 hover:text-bad" title="Закрыть (отметки останутся несохранёнными)">✕</button>
              </div>
            )}
            {saveError && (
              <div className="flex items-center justify-center gap-3 border-b border-bad/30 bg-bad/15 px-8 py-2 text-center text-xs font-semibold text-bad">
                <span>{saveError}</span>
                <button onClick={dismissSaveError} className="rounded px-1.5 text-bad/80 hover:bg-bad/20 hover:text-bad" title="Закрыть">✕</button>
              </div>
            )}
            {/* Всегда одна строка: заголовок слева (подпись обрезается многоточием, целиком — в подсказке), кнопки справа не переносятся.
                Раньше длина подписи «Плановые цены: …» менялась от месяца к месяцу, кнопки то помещались, то уходили на вторую строку —
                шапка «скакала» при переключении периода. */}
            <div className="flex items-center justify-between gap-4 px-8 py-4">
              <div className="min-w-[8rem] flex-1">
                <h1 className="truncate text-lg font-bold text-fg-50">{nav.find((n) => n.id === page)!.label}</h1>
                {page === 'dynamics' ? <p className="truncate text-xs text-fg-500">История закупочной цены позиции по загруженным периодам</p> : page === 'data' ? null : <p className="truncate text-xs text-fg-500" title={`Период: ${periodShown}${matrixPriceLabel ? ` · Плановые цены: ${matrixPriceLabel}` : ''}`}>
                  Период: <span className="text-fg-300">{periodShown}</span>
                  {/* в Проверке цен матрица видна отдельной плашкой справа — в подписи только период */}
                  {matrixPriceLabel && <span title="Для сверки берутся плановые цены, действовавшие в первый день этого периода"> · Плановые цены: <span className="text-fg-300">{matrixPriceLabel}</span></span>}
                </p>}
              </div>
              <div className="flex shrink-0 items-center justify-end gap-2">
                {/* Выбор цветовой схемы — рядом с заголовком страницы (слева от
                    фильтров), чтобы не мешался в одном ряду с выбором точек. */}
                {themeBeforeFilters && <ThemePicker />}
                {showPeriodPicker && <PeriodPicker periods={periods} value={periodKey} onChange={setPeriod} />}
                {/* Проверка цен: в шапке — месяц проверки («Матрица: <месяц>», только месяцы — его закупки и его матрица);
                    даты загрузки из iiko выбираются отдельно, у «Обновить iiko» */}
                {page === 'pricecheck' && (
                  <PeriodPicker periods={periods} value={periodKey} onChange={(p) => setPeriod(p)} only="month" fixedLabel="Загрузки (матрицы)"
                    matrixPick={matrixPick} onPickMatrix={(m, mx) => setPeriod(m, mx)}
                    title={`Выбор месяца проверки (сейчас: ${period}): закупки и матрица этого месяца. Плановые цены: ${matrixPriceLabel ?? 'матрица не загружена'}`} />
                )}
                {showFilters && categories.length > 1 && (
                  <FilterDropdown label="Категория закупок" icon={ILayers} value={activeCategory} options={categories} onChange={setActiveCategory} />
                )}
                {page === 'pricecheck' && cities.length > 1 && (
                  <FilterDropdown label="Город" allLabel="Город" icon={IPin} value={cityPricecheck} options={cities} onChange={(c) => {
                    setCityPricecheck(c)
                    // точки выбранного ранее набора, которых нет в новом городе, из выбора убираем
                    if (c) setScopeByPage((prev) => ({ ...prev, pricecheck: new Set([...prev.pricecheck].filter((n) => restaurants.some((r) => r.name === n && r.city === c))) }))
                  }} />
                )}
                {showFilters && (
                  <ScopePicker
                    options={restaurants.filter((r) => page !== 'pricecheck' || !cityPricecheck || r.city === cityPricecheck).map((r) => r.name)}
                    labels={venueLabels}
                    selected={activeScope}
                    onChange={setActiveScope}
                  />
                )}
                {/* Excel Проверки цен рисует сама страница (у неё фильтры и строки) — сюда через портал */}
                {page === 'pricecheck' && <div ref={setPcHeaderSlot} className="contents" />}
                {!themeBeforeFilters && <ThemePicker />}
              </div>
            </div>
          </header>

          <main ref={mainRef} className="min-h-0 flex-1 overflow-y-auto px-8 py-6">
            {page !== 'data' && catalogChanges.length > 0 && (
              <div className="mb-4 flex items-center gap-3 rounded-xl border border-warn/30 bg-warn/[0.06] px-4 py-2.5 text-sm">
                <span className="h-2 w-2 shrink-0 rounded-full bg-warn" />
                <span className="text-fg-100">В Справочниках есть несохранённые изменения: {catalogChanges.length}</span>
                <button onClick={() => goTo('data')} className="ml-auto font-medium text-brand-300 hover:text-brand-200">Открыть и сохранить</button>
              </div>
            )}
            {/* Каждая посещённая страница остаётся смонтированной — просто
                прячется, пока открыта другая (см. комментарий у visited
                выше). Suspense у каждой свой, чтобы загрузка чанка ЕЩЁ не
                открытой страницы не прятала уже отрисованную текущую. */}
            {visited.map((id) => (
              <div key={id} style={{ display: page === id ? 'block' : 'none' }} className={page === id ? 'animate-fade-in' : undefined}>
                <Suspense fallback={<PageLoading />}>
                  {id === 'dashboard' && <Dashboard rows={dashboardRows} onNav={level >= 4 ? (p) => goTo(p as PageId) : undefined} />}
                  {id === 'pricecheck' && <PriceCheck rows={priceCheckRows} city={cityPricecheck} noData={allRows.length === 0} headerSlot={page === 'pricecheck' ? pcHeaderSlot : null} />}
                  {DYNAMICS && id === 'dynamics' && <PriceDynamics active={page === 'dynamics'} />}
                  {id === 'data' && <DataEditor />}
                  {id === 'iiko' && <IikoSettings />}
                  {id === 'users' && <UsersAdmin />}
                </Suspense>
              </div>
            ))}

            <footer className="px-0 pb-2 pt-6 text-center text-[11px] text-fg-600">
              HoReCa Закупки.kz · план (матрица) против факта (iiko) · {period} · сборка {__BUILD_TIME__} UTC
            </footer>
          </main>
        </div>
      </div>

      {/* Desktop-only guard */}
      <div className="flex min-h-screen items-center justify-center px-6 text-center min-[1100px]:hidden">
        <div className="card max-w-sm p-8">
          <div className="mx-auto mb-4 grid h-12 w-12 place-items-center rounded-xl bg-brand-500">
            <ISpark className="text-white" />
          </div>
          <h2 className="text-base font-semibold text-fg-50">Только для десктопа</h2>
          <p className="mt-2 text-sm text-fg-400">
            Дашборд «HoReCa Закупки.kz» рассчитан на большой экран. Откройте приложение на компьютере
            с шириной окна не менее 1100&nbsp;px.
          </p>
        </div>
      </div>
    </>
  )
}

function PageLoading() {
  return (
    <div className="flex h-64 items-center justify-center">
      <span className="h-6 w-6 animate-spin rounded-full border-2 border-ink-600 border-t-brand-400" />
    </div>
  )
}
