// Reads what a run did to the database, in a form two runs can be compared by.
import { Client, ident } from './pg.mjs'

const SCHEMA = `
select c.oid, n.nspname as schema, c.relname as name,
  (select json_agg(json_build_object('name', a.attname, 'type', t.typname,
     'generated', a.attidentity <> '' or coalesce(pg_get_expr(d.adbin, d.adrelid) ~ 'nextval|uuid', false)) order by a.attnum)
   from pg_attribute a join pg_type t on t.oid = a.atttypid
   left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
   where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped) as cols,
  (select json_agg(a.attname) from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
   where i.indrelid = c.oid and i.indisprimary) as pk,
  (select json_agg(json_build_object('col', a.attname, 'table', k.confrelid::text, 'target', b.attname))
   from pg_constraint k join pg_attribute a on a.attrelid = k.conrelid and a.attnum = k.conkey[1]
   join pg_attribute b on b.attrelid = k.confrelid and b.attnum = k.confkey[1]
   where k.conrelid = c.oid and k.contype = 'f' and cardinality(k.conkey) = 1) as fks
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where c.relkind = 'r' and n.nspname !~ '^pg_' and n.nspname <> 'information_schema' order by 2, 3`

const key = (t, row) => JSON.stringify(t.pk.map(c => row[c]))

export class State {
  masks = new Set() // "table.column" values that differ between identical runs
  constructor(target, ignore) { this.target = target; this.ignore = new Set(ignore) }

  async #read(database, work) {
    const c = await Client.open({ ...this.target, database })
    try { return await work(c) } finally { await c.end() }
  }
  // shortcut: reads whole tables on every run, fine for a seeded test database; compare by xmin if big ones matter
  #rows(c, t) { return c.query(`select * from ${ident(t.schema)}.${ident(t.table)}`).then(r => r.rows) }

  async load(database) {
    await this.#read(database, async c => {
      this.tables = (await c.query(SCHEMA)).rows.map(r => ({
        oid: r.oid, schema: r.schema, table: r.name, name: r.schema === 'public' ? r.name : `${r.schema}.${r.name}`,
        cols: JSON.parse(r.cols ?? '[]'), pk: JSON.parse(r.pk ?? '[]'), fks: JSON.parse(r.fks ?? '[]'),
      })).filter(t => !this.ignore.has(t.name))
      this.byOid = new Map(this.tables.map(t => [t.oid, t]))
      this.size = 0
      for (const t of this.tables) {
        const rows = await this.#rows(c, t)
        this.size += rows.length
        t.before = new Map(rows.map(r => [JSON.stringify(r), 0]))
        for (const r of rows) t.before.set(JSON.stringify(r), t.before.get(JSON.stringify(r)) + 1)
        t.byKey = t.pk.length ? new Map(rows.map(r => [key(t, r), r])) : new Map()
      }
    })
  }

  /** The rows a run added, changed and deleted. */
  capture(database) {
    return this.#read(database, async c => {
      const changes = []
      for (const t of this.tables) {
        const left = new Map(t.before), kept = new Set()
        for (const row of await this.#rows(c, t)) {
          const text = JSON.stringify(row), n = left.get(text)
          if (t.pk.length) kept.add(key(t, row))
          if (n) left.set(text, n - 1)
          else {
            const old = t.pk.length ? t.byKey.get(key(t, row)) : undefined
            changes.push({ t, op: old ? 'update' : 'insert', row, old })
          }
        }
        for (const [text, n] of left) {
          const row = JSON.parse(text)
          if (n && !(t.pk.length && kept.has(key(t, row)))) for (let i = 0; i < n; i++) changes.push({ t, op: 'delete', row })
        }
      }
      return changes
    })
  }

  #generated(t, col) { return col.generated || (t.pk.includes(col.name) && this.masks.has(`${t.name}.${col.name}`)) }

  #value(changes, { t, op, row, old }, col, depth) {
    const v = row[col.name]
    if (v === null || op === 'delete') return v
    if (op === 'update' && old[col.name] === v) return v
    const fk = t.fks.find(f => f.col === col.name)
    const parent = fk && changes.find(c => c.op === 'insert' && c.t.oid === fk.table && c.row[fk.target] === v)
    if (parent && depth < 4) return `‹new ${parent.t.name} ${JSON.stringify(this.#row(changes, parent, depth + 1))}›`
    if (this.#generated(t, col)) return '‹new id›'
    if (/^time/.test(col.type)) return '‹time›'
    return this.masks.has(`${t.name}.${col.name}`) ? '‹varies›' : v
  }
  #row(changes, change, depth = 0) {
    const cols = change.t.cols.filter(c => !this.ignore.has(`${change.t.name}.${c.name}`))
    return Object.fromEntries(cols.map(c => [c.name, this.#value(changes, change, c, depth)]))
  }

  /** Run-independent description of the changes: generated ids, clock times and random values are blanked. */
  canonical(changes) {
    const rows = []
    for (const c of changes) {
      const row = this.#row(changes, c)
      const shown = c.op === 'update' ? Object.fromEntries(Object.entries(row).filter(([k, v]) => c.t.pk.includes(k) || c.old[k] !== v)) : row
      if (c.op === 'update' && Object.keys(shown).every(k => c.t.pk.includes(k))) continue
      rows.push({ table: c.t.name, op: c.op, row: shown })
    }
    const lines = rows.map(r => JSON.stringify(r)).sort()
    return { text: lines.join('\n'), lines }
  }

  /** Every freshly generated key value, so ids in command output can be matched up. */
  ids(changes) {
    return new Set(changes.filter(c => c.op === 'insert').flatMap(c => c.t.cols.filter(k => this.#generated(c.t, k)).map(k => c.row[k.name])))
  }

  /** Learns from two runs of the same order which columns are random. */
  learn(one, two) {
    for (let again = true, rounds = 0; again && rounds < 5; rounds++) {
      again = false
      if (this.canonical(one).text === this.canonical(two).text) return
      for (const t of this.tables) for (const col of t.cols) {
        const name = `${t.name}.${col.name}`
        if (this.masks.has(name)) continue
        const seen = run => run.filter(c => c.t === t).map(c => JSON.stringify(this.#value(run, c, col, 0))).sort().join()
        if (seen(one) !== seen(two)) { this.masks.add(name); again = true }
      }
    }
  }
}
