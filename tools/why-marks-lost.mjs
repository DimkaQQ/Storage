// Почему на строках Проверки цен «пропали» цвета: только читает базу правок и загрузки, ничего не меняет.
// Показывает: (1) журнал за последние дни — кто красил/убирал цвет у этой точки, кто загружал закупки, сброс/восстановление;
// (2) сколько цветов этой точки за месяц лежит на живых строках текущей загрузки, а сколько — на «старых» ключах (другое кол-во/сумма).
//   docker exec -i pricecheck-prod-api node - 2026-10 "Ле Дом" 3 < tools/why-marks-lost.mjs
//   (месяц, часть названия точки, за сколько дней смотреть журнал — по умолчанию 3)
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const [period = '', restArg = '', daysArg = '3'] = process.argv.slice(2)
if (!period) { console.log('Укажите месяц: … node - 2026-10 "Ле Дом" 3'); process.exit(1) }
const DATA = process.env.DATA_DIR || '/app/data'
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase()
const normPack = (s) => norm(s).replace(/(?<=\d),(?=\d)/g, '.').replace(/\.$/, '')
const rest = norm(restArg)
const since = new Date(Date.now() - Number(daysArg) * 864e5).toISOString()
const db = new DatabaseSync(join(DATA, 'edits.db'), { readOnly: true })

console.log(`\n=== Журнал с ${since.slice(0, 16).replace('T', ' ')} (UTC) ===`)
const log = db.prepare(`SELECT org_id, ts, email, action, details FROM audit_log WHERE ts >= ? ORDER BY ts`).all(since)
const interesting = /покрасил|убрал цвет|загрузил закупки|восстанов|сброс|стер|импорт|отмен/i
let shown = 0
for (const r of log) {
  if (!interesting.test(r.action)) continue
  const aboutColor = /покрасил|убрал цвет/i.test(r.action)
  if (aboutColor && rest && !norm(r.details).includes(rest)) continue
  console.log(`${r.ts.slice(0, 16).replace('T', ' ')}  ${r.email || '—'}  ${r.action}  ${r.details ? '· ' + r.details.slice(0, 140) : ''}`)
  shown++
}
if (!shown) console.log('(ничего подходящего)')

for (const org of readdirSync(join(DATA, 'orgs'))) {
  const f = join(DATA, 'orgs', org, `dataset-${period}.json`)
  if (!existsSync(f)) continue
  const d = JSON.parse(readFileSync(f, 'utf8'))
  const live = new Set()
  for (const r of d.restaurants || []) for (const it of r.items || []) live.add([period, norm(r.name), norm(it.s), norm(it.p), normPack(it.k), it.q, it.m].join('::'))
  const colors = db.prepare('SELECT key, color FROM row_colors WHERE org_id=?').all(org)
  const mine = colors.filter((c) => (!rest || norm(c.key.split('::')[1]).includes(rest)))
  const inMonth = mine.filter((c) => c.key.split('::')[0] === period)
  const otherPeriod = mine.filter((c) => c.key.split('::')[0] !== period && c.key.split('::')[0].startsWith(period.slice(0, 7)) && c.key.split('::')[0].includes('..'))
  const onLive = inMonth.filter((c) => live.has(c.key)), orphan = inMonth.filter((c) => !live.has(c.key))
  console.log(`\n=== Организация ${org.slice(0, 8)} · ${period}${rest ? ' · ' + restArg : ''} ===`)
  console.log(`Загрузка месяца записана: ${new Date(statSync(f).mtimeMs).toISOString().slice(0, 16).replace('T', ' ')} (UTC)`)
  console.log(`Цветов за месяц: ${inMonth.length}; на строках текущей загрузки: ${onLive.length}; на старых ключах (кол-во/сумма другие): ${orphan.length}`)
  if (otherPeriod.length) console.log(`Цветов, поставленных при просмотре «своих дат» внутри месяца: ${otherPeriod.length} (в месячном виде не видны)`)
  for (const c of orphan.slice(0, 15)) console.log(`  старый ключ: ${c.key.split('::').slice(1, 5).join(' · ')} — ${c.key.split('::').slice(5).join(' / ')} (${c.color})`)
}
