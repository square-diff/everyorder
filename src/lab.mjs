// Runs the commands against throwaway copies of the database, one chosen statement order at a time.
import { spawn } from 'node:child_process'
import { Client, ident } from './pg.mjs'

const NAMES = 'ABCD'
const sleep = ms => new Promise(r => setTimeout(r, ms))

export class Lab {
  copies = []
  n = 0
  made = new Set()
  children = new Set()
  constructor({ target, gate, commands, port, settle, timeout }) {
    Object.assign(this, { target, gate, commands, port, settle, timeout })
    this.prefix = `everyorder_${process.pid}_`
  }

  async open() {
    // Copies are made from this connection, so it must not sit in the source database.
    const at = database => Client.open({ ...this.target, database })
    const home = this.target.database === 'postgres' ? 'template1' : 'postgres'
    this.admin = await at(home)
    this.maker = await at(home) // copying is slow and must not hold up the lock checks
    const me = (await this.admin.query(`select rolsuper, rolcreatedb, current_setting('server_version_num')::int >= 130000 as recent from pg_roles where rolname = current_user`)).rows[0]
    if (me.recent !== 't') throw new Error('PostgreSQL 13 or newer is needed.')
    if (me.rolsuper !== 't' && me.rolcreatedb !== 't') throw new Error(`User "${this.target.user}" may not create databases, which everyorder needs for its throwaway copies. A superuser can run: ALTER ROLE ${ident(this.target.user)} CREATEDB`)
    // Settings pinned to the database are not copied with it.
    const { rows } = await this.admin.query(`select unnest(setconfig) as s from pg_db_role_setting s join pg_database d on d.oid = s.setdatabase where s.setrole = 0 and d.datname = $1`, [this.target.database])
    this.base = Object.fromEntries(rows.map(({ s }) => [s.slice(0, s.indexOf('=')), s.slice(s.indexOf('=') + 1)]))
    if (me.rolsuper === 't') this.base.deadlock_timeout = '100ms' // report deadlocks quickly
    this.template = await this.copy(this.target.database).catch(async e => {
      if (e.code === '3D000') throw new Error(`There is no database "${this.target.database}" on that server.`)
      if (e.code !== '55006') throw e
      const who = (await this.admin.query(`select distinct coalesce(nullif(application_name, ''), 'unnamed client') || ' (pid ' || pid || ')' as w from pg_stat_activity where datname = $1`, [this.target.database])).rows
      throw new Error(`"${this.target.database}" can only be copied while nothing else is connected to it. Close these first: ${who.map(r => r.w).join(', ') || 'unknown'}`)
    })
  }

