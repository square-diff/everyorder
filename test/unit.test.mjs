import test from 'node:test'
import assert from 'node:assert/strict'
import { classify, withRowLock, isSessionSet, setsIsolation } from '../src/sql.mjs'
import { Framer, msg, parseUrl } from '../src/pg.mjs'
import { tokens, permutations } from '../src/explore.mjs'

test('statements that cannot affect the other side are let through', () => {
  for (const s of ['BEGIN', 'begin isolation level serializable', 'SET search_path = x', 'SELECT 1', '', '-- hi', 'SAVEPOINT a', 'select t.oid from pg_catalog.pg_type t', 'SELECT pg_advisory_unlock_all(); CLOSE ALL; RESET ALL;']) assert.equal(classify([s]), 'none', s)
})
test('plain reads are recognised, anything doubtful counts as a write', () => {
  for (const s of ['SELECT * FROM a', 'select count(*) from a where b in (1,2)', "SELECT 'delete' FROM a", 'WITH x AS (SELECT 1 FROM a) SELECT * FROM x', '(select 1 from a) union (select 2 from b)']) assert.equal(classify([s]), 'read', s)
  for (const s of ['SELECT * FROM a FOR UPDATE', 'select * from a for no key update', 'SELECT take(1)', 'SELECT nextval(\'s\') FROM a', 'WITH x AS (DELETE FROM a RETURNING *) SELECT * FROM x', 'SELECT pg_advisory_lock(1)', 'select * into b from a', 'UPDATE a SET b=1', 'CALL f()', 'SELECT "odd name"(1) FROM a', 'EXECUTE s', '/* x */ insert into a values (1)', 'rollback to savepoint a']) assert.equal(classify([s]), 'write', s)
  assert.equal(classify(['COMMIT']), 'end')
  assert.equal(classify(['BEGIN; SELECT * FROM a; UPDATE a SET b = 1; COMMIT']), 'write')
})
test('quotes and comments cannot hide or fake a statement', () => {
  assert.equal(classify(["SELECT ';delete from a' FROM b"]), 'read')
  assert.equal(classify(["SELECT 'it''s' FROM b; DELETE FROM a"]), 'write')
  assert.equal(classify(['SELECT $x$ update $x$ FROM b']), 'read')
})
test('row locks are only added where PostgreSQL accepts them', () => {
  assert.equal(withRowLock('SELECT a FROM b WHERE c = $1;'), 'SELECT a FROM b WHERE c = $1\nFOR UPDATE')
  assert.equal(withRowLock('SELECT a FROM b -- note'), 'SELECT a FROM b -- note\nFOR UPDATE')
  for (const s of ['SELECT count(*) FROM a', 'SELECT DISTINCT a FROM b', 'SELECT 1', 'SELECT a FROM b FOR UPDATE', 'UPDATE a SET b = 1', 'SELECT 1 FROM a; SELECT 2 FROM b']) assert.equal(withRowLock(s), null, s)
})
test('session settings', () => {
  assert.ok(isSessionSet('SET search_path TO x'))
  assert.ok(!isSessionSet('SET LOCAL x = 1') && !isSessionSet('set transaction isolation level serializable'))
  assert.ok(setsIsolation(['BEGIN ISOLATION LEVEL SERIALIZABLE']) && !setsIsolation(["select 'isolation level'"]))
})
test('messages split across packets are put back together', () => {
  const all = Buffer.concat([msg('Q', 'select 1'), msg('S')]), f = new Framer(), got = []
  for (const byte of all) { f.push(Buffer.from([byte])); for (let m; (m = f.next());) got.push(m.type) }
  assert.deepEqual(got, ['Q', 'S'])
  f.push(Buffer.from([81, 0, 0, 0, 1]))
  assert.throws(() => f.next())
})
test('database URLs', () => {
  const t = parseUrl('postgres://me:p%40ss@db:6000/shop')
  assert.deepEqual(t, { host: 'db', port: 6000, user: 'me', password: 'p@ss', database: 'shop' })
  assert.equal(parseUrl('postgres:///x?host=/tmp').host, '/tmp')
  assert.throws(() => parseUrl('mysql://x'))
  assert.throws(() => parseUrl('postgres//me:hunter2@db'), e => !e.message.includes('hunter2'))
})
test('output is compared word by word with clock times blanked', () => {
  assert.deepEqual(tokens('at 2026-01-02T03:04:05Z, id 7'), ['at', ' ', '‹', 'time', '›', ',', ' ', 'id', ' ', '7'])
  assert.equal(permutations([0, 1, 2]).length, 6)
})
