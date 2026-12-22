// Needs a PostgreSQL server where this user may create databases: TEST_DATABASE_URL=postgres://... npm test
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { Client, parseUrl, msg, int16, int32 } from '../src/pg.mjs'
import { Gate } from '../src/proxy.mjs'

const url = process.env.TEST_DATABASE_URL
const at = f => JSON.stringify(new URL(f, import.meta.url).pathname.replace(/%20/g, ' '))
const node = JSON.stringify(process.execPath)
const shop = args => `${node} ${at('../examples/shop.mjs')} ${args}`
const setup = ['--setup', new URL('../examples/shop.sql', import.meta.url).pathname.replace(/%20/g, ' ')]

function cli(...args) {
  return new Promise(resolve => {
    const p = spawn(process.execPath, [new URL('../bin/everyorder.mjs', import.meta.url).pathname.replace(/%20/g, ' '), '--db', url, ...args])
    let out = '', err = ''
    p.stdout.on('data', d => { out += d }); p.stderr.on('data', d => { err += d })
    p.on('close', code => resolve({ code, out, err, json: args.includes('--json') && out ? JSON.parse(out) : null }))
  })
}
const kinds = r => r.json.findings.map(f => f.kind)
const fix = (r, name) => r.json.fixes.find(f => f.name.startsWith(name))

describe('against PostgreSQL', { skip: !url && 'set TEST_DATABASE_URL', concurrency: 4 }, () => {
  it('finds a lost update, and which fixes work', async () => {
    const r = await cli('--json', ...setup, shop('buy ann'), shop('buy ben'))
    assert.equal(r.code, 1, r.err)
    assert.deepEqual(kinds(r), ['data'])
    assert.ok(r.json.complete && !r.json.diverged)
    assert.ok(fix(r, 'SERIALIZABLE').works && fix(r, 'SERIALIZABLE').retries > 0)
    assert.ok(fix(r, 'FOR UPDATE').works && fix(r, 'FOR UPDATE').retries === 0)
  })
  it('finds write skew, which REPEATABLE READ does not stop', async () => {
    const r = await cli('--json', ...setup, shop('go-home ana'), shop('go-home bo'))
    assert.deepEqual(kinds(r), ['data'])
    assert.ok(!fix(r, 'REPEATABLE').works && fix(r, 'SERIALIZABLE').works)
  })
  it('passes safe code, although order ids differ between runs', async () => {
    const r = await cli('--json', ...setup, shop('buy-safely ann'), shop('buy-safely ben'))
    assert.equal(r.code, 0, r.err)
    assert.ok(r.json.complete && r.json.orders >= 2)
  })
  it('one command runs against itself, and an unhandled unique violation is reported', async () => {
    const r = await cli('--json', ...setup, shop('signup a@example.com'))
    assert.deepEqual(kinds(r), ['error'])
    assert.equal(r.json.findings[0].steps.find(s => s.error).error.code, '23505')
  })
  it('notices when only the answers are wrong', async () => {
    // Both are told they hold the seat; the table alone looks like the second one booked it.
    const run = who => `${node} ${at('fixtures.mjs')} seat ${who}`
    const r = await cli('--json', '--no-fixes', '--setup', new URL('seat.sql', import.meta.url).pathname.replace(/%20/g, ' '), run('ann'), run('ben'))
    assert.deepEqual(kinds(r), ['answers'], r.err)
  })
  it('finds a deadlock and replays it', async () => {
    const run = ids => `${node} ${at('fixtures.mjs')} lock ${ids}`
    const args = ['--json', '--no-fixes', ...setup, run('ana bo'), run('bo ana')]
    const r = await cli(...args)
    assert.deepEqual(kinds(r), ['deadlock'], r.err)
    const again = await cli('--schedule', r.json.findings[0].schedule, ...args)
    assert.equal(again.json.kind, 'deadlock')
    assert.equal((await cli('--schedule', 'AAABBB', ...args)).code, 0)
  })
  it('tests a running server whose requests share a pool, and survives it getting stuck', async () => {
    const port = 7300 + (process.pid % 500)
    const get = path => `${node} ${at('fixtures.mjs')} get http://127.0.0.1:${port}/${path}`
    const server = ['--app', `${node} ${at('fixtures.mjs')} serve ${port}`, '--ready', `http://127.0.0.1:${port}/`, '--timeout', '3', '--json', ...setup]
    const r = await cli(...server, get('buy'))
    assert.deepEqual(kinds(r), ['data'], r.err)
    assert.ok(fix(r, 'FOR UPDATE').works)
    assert.deepEqual(kinds(await cli(...server, get('nested'))), ['hang'])
  })
  it('copes with a client that hangs up while it is held back', async () => {
    const r = await cli('--json', '--no-fixes', '--max-runs', '10', ...setup, `${node} ${at('fixtures.mjs')} impatient`, shop('buy ann'))
    assert.ok(r.code < 2, r.err)
  })
  it('explains what is wrong when it cannot test', async () => {
    const quiet = await cli(...setup, 'echo hello')
    assert.equal(quiet.code, 2)
    assert.match(quiet.err, /sent nothing through everyorder/)
    assert.match((await cli('--setup', '/nope', 'true')).err, /nope/)
    assert.match((await cli('--app', 'exit 3', '--ready', 'http://127.0.0.1:1/', 'true')).err, /stopped while starting \(exit code 3\)/)
  })
  it('keeps settings and prepared statements when it swaps the database under a connection', async () => {
    const target = parseUrl(url), gate = new Gate(target)
    const port = await gate.listen(0)
    const c = await Client.open({ ...target, host: '127.0.0.1', port })
    const run = () => new Promise((resolve, reject) => {
      c.waiting.push({ resolve, reject, rows: [], fields: [] })
      c.sock.write(Buffer.concat([msg('B', '', 'mine', int16(0), int16(0), int16(0)), msg('E', '', int32(0)), msg('S')]))
    })
    c.sock.write(msg('P', 'mine', "select current_setting('work_mem')", int16(0)))
    await c.query("set work_mem = '7MB'")
    assert.deepEqual((await run()).values, [['7MB']])
    await gate.rebase('template1')
    assert.deepEqual((await run()).values, [['7MB']])
    assert.equal((await c.query('select current_database() d')).rows[0].d, 'template1')
    await c.end()
    gate.close()
  })
  it('leaves no databases behind, whenever it is interrupted', async () => {
    const interrupted = async delay => {
      const p = spawn(process.execPath, [new URL('../bin/everyorder.mjs', import.meta.url).pathname.replace(/%20/g, ' '), '--db', url, ...setup, shop('buy ann')])
      await new Promise(r => setTimeout(r, delay))
      p.kill('SIGINT')
      await new Promise(r => p.once('close', r))
      return p.pid
    }
    const pids = []
    for (const delay of [150, 300, 600, 1000, 1500, 2500]) pids.push(await interrupted(delay))
    const c = await Client.open(parseUrl(url))
    try {
      const { rows } = await c.query(`select datname from pg_database where datname ~ '^everyorder_(${pids.join('|')})_'`)
      assert.deepEqual(rows, [])
    } finally { await c.end() }
  })
})
