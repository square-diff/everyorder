import { parseArgs } from 'node:util'
import { readFileSync } from 'node:fs'
import { parseUrl, Client } from './pg.mjs'
import { Gate } from './proxy.mjs'
import { Lab, kill } from './lab.mjs'
import { State } from './state.mjs'
import { Explorer, KINDS } from './explore.mjs'
import { TITLES, finding, fixLine, schedule, timeline, difference } from './report.mjs'

const HELP = `everyorder: find race conditions between your app and PostgreSQL

  everyorder --db URL [options] COMMAND [COMMAND ...]

Runs the commands at the same time, in every order their SQL statements can
interleave, and reports any result you could not get by running them one at a
time. With a single command, it runs against itself. Up to 4 commands.

Your database is only copied, never written to. Commands reach the copies
through DATABASE_URL and the PG* variables, which everyorder sets for them.

  --db URL          database to copy (default: DATABASE_URL)
  --setup FILE      SQL to run on the copy first, such as test data
  --app COMMAND     start your server first, for commands that call it
  --ready URL       wait until this address answers (needed with --app)
  --port N          port the app and commands connect to (default: any free one)
  --ignore NAME     leave out a table, or a table.column (repeatable)
  --schedule ABBA   run just this order and show it
  --max-runs N      stop after this many runs (default: 1000)
  --settle MS       how long a side may think before the other goes on (default: 1000)
  --timeout SEC     give up on a stuck run after this long (default: 15)
  --no-fixes        do not look for a fix
  --json            print the result as JSON

Exit code: 0 no race found, 1 race found, 2 could not test.`

