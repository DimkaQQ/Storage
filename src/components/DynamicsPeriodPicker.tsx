import { useEffect, useRef, useState } from 'react'
import type { Granularity } from '../lib/dynamics'
import { IClock, IChevron } from './icons'

/**
 * «Динамика цен»: детализация и период — ОДИН выбор (2 декабря 2026, решение заказчика: раньше «По кварталам» и даты
 * «с 01.09 по 30.11» жили отдельно, и было непонятно, что показано). Сверху вкладки Дни · Недели · Месяцы · Кварталы ·
 * Полугодия · Годы, под ними календарь ИМЕННО этих единиц: дни месяца, сетка месяцев, 4 квартала, 2 полугодия, годы.
 * Два календаря: слева «С» (начало), справа «По» (конец); клики меняют только черновик, применяет кнопка «ОК», «Отменить» и клик мимо — закрыть
 * без изменений (4 декабря 2026, решение заказчика: «как в iiko»). Быстрый выбор применяется сразу.
 * Смена вкладки сразу переводит выбранный отрезок в целые единицы новой детализации. Точка — за эту единицу есть загруженные данные.
 */
const MONTHS_S = ['Янв', 'Фев', 'Мар', 'Апр', 'Май', 'Июн', 'Июл', 'Авг', 'Сен', 'Окт', 'Ноя', 'Дек']
const MONTHS_G = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек']
const MONTHS_F = ['Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь', 'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь']
const WD = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс']
export const GRAN_TABS: { id: Granularity; label: string; plural: string }[] = [
  { id: 'day', label: 'Дни', plural: 'по дням' }, { id: 'week', label: 'Недели', plural: 'по неделям' }, { id: 'month', label: 'Месяцы', plural: 'по месяцам' },
  { id: 'quarter', label: 'Кварталы', plural: 'по кварталам' }, { id: 'halfyear', label: 'Полугодия', plural: 'по полугодиям' }, { id: 'year', label: 'Годы', plural: 'по годам' },
]

