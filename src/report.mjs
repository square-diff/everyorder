import { stripVTControlCharacters, styleText } from 'node:util'
import { oneLine } from './sql.mjs'
import { permutations } from './explore.mjs'

export const TITLES = {
  data: 'Wrong data', answers: 'Wrong answer', hang: 'Stuck', deadlock: 'Deadlock', error: 'Unexpected error',
}
const paint = (style, text) => styleText(style, text, { stream: process.stdout })
const cut = (s, n) => (s.length > n ? s.slice(0, Math.max(0, n - 1)) + '…' : s)
const tail = (s, n) => (s.length > n ? '…' + s.slice(s.length - n + 1) : s)
const pad = (s, n) => s + ' '.repeat(Math.max(0, n - stripVTControlCharacters(s).length))
export const schedule = run => run.choices.map(i => 'ABCD'[i]).join('')

function outcome(s) {
  if (s.error) return `${s.error.code} ${s.error.message}`
  if (s.first) return s.first.slice(0, 4).map(v => v ?? 'null').join(', ') + (s.rows > 1 ? ` (+${s.rows - 1} more)` : '')
  const n = /^(INSERT|UPDATE|DELETE|MERGE|SELECT)\b.* (\d+)$/.exec(s.tag ?? '')
  return n ? `${n[2]} row${n[2] === '1' ? '' : 's'}` : ''
}

export function timeline(run) {
  const n = run.actors.length, width = Math.min(process.stdout.columns || 110, 150)
  const lane = Math.floor((width - 6) / n) - 2
  const row = (num, i, text) => '  ' + pad(num, 4) + ' '.repeat((lane + 2) * i) + text
  const lines = ['  ' + pad('', 4) + run.actors.map(a => pad(paint('bold', `${a.name}  ${tail(a.command, lane - 3)}`), lane + 2)).join('')]
  run.steps.forEach((s, k) => {
    const values = s.values?.length ? ` [${s.values.map(v => v ?? 'null').join(', ')}]` : ''
    lines.push(row(String(k + 1), s.actor, cut(oneLine(s.sql) + values, lane)))
    const got = outcome(s)
    if (got || s.waited) lines.push(row('', s.actor, paint(s.error ? 'red' : 'dim', cut(`  ${s.waited ? 'waits for a lock' : ''}${s.waited && got ? ', then ' : ''}${got && '→ ' + got}`, lane))))
  })
  return lines.join('\n')
}

const show = line => {
  const { table, op, row } = JSON.parse(line)
  return `${{ insert: 'new in', update: 'changed in', delete: 'gone from' }[op]} ${table}: ${Object.entries(row).map(([k, v]) => `${k}=${v ?? 'null'}`).join(' ')}`
}
const minus = (a, b) => { const left = [...b]; return a.filter(x => { const i = left.indexOf(x); if (i >= 0) left.splice(i, 1); return i < 0 }) }

/** The rows that differ from the closest one-at-a-time result. */
export function difference(explorer, run) {
  const { state, serial } = explorer
  const got = state.canonical(run.changes).lines
  const options = permutations(run.actors.map((_, i) => i)).map(o => {
    const want = state.canonical(serial.get(o.join()).changes).lines
    return { order: o.map(i => run.actors[i].name).join(' then '), extra: minus(got, want).map(show), missing: minus(want, got).map(show) }
  })
  return options.sort((a, b) => a.extra.length + a.missing.length - b.extra.length - b.missing.length)[0]
}

export function finding(explorer, f) {
  const { run, kind } = f, out = [], name = i => run.actors[i].name
  out.push(paint(['red', 'bold'], TITLES[kind]) + paint('dim', `  ${f.count ? `${f.count} order${f.count === 1 ? '' : 's'}, ` : ''}shortest: --schedule ${schedule(run)}`), '', timeline(run), '')
  const list = (title, rows) => { if (rows.length) out.push(`  ${title}`, ...rows.slice(0, 8).map(r => `    ${cut(r, 160)}`), ...(rows.length > 8 ? [`    and ${rows.length - 8} more`] : [])) }
  if (kind === 'data') {
    const d = difference(explorer, run)
    out.push('  No one-at-a-time order leaves the database like this.')
    list('Ended with:', d.extra)
    list(`Running ${d.order} gives:`, d.missing)
  } else if (kind === 'answers') {
    out.push('  The database is fine, but the commands were told things that cannot all be true.')
    for (const a of run.actors) out.push(`    ${a.name} said: ${cut(oneLine(a.out) || '(nothing)', 120)}  (exit ${a.code})`)
    for (const o of permutations(run.actors.map((_, i) => i))) {
      const s = explorer.serial.get(o.join())
      out.push(`  Running ${o.map(name).join(' then ')} gives:`, ...s.actors.map(a => `    ${a.name} said: ${cut(oneLine(a.out) || '(nothing)', 120)}  (exit ${a.code})`))
    }
  } else if (kind === 'hang') {
    out.push(`  Neither side could finish: ${run.stuckAt.map(a => `${a.name} is ${a.status === 'blocked' ? 'waiting for a lock' : 'waiting inside the app'}`).join(', ')}.`)
    if (run.stuckAt.every(a => a.status !== 'blocked')) out.push('  A common cause is a full connection pool: each side holds a connection while it waits for a second one.')
  } else {
    out.push(`  ${name(f.actor)} got error ${f.error.code}, ${f.error.message}.\n  That never happens one at a time. The data is still correct.`)
  }
  return out.join('\n')
}

export function fixLine(f) {
  if (!f.works) return `  ${paint('red', 'no ')}  ${f.name}\n       ${f.reason in TITLES ? `still: ${TITLES[f.reason].toLowerCase()}` : f.reason}`
  const retry = f.retries ? `, but in ${f.retries} of them the database rejects one side with 40001 and your code has to retry it` : ''
  return `  ${paint('green', 'yes')}  ${f.name}\n       clean in all ${f.orders} orders${retry}`
}