const OPTIONS = {
  db: { type: 'string' }, setup: { type: 'string' }, app: { type: 'string' }, ready: { type: 'string' }, port: { type: 'string' },
  ignore: { type: 'string', multiple: true }, schedule: { type: 'string' }, 'max-runs': { type: 'string' }, settle: { type: 'string' },
  timeout: { type: 'string' }, 'no-fixes': { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, version: { type: 'boolean' },
}

export async function main(argv) {
  let lab
  const stop = async code => { await lab?.close(); process.exit(code) }
  const onSignal = () => { stop(130) }
  process.once('SIGINT', onSignal).once('SIGTERM', onSignal)
  try {
    const { values: o, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true })
    if (o.help || !argv.length) { console.log(HELP); return 0 }
    if (o.version) { console.log(JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version); return 0 }
    const number = (name, fallback) => {
      if (o[name] === undefined) return fallback
      const n = Number(o[name])
      if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} needs a whole number above zero.`)
      return n
    }
    const url = o.db ?? process.env.DATABASE_URL
    if (!url) throw new Error('Which database? Pass --db postgres://user@localhost/name')
    if (!positionals.length) throw new Error('Which command should run? Put it in quotes after the options.')
    if (positionals.length > 4) throw new Error('At most 4 commands: the number of orders explodes beyond that.')
    if (o.app && !o.ready) throw new Error('--app needs --ready, the address that answers once your server is up.')
    const commands = positionals.length === 1 ? [positionals[0], positionals[0]] : positionals
    if (o.schedule && !/^[A-D]+$/i.test(o.schedule)) throw new Error('--schedule is a string of letters such as ABBA.')
    const [portNumber, maxRuns, settle, timeout] = [number('port', 0), number('max-runs', 1000), number('settle', 1000), number('timeout', 15)]
    const setup = o.setup && readFileSync(o.setup, 'utf8')

    const target = parseUrl(url)
    const gate = new Gate(target)
    const port = await gate.listen(portNumber)
    lab = new Lab({ target, gate, commands, port, settle, timeout: timeout * 1000 })
    const live = process.stderr.isTTY && !o.json
    const status = text => { if (live) process.stderr.write(`\r\x1b[2K${text}`) }
    status('Copying the database…')
    await lab.open()
    if (setup) {
      const c = await Client.open({ ...target, database: lab.template }, lab.base)
      try { await c.query(setup) } catch (e) { throw new Error(`${o.setup}: ${e.message}`) } finally { await c.end() }
    }
    if (o.app) {
      // Whatever the server does to the database while it starts, such as migrations, becomes part of the copy.
      await startApp(lab, o, timeout, lab.template)
      // The template cannot be copied while the app's connections sit in it, so close them, then give them a copy of their own.
      await gate.rebase(lab.template, lab.base)
      await gate.rebase(await lab.copy(lab.template), lab.base)
      lab.restartApp = async () => startApp(lab, o, timeout, await lab.fresh())
    }
    const state = lab.state = new State(target, o.ignore ?? [])
    await state.load(lab.template)
    const known = new Set(state.tables.flatMap(t => [t.name, ...t.cols.map(c => `${t.name}.${c.name}`)]))
    const typo = o.ignore?.find(n => n.includes('.') && !known.has(n) && !state.ignore.has(n.split('.').slice(0, -1).join('.')))
    if (typo) throw new Error(`--ignore ${typo}: there is no such column.`)
    if (state.size > 100000 && !o.json) console.error(`This database has ${state.size.toLocaleString('en')} rows and all of them are read after every run. A small test database is much faster.`)

    let total = 0
    const explorer = new Explorer(lab, state, { maxRuns, onRun: (_, sum) => status(`${++total} runs${sum?.bad ? `, ${sum.bad} bad` : ''}`) })
    await explorer.baseline()

    if (o.schedule) {
      const { run, verdict } = await explorer.single([...o.schedule.toUpperCase()].map(c => c.charCodeAt(0) - 65))
      status('')
      if (run.diverged) console.error(`That order was not possible. This is ${schedule(run)} instead.`)
      if (o.json) console.log(JSON.stringify(asJson(explorer, verdict ? { ...verdict, run } : { kind: null, run }), null, 2))
      else console.log(verdict && verdict.kind !== 'retry' ? finding(explorer, { ...verdict, run }) : `${timeline(run)}\n\n  ${verdict ? 'The database rejected one side (40001). Your code has to retry it.' : 'This order is fine.'}`)
      return verdict && verdict.kind !== 'retry' ? 1 : 0
    }

    const result = await explorer.explore()
    const found = KINDS.filter(k => result.found.has(k)).map(k => result.found.get(k))
    status('')
    const coverage = result.complete ? `all ${result.orders} orders tried` : `stopped ${result.stopped} with orders left to try`
    if (!o.json) {
      for (const f of found) console.log(finding(explorer, f) + '\n')
      console.log(found.length ? `${result.bad} of ${result.orders} orders go wrong (${coverage}).` : `No race found: ${coverage}.`)
      if (result.retries) console.log(`In ${result.retries} orders the database rejected one side with 40001. That is safe only if your code retries.`)
      if (result.diverged) console.log(`${result.diverged} runs did not follow the planned order, so some orders may be missing. A higher --settle can help.`)
      if (result.background) console.log(`${result.background} statements came from neither command, such as a background job, and were let straight through.`)
    }
    const fixes = []
    if (found.some(f => f.kind !== 'hang') && !o['no-fixes']) {
      if (!o.json) console.log('\nWould it help?')
      for await (const f of explorer.tryFixes(result)) { fixes.push(f); status(''); if (!o.json) console.log(fixLine(f)) }
      const loose = found.some(f => ['data', 'answers'].includes(f.kind) && f.run.steps.some(s => s.kind === 'read' && !s.open))
      if (!o.json && !fixes.some(f => f.works) && loose) console.log('\n  Some reads run outside a transaction, so neither isolation nor locks can protect them.\n  Put the read and the write in one transaction, or do both in a single statement.')
      if (!o.json && found.some(f => f.error?.code === '23505')) console.log('\n  The unique index did its job. Use INSERT ... ON CONFLICT, or catch error 23505 and answer as you do when the row already exists.')
      if (!o.json && found.some(f => f.kind === 'deadlock')) console.log('\n  Deadlocks go away when every command locks the same rows in the same order.')
    }
    if (o.json) {
      const { orders, bad, runs, complete, retries, diverged, background } = result
      console.log(JSON.stringify({ race: found.length > 0, orders, bad, runs, complete, retries, diverged, background, findings: found.map(f => asJson(explorer, f)), fixes }, null, 2))
    }
    return found.length ? 1 : 0
  } catch (e) {
    if (process.stderr.isTTY) process.stderr.write('\r\x1b[2K')
    const refused = e.code === 'ECONNREFUSED' || e.errors?.[0]?.code === 'ECONNREFUSED'
    console.error(refused ? 'Could not reach PostgreSQL at that address. Is it running?' : e.message)
    if (process.env.EVERYORDER_DEBUG) console.error(e)
    return 2
  } finally {
    await lab?.close()
    process.off('SIGINT', onSignal).off('SIGTERM', onSignal)
  }
}

async function startApp(lab, o, timeout, database) {
  if (lab.app) {
    const gone = new Promise(r => lab.app.once('close', r))
    kill(lab.app)
    if (lab.children.has(lab.app)) await gone
  }
  await lab.gate.rebase(database, lab.base)
  const app = lab.app = lab.spawn(o.app, ['ignore', 'pipe', 'pipe'])
  let log = '', exited = null
  for (const s of [app.stdout, app.stderr]) s.on('data', d => { log = (log + d).slice(-2000) })
  app.once('close', code => { exited = code ?? 'killed' })
  const fail = why => { kill(app); throw new Error(`${why}${log ? `\n\nIts last output:\n${log.trim()}` : ''}`) }
  for (const end = Date.now() + Math.max(timeout, 60) * 1000; ;) {
    if (exited !== null) fail(`The app stopped while starting (exit code ${exited}).`)
    if (await fetch(o.ready, { signal: AbortSignal.timeout(2000) }).then(r => { r.body?.cancel(); return true }, () => false)) break
    if (Date.now() > end) fail(`Nothing answered at ${o.ready}.`)
    await new Promise(r => setTimeout(r, 100))
  }
}

function asJson(explorer, f) {
  return {
    kind: f.kind, title: TITLES[f.kind] ?? null, orders: f.count, schedule: schedule(f.run),
    steps: f.run.steps.map(s => ({ actor: 'ABCD'[s.actor], sql: s.sql, values: s.values, waited: Boolean(s.waited), rows: s.rows, first: s.first, error: s.error && { code: s.error.code, message: s.error.message } })),
    actors: f.run.actors.map(({ name, command, code, out }) => ({ name, command, code, out })),
    ...(f.kind === 'data' ? { difference: difference(explorer, f.run) } : {}),
  }
}