/** сколько единиц оставить при переходе на более мелкую детализацию */
const MAX_UNITS: Record<Granularity, number> = { day: 31, week: 13, month: 12, quarter: 8, halfyear: 6, year: 10 }
/** самый длинный отрезок, который можно выбрать двумя кликами (иначе сотни колонок) */
const PICK_MAX: Record<Granularity, number> = { day: 93, week: 53, month: 36, quarter: 24, halfyear: 12, year: 20 }
const pad = (n: number) => String(n).padStart(2, '0')
const ymd = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`
const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate() // m — 1..12
const shift = (d: string, n: number) => { const t = new Date(d + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10) }
const weekday = (d: string) => (new Date(d + 'T00:00:00Z').getUTCDay() + 6) % 7 // 0 = понедельник
const todayStr = () => { const t = new Date(); return ymd(t.getFullYear(), t.getMonth() + 1, t.getDate()) }

/** Целая единица детализации, в которую попадает день d: [начало, конец]. */
export function unitOf(d: string, g: Granularity): [string, string] {
  const y = +d.slice(0, 4), m = +d.slice(5, 7)
  if (g === 'day') return [d, d]
  if (g === 'week') { const a = shift(d, -weekday(d)); return [a, shift(a, 6)] }
  if (g === 'month') return [ymd(y, m, 1), ymd(y, m, lastDay(y, m))]
  if (g === 'quarter') { const q0 = Math.floor((m - 1) / 3) * 3 + 1; return [ymd(y, q0, 1), ymd(y, q0 + 2, lastDay(y, q0 + 2))] }
  if (g === 'halfyear') { const h0 = m <= 6 ? 1 : 7; return [ymd(y, h0, 1), ymd(y, h0 + 5, lastDay(y, h0 + 5))] }
  return [ymd(y, 1, 1), ymd(y, 12, 31)]
}
/**
 * Смена детализации: тот же отрезок целыми единицами новой; конец — не позже сегодня (иначе «нед. 28 дек» в будущем) и не больше
 * MAX_UNITS единиц (кварталы → дни дали бы 180 колонок): тогда берутся последние, заканчивая концом отрезка. Общая для вкладок
 * календаря и кнопки «Показать «по …»» под таблицей.
 */
export function changeGran(from: string, to: string, g: Granularity): { from: string; to: string } {
  const today = todayStr()
  const r = snapRange(from, to < today ? to : today, g)
  let a = unitOf(r.to, g)[0]
  for (let i = 1; i < MAX_UNITS[g] && a > r.from; i++) a = unitOf(shift(a, -1), g)[0]
  return { from: a > r.from ? a : r.from, to: r.to }
}
/** Отрезок, расширенный до целых единиц детализации. */
export function snapRange(from: string, to: string, g: Granularity): { from: string; to: string } {
  return { from: unitOf(from, g)[0], to: unitOf(to, g)[1] }
}

function unitLabel(d: string, g: Granularity, withYear = true): string {
  const y = d.slice(0, 4), m = +d.slice(5, 7)
  if (g === 'day') return `${+d.slice(8)} ${MONTHS_G[m - 1]}${withYear ? ' ' + y : ''}`
  if (g === 'week') return `нед. ${+d.slice(8)} ${MONTHS_G[m - 1]}${withYear ? ' ' + y : ''}`
  if (g === 'month') return `${MONTHS_S[m - 1]}${withYear ? ' ' + y : ''}`
  if (g === 'quarter') return `${Math.floor((m - 1) / 3) + 1} кв.${withYear ? ' ' + y : ''}`
  if (g === 'halfyear') return `${m <= 6 ? 1 : 2} пол.${withYear ? ' ' + y : ''}`
  return y
}
/** «Кварталы: 3 кв. – 4 кв. 2026», «Месяцы: Сен – Ноя 2026», «Дни: 3 – 12 окт 2026» */
export function rangeTitle(from: string, to: string, g: Granularity): string {
  if (!from || !to) return 'Выберите период'
  const a = unitOf(from, g)[0], b = unitOf(to, g)[0]
  if (a === b) return unitLabel(a, g)
  const sameYear = a.slice(0, 4) === b.slice(0, 4)
  if (g === 'day' && a.slice(0, 7) === b.slice(0, 7)) return `${+a.slice(8)} – ${+b.slice(8)} ${MONTHS_G[+a.slice(5, 7) - 1]} ${a.slice(0, 4)}`
  return `${unitLabel(a, g, !sameYear || g === 'year')} – ${unitLabel(b, g)}`
}

export default function DynamicsPeriodPicker({ gran: gran0, from: from0, to: to0, loaded, onChange }: {
  gran: Granularity; from: string; to: string
  /** загруженные периоды [начало, конец] — для отметок «есть данные» */
  loaded: [string, string][]
  onChange: (v: { gran: Granularity; from: string; to: string }) => void
}) {
  const [open, setOpen] = useState(false)
  // черновик выбора: пока окно открыто, клики меняют его, а не страницу; «ОК» — применить
  const [draft, setDraft] = useState({ gran: gran0, from: from0, to: to0 })
  const { gran, from, to } = open ? draft : { gran: gran0, from: from0, to: to0 }
  const box = useRef<HTMLDivElement>(null)
  const today = todayStr()
  // два календаря (5.12.2026, решение заказчика): слева «С» — начало, справа «По» — конец; у каждого свой листаемый месяц/год
  type View = { y: number; m: number }
  const viewOf = (d: string): View => ({ y: +d.slice(0, 4), m: +d.slice(5, 7) })
  const [viewL, setViewL] = useState<View>(viewOf(from0 || today))
  const [viewR, setViewR] = useState<View>(viewOf(to0 || today))
  useEffect(() => { if (open) { setDraft({ gran: gran0, from: from0, to: to0 }); setViewL(viewOf(from0 || to0 || today)); setViewR(viewOf(to0 || today)) } }, [open]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!open) return
    const h = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('mousedown', h)
    return () => document.removeEventListener('mousedown', h)
  }, [open])

  const hasData = (a: string, b: string) => loaded.some(([s, e]) => s <= b && e >= a)
  const inSel = (a: string) => !!from && !!to && a >= unitOf(from, gran)[0] && a <= unitOf(to, gran)[0]
  // не больше PICK_MAX единиц: от start вперёд / от end назад
  const limitFwd = (start: string, end: string) => { let b = unitOf(start, gran)[0]; for (let i = 1; i < PICK_MAX[gran] && unitOf(b, gran)[1] < end; i++) b = unitOf(shift(unitOf(b, gran)[1], 1), gran)[0]; const e = unitOf(b, gran)[1]; return e < end ? e : end }
  const limitBack = (start: string, end: string) => { let a = unitOf(end, gran)[0]; for (let i = 1; i < PICK_MAX[gran] && a > start; i++) a = unitOf(shift(a, -1), gran)[0]; return a > start ? a : start }
  const pickFrom = (d: string) => {
    const [a, b] = unitOf(d, gran)
    const end = to && to >= a ? to : b
    setDraft({ gran, from: a, to: limitFwd(a, end) })
  }
  const pickTo = (d: string) => {
    const [a, b] = unitOf(d, gran)
    const start = from && from <= a ? from : a
    setDraft({ gran, from: limitBack(start, b), to: b })
  }
  // смена детализации: тот же отрезок, но целыми единицами новой; конец — не позже сегодняшнего дня (иначе «нед. 28 дек» в будущем)
  // и не больше MAX_UNITS единиц (кварталы → дни дали бы 180 колонок): тогда берём последние, заканчивая концом отрезка
  // крупные единицы (месяцы, кварталы, полугодия, годы) — ОДИН календарь (5.12.2026, решение заказчика: два нужны только для дней и
  // недель): первый клик — начало, второй — конец
  const two = gran === 'day' || gran === 'week'
  const anchor = useRef<string | null>(null)
  const pickRange = (d: string) => {
    const [a, b] = unitOf(d, gran)
    if (anchor.current == null) { anchor.current = a; setDraft({ gran, from: a, to: b }); return }
    const x = anchor.current < a ? anchor.current : a
    const y = anchor.current < a ? b : unitOf(anchor.current, gran)[1]
    anchor.current = null
    setDraft({ gran, from: limitBack(x, y), to: y })
  }
  useEffect(() => { anchor.current = null }, [open, gran])
  const setGran = (g: Granularity) => {
    const next = from && to ? { gran: g, ...changeGran(from, to, g) } : { gran: g, from, to }
    setDraft(next)
    // календари — на новые даты начала и конца (иначе слева мог остаться прежний месяц)
    if (next.from) setViewL(viewOf(next.from))
    if (next.to) setViewR(viewOf(next.to))
  }
  const quick = (n: number) => { // последние n единиц, заканчивая той, где последние данные (или сегодня)
    const lastData = loaded.reduce((m, [, e]) => (e > m ? e : m), '') || today
    let a = unitOf(lastData, gran)[0]
    for (let i = 1; i < n; i++) a = unitOf(shift(a, -1), gran)[0]
    onChange({ gran, from: a, to: unitOf(lastData, gran)[1] }); setOpen(false)
  }
  const allLoaded = () => {
    if (!loaded.length) return
    const a = loaded.reduce((m, [s]) => (s < m ? s : m), loaded[0][0]), b = loaded.reduce((m, [, e]) => (e > m ? e : m), loaded[0][1])
    const r = snapRange(a, b < today ? b : today, gran) // конец — не позже сегодняшнего дня
    onChange({ gran, from: limitBack(r.from, r.to), to: r.to }); setOpen(false) // не больше PICK_MAX единиц — последние
  }
  const QUICK: Record<Granularity, [number, string][]> = {
    day: [[7, '7 дней'], [14, '14 дней'], [31, '31 день']], week: [[4, '4 недели'], [8, '8 недель'], [13, '13 недель']],
    month: [[3, '3 месяца'], [6, '6 месяцев'], [12, '12 месяцев']], quarter: [[2, '2 квартала'], [4, '4 квартала']],
    halfyear: [[2, '2 полугодия'], [4, '4 полугодия']], year: [[2, '2 года'], [3, '3 года']],
  }

  // один календарь: side — какой конец он выбирает; ярко подсвечен «свой» конец, отрезок — бледно
  const calendar = (side: 'from' | 'to' | 'range', view: View, setView: (v: View) => void) => {
    const pick = side === 'from' ? pickFrom : side === 'to' ? pickTo : pickRange
    const ends = side === 'from' ? [from] : side === 'to' ? [to] : [from, to]
    const isEdge = (a: string) => ends.some((m) => !!m && a === unitOf(m, gran)[0])
    const cell = (key: string, label: string, a: string, b: string, cls = '', sub?: string) => {
      const sel = inSel(a), edge = isEdge(a), future = a > today
      return (
        <button key={key} type="button" disabled={future} onClick={() => pick(a)}
          className={`relative grid place-items-center rounded-md text-[13px] transition-colors disabled:opacity-30 ${cls} ${
            edge ? 'bg-brand-500 font-medium text-white shadow-sm' : sel ? 'bg-brand-500/[0.08] text-fg-100' : 'text-fg-300 hover:bg-ink-800 hover:text-fg-100'}`}>
          <span className="leading-tight">{label}{sub && <span className={`block text-[10px] font-normal ${edge ? 'text-white/80' : 'text-fg-500'}`}>{sub}</span>}</span>
          {!future && hasData(a, b) && <span className={`absolute bottom-[3px] h-1 w-1 rounded-full ${edge ? 'bg-white' : 'bg-good'}`} />}
        </button>
      )
    }
    const { y: viewY, m: viewM } = view
    const yearNav = (
      <div className="mb-2 flex items-center justify-between">
        <button type="button" onClick={() => setView({ y: viewY - 1, m: viewM })} className="grid h-8 w-8 place-items-center rounded-lg text-fg-400 hover:bg-ink-750" title="Год назад"><IChevron width={14} height={14} className="rotate-180" /></button>
        <div className="text-sm font-semibold text-fg-100">{viewY}</div>
        <button type="button" onClick={() => setView({ y: viewY + 1, m: viewM })} disabled={viewY >= +today.slice(0, 4)} className="grid h-8 w-8 place-items-center rounded-lg text-fg-400 hover:bg-ink-750 disabled:opacity-30" title="Год вперёд"><IChevron width={14} height={14} /></button>
      </div>
    )
    const monthNav = (
      <div className="mb-2 flex items-center justify-between">
        <button type="button" onClick={() => setView(viewM === 1 ? { y: viewY - 1, m: 12 } : { y: viewY, m: viewM - 1 })} className="grid h-8 w-8 place-items-center rounded-lg text-fg-400 hover:bg-ink-750" title="Месяц назад"><IChevron width={14} height={14} className="rotate-180" /></button>
        <div className="text-sm font-semibold text-fg-100">{MONTHS_F[viewM - 1]} {viewY}</div>
        <button type="button" onClick={() => setView(viewM === 12 ? { y: viewY + 1, m: 1 } : { y: viewY, m: viewM + 1 })} disabled={ymd(viewY, viewM, 1) >= today.slice(0, 8) + '01'} className="grid h-8 w-8 place-items-center rounded-lg text-fg-400 hover:bg-ink-750 disabled:opacity-30" title="Месяц вперёд"><IChevron width={14} height={14} /></button>
      </div>
    )
    if (gran === 'day' || gran === 'week') {
      const first = ymd(viewY, viewM, 1), lead = weekday(first), n = lastDay(viewY, viewM)
      const days: (string | null)[] = [...Array(lead).fill(null), ...Array.from({ length: n }, (_, i) => ymd(viewY, viewM, i + 1))]
      while (days.length % 7) days.push(null)
      if (gran === 'day') {
        return (<>{monthNav}
          <div className="grid grid-cols-7 gap-1 text-center text-[11px] text-fg-500">{WD.map((w) => <div key={w}>{w}</div>)}</div>
          <div className="mt-1 grid grid-cols-7 gap-1">{days.map((d, i) => d ? cell(d, String(+d.slice(8)), d, d, 'h-8') : <div key={'e' + i} />)}</div>
        </>)
      }
      // недели — строками календаря: клик по строке выбирает всю неделю (пн–вс)
      const rows: string[][] = []
      for (let i = 0; i < days.length; i += 7) { const r = days.slice(i, i + 7); const any = r.find(Boolean)!; rows.push(r.map((x, j) => x ?? shift(any, j - r.indexOf(any)))) }
      return (<>{monthNav}
        <div className="grid grid-cols-7 gap-1 text-center text-[11px] text-fg-500">{WD.map((w) => <div key={w}>{w}</div>)}</div>
        <div className="mt-1 space-y-1">{rows.map((r) => {
          const a = r[0], b = r[6], sel = inSel(a), edge = isEdge(a), future = a > today
          return (
            <button key={a} type="button" disabled={future} onClick={() => pick(a)}
              className={`relative grid h-8 w-full grid-cols-7 gap-1 rounded-md text-[13px] transition-colors disabled:opacity-30 ${edge ? 'bg-brand-500 font-medium text-white shadow-sm' : sel ? 'bg-brand-500/[0.08] text-fg-100' : 'text-fg-300 hover:bg-ink-800 hover:text-fg-100'}`}>
              {r.map((d) => <span key={d} className={`grid place-items-center ${+d.slice(5, 7) !== viewM && !edge ? 'opacity-40' : ''}`}>{+d.slice(8)}</span>)}
              {!future && hasData(a, b) && <span className={`absolute bottom-[3px] left-1/2 h-1 w-1 -translate-x-1/2 rounded-full ${edge ? 'bg-white' : 'bg-good'}`} />}
            </button>
          )
        })}</div>
      </>)
    }
    if (gran === 'month') return (<>{yearNav}<div className="grid grid-cols-3 gap-1">{MONTHS_S.map((l, i) => { const [a, b] = unitOf(ymd(viewY, i + 1, 1), 'month'); return cell(a, l, a, b, 'h-10') })}</div></>)
    if (gran === 'quarter') return (<>{yearNav}<div className="grid grid-cols-2 gap-1">{[1, 2, 3, 4].map((q) => { const [a, b] = unitOf(ymd(viewY, q * 3 - 2, 1), 'quarter'); return cell(a, `${q} квартал`, a, b, 'h-12', ['янв–мар', 'апр–июн', 'июл–сен', 'окт–дек'][q - 1]) })}</div></>)
    if (gran === 'halfyear') return (<>{yearNav}<div className="grid grid-cols-2 gap-1">{[1, 2].map((h) => { const [a, b] = unitOf(ymd(viewY, h === 1 ? 1 : 7, 1), 'halfyear'); return cell(a, `${h} полугодие`, a, b, 'h-12', h === 1 ? 'янв–июн' : 'июл–дек') })}</div></>)
    const ty = +today.slice(0, 4), first = Math.min(ty - 5, ...loaded.map(([s]) => +s.slice(0, 4)))
    return <div className="grid grid-cols-3 gap-1">{Array.from({ length: ty - first + 1 }, (_, i) => first + i).map((y) => { const [a, b] = unitOf(ymd(y, 1, 1), 'year'); return cell(a, String(y), a, b, 'h-10') })}</div>
  }
  // плавный переход «два календаря ⇄ один»: окно меняет ширину, правый календарь сворачивается/разворачивается (ширина + прозрачность)
  const grid = (
    <div className="flex">
      <div className="min-w-0 flex-1">
        <div className="mb-1.5 text-xs text-fg-400">{two ? 'С ' : 'Период: '}<span className="font-semibold text-fg-100">{two ? (from ? rangeTitle(from, from, gran) : '—') : rangeTitle(from, to, gran)}</span></div>
        {calendar(two ? 'from' : 'range', viewL, setViewL)}
      </div>
      <div aria-hidden={!two} ref={(el) => { if (el) el.inert = !two }} className={`shrink-0 overflow-hidden transition-all duration-300 ease-out ${two ? 'ml-4 w-[290px] border-l border-ink-700/60 pl-4 opacity-100' : 'pointer-events-none ml-0 w-0 border-l-0 pl-0 opacity-0'}`}>
        <div className="w-[274px]">
          <div className="mb-1.5 text-xs text-fg-400">По <span className="font-semibold text-fg-100">{to ? rangeTitle(to, to, gran) : '—'}</span></div>
          {calendar('to', viewR, setViewR)}
        </div>
      </div>
    </div>
  )

  const tab = GRAN_TABS.find((t) => t.id === gran0)!
  const apply = () => { if (draft.from && draft.to) onChange(draft); setOpen(false) }
  return (
    <div ref={box} className="relative min-w-[200px] shrink">
      <button type="button" onClick={() => { if (!open) setDraft({ gran: gran0, from: from0, to: to0 }); setOpen((v) => !v) }} title={`Период и детализация: ${tab.plural}, ${rangeTitle(from0, to0, gran0)}`}
        className={`flex h-10 w-full min-w-0 items-center gap-2 rounded-lg border bg-ink-900/60 px-3 text-sm text-fg-100 hover:border-ink-500 ${open ? 'border-brand-500' : 'border-ink-600'}`}>
        <IClock width={15} height={15} className="hidden shrink-0 text-fg-500 xl:block" />
        <span className="shrink-0 text-fg-400">Выбрать период:</span>
        <span className="min-w-0 truncate font-medium">{rangeTitle(from0, to0, gran0)}</span>
        <IChevron width={13} height={13} className={`ml-auto shrink-0 text-fg-500 transition-transform ${open ? 'rotate-90' : ''}`} />
      </button>
      {open && (
        <div className={`animate-scale-in absolute right-0 top-full z-40 mt-1.5 max-w-[calc(100vw-2rem)] rounded-2xl transition-[width] duration-300 ease-out ${two ? 'w-[620px]' : 'w-[440px]'} border border-ink-700 bg-ink-850 p-4 shadow-card`}>
          <div className="mb-1 text-[11px] text-fg-500">Детализация</div>
          <div className="mb-3 grid grid-cols-6 gap-0.5 rounded-lg bg-ink-900 p-1">
            {GRAN_TABS.map((t) => (
              <button key={t.id} type="button" onClick={() => setGran(t.id)}
                className={`h-7 rounded-md text-xs transition-colors ${gran === t.id ? 'bg-ink-850 font-medium text-fg-50 shadow-sm ring-1 ring-ink-700/70' : 'text-fg-400 hover:text-fg-100'}`}>{t.label}</button>
            ))}
          </div>
          {grid}
          <div className="mt-3 border-t border-ink-700/60 pt-2.5">
            <div className="mb-1.5 text-[11px] text-fg-500">Быстрый выбор</div>
            <div className="flex flex-wrap gap-1">
              {QUICK[gran].map(([n, l]) => <button key={l} type="button" onClick={() => quick(n)} className="h-7 rounded-full border border-ink-700 px-3 text-[11px] text-fg-300 hover:border-brand-500/50 hover:text-fg-50">Последние {l}</button>)}
              <button type="button" onClick={allLoaded} disabled={!loaded.length} className="h-7 rounded-full border border-ink-700 px-3 text-[11px] text-fg-300 hover:border-brand-500/50 hover:text-fg-50 disabled:opacity-40">Все загруженные</button>
            </div>
          </div>
          <div className="mt-3 flex justify-end gap-2 border-t border-ink-700/60 pt-2.5">
            <button type="button" onClick={() => setOpen(false)} className="h-8 rounded-lg border border-ink-700 px-4 text-xs text-fg-300 hover:bg-ink-800 hover:text-fg-100">Отменить</button>
            <button type="button" onClick={apply} disabled={!draft.from || !draft.to} title={`${GRAN_TABS.find((t) => t.id === draft.gran)!.label}: ${rangeTitle(draft.from, draft.to, draft.gran)}`} className="h-8 rounded-lg bg-brand-500 px-6 text-xs font-medium text-white shadow-sm hover:bg-brand-400 disabled:opacity-40">ОК</button>
          </div>
        </div>
      )}
    </div>
  )
}