  async copy(from) {
    if (this.closing) throw new Error('Interrupted.')
    const name = this.prefix + this.n++
    this.made.add(name)
    await this.maker.query(`create database ${ident(name)} template ${ident(from)}`)
    return name
  }
  /** Copying takes longer than most runs, so stay two ahead. */
  fresh() {
    while (this.copies.length < 3) { const c = this.copy(this.template); c.catch(() => {}); this.copies.push(c) }
    return this.copies.shift()
  }
  drop(name) {
    this.made.delete(name)
    // One connection does all copying and dropping in turn, so a copy still being made is finished before this runs.
    return this.maker.query(`drop database if exists ${ident(name)} with (force)`).catch(e => { if (!this.closing) throw e; console.error(`Could not drop the copy ${name}: ${e.message}`) })
  }
  /** Also called on Ctrl-C, while a run is still going: from here on nothing new may start. */
  close() { return (this.closing ??= this.#close()) }
  async #close() {
    await null // let `closing` be set first
    for (const c of this.children) kill(c)
    this.gate.close()
    if (!this.admin) return
    if (this.maker) {
      await Promise.all([...this.made].map(n => this.drop(n)))
      await this.maker.end()
    }
    await this.admin.end()
  }

  env() {
    const { user, database } = this.target
    const url = `postgresql://${encodeURIComponent(user)}:everyorder@127.0.0.1:${this.port}/${encodeURIComponent(database)}?sslmode=disable`
    return { ...process.env, DATABASE_URL: url, PGHOST: '127.0.0.1', PGPORT: String(this.port), PGUSER: user, PGPASSWORD: 'everyorder', PGDATABASE: database, PGSSLMODE: 'disable' }
  }
  spawn(command, stdio) {
    if (this.closing) throw new Error('Interrupted.')
    const child = spawn(command, { shell: true, detached: true, stdio, env: this.env() })
    this.children.add(child)
    child.once('close', () => this.children.delete(child))
    return child
  }

  /**
   * Runs the commands once on a fresh copy.
   * plan.serial: run these one after another. Otherwise follow plan.prefix, then keep going without switching.
   */
  async run(plan, variant = {}) {
    const { gate } = this
    if (this.app && !this.children.has(this.app)) await this.restartApp?.() // the last run crashed it
    const database = await this.fresh()
    gate.rewrite = variant.rewrite ?? null
    gate.strict = variant.strict ?? this.strict
    await gate.rebase(database, { ...this.base, ...variant.params })
    const r = { steps: [], nodes: [], choices: [], background: 0, diverged: false }
    const actors = this.commands.map((command, i) => ({ i, name: NAMES[i], command, status: 'idle', out: '', err: '', since: 0 }))
    const having = (...s) => actors.filter(a => s.includes(a.status))

    let wake = () => {}
    const pause = ms => Promise.race([new Promise(r => { wake = r }), sleep(ms)])
    const set = (a, status) => { a.status = status; a.since = Date.now(); wake() }

    gate.onArrive = (conn, batch) => {
      const live = having('running', 'stalled')
      let a = conn.actor
      if (!a || !['running', 'stalled', 'sent', 'blocked'].includes(a.status)) {
        // Only one side moves at a time, so a statement on a new or reused connection belongs to whoever moved last.
        a = conn.status === 'I' ? live.sort((x, y) => (y.moved ?? 0) - (x.moved ?? 0))[0] : null
      }
      if (a) conn.actor = a
      if (batch.kind === 'none') return false
      if (!a) { r.background++; return false }
      Object.assign(a, { conn, batch })
      set(a, 'held')
      return true
    }
    const launch = a => {
      a.child = this.spawn(a.command, ['ignore', 'pipe', 'pipe'])
      a.moved = r.steps.length + 0.5
      a.child.stdout.on('data', d => { a.out += d })
      a.child.stderr.on('data', d => { a.err += d })
      a.child.once('close', code => { a.code = code; if (a.status === 'held') a.conn.release(); set(a, 'done') })
      set(a, 'running')
    }
    const release = a => {
      const step = { actor: a.i, sql: a.batch.sqls.join('; '), values: a.batch.values, kind: a.batch.kind, open: false }
      r.steps.push(step)
      a.moved = r.steps.length
      set(a, 'sent')
      a.conn.release().then(answer => {
        Object.assign(step, { rows: answer.rows, first: answer.first, tag: answer.tag, error: answer.error, open: answer.status === 'T' })
        if (a.status === 'sent' || a.status === 'blocked') set(a, 'running')
      })
      return step
    }
    const waiting = async list => {
      const pids = list.filter(a => a.conn.backend).map(a => a.conn.backend.pid)
      const { rows } = await this.admin.query(`select pid from unnest('{${pids}}'::int[]) pid where cardinality(pg_blocking_pids(pid)) > 0`)
      return list.filter(a => rows.some(x => Number(x.pid) === a.conn.backend?.pid))
    }
    /** Waits until every side is at its next statement, waiting for a lock, or finished. */
    const settled = async () => {
      for (;;) {
        while (having('running', 'sent').length) {
          await pause(5)
          const slow = having('sent').filter(a => Date.now() - a.since > 4)
          if (slow.length) for (const a of await waiting(slow)) if (a.status === 'sent') { a.status = 'blocked'; r.steps.findLast(s => s.actor === a.i).waited = true }
          for (const a of having('running')) if (Date.now() - a.since > this.settle) a.status = 'stalled'
        }
        await gate.drained()
        const blocked = having('blocked')
        if (!blocked.length) return
        const still = await waiting(blocked)
        const freed = blocked.filter(a => a.status === 'blocked' && !still.includes(a))
        if (!freed.length) return
        for (const a of freed) a.status = 'sent'
      }
    }
    const stuck = () => Math.max(...actors.map(a => a.since)) < Date.now() - this.timeout

    try {
      if (plan.serial) {
        for (const i of plan.serial) {
          for (launch(actors[i]); actors[i].status !== 'done' && !r.hung;) {
            await settled()
            if (actors[i].status === 'held') release(actors[i])
            else if (actors[i].status !== 'done') { r.hung = stuck(); await pause(20) }
          }
          await gate.drained()
        }
      } else {
        for (const a of actors) { launch(a); await settled() }
        let last = -1, asleep = new Map()
        for (;;) {
          await settled()
          if (actors.every(a => a.status === 'done')) break
          const held = having('held')
          if (!held.length) { if ((r.hung = stuck())) break; await pause(20); continue }
          const k = r.nodes.length
          if (k === plan.prefix.length && plan.asleep) asleep = new Map(plan.asleep)
          const awake = held.filter(a => !asleep.has(a.i))
          if (!awake.length) { r.redundant = true; break }
          let pick = awake.find(a => a.i === last) ?? awake[0]
          if (k < plan.prefix.length) {
            const wanted = held.find(a => a.i === plan.prefix[k])
            if (wanted) pick = wanted
            else r.diverged = true
          }
          r.nodes.push({ last, asleep: new Map(asleep), options: awake.map(a => ({ i: a.i, kind: a.batch.kind })), pick: pick.i })
          r.choices.push(pick.i)
          // Two reads give the same result in either order, so that order need not be tried twice.
          for (const [i, kind] of asleep) if (i === pick.i || kind !== 'read' || pick.batch.kind !== 'read') asleep.delete(i)
          last = pick.i
          release(pick)
        }
      }
      if (r.redundant) {
        gate.onArrive = null
        for (const a of having('held')) { a.status = 'running'; a.conn.release() }
        for (const end = Date.now() + this.timeout; having('done').length < actors.length && Date.now() < end;) await pause(20)
      }
    } finally {
      gate.onArrive = null
      for (const a of actors) if (a.child && a.status !== 'done') kill(a.child)
    }
    if (r.hung) await this.restartApp?.() // its connections may be held forever now
    r.stuckAt = r.hung ? actors.filter(a => a.status !== 'done' && a.status !== 'idle').map(a => ({ name: a.name, status: a.status })) : null
    r.actors = actors.map(a => ({ name: a.name, command: a.command, code: a.code ?? null, out: a.out, err: a.err, ran: Boolean(a.child) }))
    if (!r.redundant && !r.hung) r.changes = await this.state.capture(database)
    this.drop(database).catch(() => this.made.add(database)) // try again at the end
    return r
  }
}

export function kill(child) { try { process.kill(-child.pid, 'SIGKILL') } catch { /* already gone */ } }
