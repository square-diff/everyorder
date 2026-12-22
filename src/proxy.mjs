// Sits between the app and PostgreSQL. Holds each statement until the scheduler lets it go.
import net from 'node:net'
import { Framer, SSL_REQUEST, GSS_REQUEST, CANCEL_REQUEST, msg, int32, readStr, connect, errorFields, dataRow, readable, PgError } from './pg.mjs'
import { classify, isSessionSet, setsIsolation } from './sql.mjs'

export class Gate {
  conns = new Set()
  closing = new Set()
  rewrite = null // sql => sql, used to try out fixes
  onArrive = null // (conn, batch) => true to hold the batch; null lets everything through
  params = {}
  constructor(target) { this.target = target }

  listen(port) {
    this.server = net.createServer(sock => new Front(this, sock))
    return new Promise((resolve, reject) => {
      this.server.once('error', e => reject(e.code === 'EADDRINUSE' ? new Error(`Port ${port} is in use. Pick another with --port.`) : e))
      this.server.listen(port, '127.0.0.1', () => resolve(this.server.address().port))
    })
  }
  /** Points every open app connection at another database. They reconnect on their next statement. */
  async rebase(database, params = {}) {
    this.params = params
    this.target = { ...this.target, database }
    for (const c of this.conns) c.detach()
    await this.drained()
  }
  async drained() { while (this.closing.size) await Promise.all(this.closing) }
  close() { for (const c of this.conns) c.sock.destroy(); this.server?.close() }
}

class Front {
  named = new Map() // every prepared statement the app has asked for, by name
  prepared = new Map() // the ones a server has actually been sent
  portals = new Map()
  sets = []
  queue = []
  msgs = []
  status = 'I'
  current = null // sent to the server, waiting for its answer
  held = null
  backend = null
  constructor(gate, sock) {
    this.gate = gate
    this.sock = sock
    this.framer = new Framer(true)
    gate.conns.add(this)
    sock.setNoDelay(true)
    sock.on('error', () => {})
    sock.on('close', () => { gate.conns.delete(this); this.held = null; this.queue = []; this.current?.done({ lost: true }); this.dropBackend() })
    sock.on('data', d => {
      try { this.framer.push(d); for (let m; (m = this.framer.next());) this.onMessage(m) } catch (e) { this.refuse(e) }
    })
  }

  refuse(e) {
    const f = e.fields ?? { S: 'FATAL', V: 'FATAL', C: '08006', M: `everyorder: ${e.message}` }
    this.sock.end(msg('E', ...Object.entries(f).map(([k, v]) => Buffer.from(k + v + '\0')), Buffer.from([0])))
  }

  onMessage(m) {
    if (this.framer.startup) return this.onStartup(m)
    const raw = Buffer.from(m.raw)
    if (this.copying) return this.backend?.sock.write(raw)
    if (m.type === 'X') return this.sock.end()
    if (m.type === 'd' || m.type === 'c' || m.type === 'f') return // leftovers of a COPY the server already refused
    this.msgs.push({ type: m.type, raw, body: raw.subarray(5) })
    if ('QSHF'.includes(m.type)) { this.queue.push(this.toBatch(this.msgs)); this.msgs = []; this.pump() }
  }

  onStartup(m) {
    const code = m.body.readInt32BE(0)
    if (code === SSL_REQUEST || code === GSS_REQUEST) return this.sock.write('N')
    if (code === CANCEL_REQUEST) {
      const victim = [...this.gate.conns].find(c => c.key?.equals(m.body.subarray(4)))
      const { host, port } = this.gate.target
      if (victim?.backend) {
        const s = host.startsWith('/') ? net.connect(`${host}/.s.PGSQL.${port}`) : net.connect(port, host)
        s.on('error', () => {}).end(msg('', int32(CANCEL_REQUEST), victim.backend.key))
      }
      return this.sock.end()
    }
    if (code >> 16 !== 3) throw new Error('unsupported protocol version')
    this.params = {}
    for (let at = 4, k, v; m.body[at];) {
      [k, at] = readStr(m.body, at); [v, at] = readStr(m.body, at)
      if (!['user', 'database', 'replication'].includes(k) && !k.startsWith('_pq_.')) this.params[k] = v
    }
    this.framer.startup = false
    this.attach().then(b => {
      this.key = b.key
      this.sock.write(Buffer.concat([msg('R', int32(0)), ...b.greeting, msg('K', b.key), msg('Z', Buffer.from('I'))]))
    }).catch(e => this.refuse(e))
  }

  toBatch(msgs) {
    const batch = { msgs, sqls: [], values: null, end: msgs.at(-1).type }
    for (const m of msgs) {
      if (m.type === 'Q') batch.sqls.push(readStr(m.body, 0)[0])
      else if (m.type === 'P') {
        const [name, a] = readStr(m.body, 0), [sql, b] = readStr(m.body, a)
        Object.assign(m, { name, sql, tail: Buffer.from(m.body.subarray(b)) })
        this.named.set(name, m)
      } else if (m.type === 'B') {
        const [portal, a] = readStr(m.body, 0), [name, b] = readStr(m.body, a)
        this.portals.set(portal, { sql: this.named.get(name)?.sql ?? '', values: boundValues(m.body, b) })
      } else if (m.type === 'E') {
        const p = this.portals.get(readStr(m.body, 0)[0])
        if (p) { batch.sqls.push(p.sql); batch.values = p.values }
      } else if (m.type === 'C' && m.body[0] === 0x53) this.named.delete(readStr(m.body, 1)[0])
      else if (m.type === 'F') batch.sqls.push('call fastpath')
    }
    return batch
  }

  rewritten(sql) { return this.gate.rewrite?.(sql) ?? sql }

  /** What a batch can do to the other side, given the transaction it runs in. */
  kind(batch) {
    const sqls = batch.sqls.map(s => this.rewritten(s))
    if (this.status === 'I') this.txn = { wrote: false, strict: this.gate.strict }
    if (setsIsolation(sqls)) this.txn.strict = true
    const k = classify(sqls)
    if (k === 'write') this.txn.wrote = true
    // Under READ COMMITTED, ending a transaction that only read changes nothing for anyone.
    if (k === 'end') return this.txn.wrote || this.txn.strict ? 'write' : 'none'
    return k
  }

  pump() {
    while (!this.current && !this.held && !this.connecting && this.queue.length) {
      const batch = this.queue.shift()
      batch.kind = this.kind(batch)
      if (this.gate.onArrive?.(this, batch)) { this.held = batch; return }
      this.send(batch)
    }
  }
  release() {
    const b = this.held
    this.held = null
    return b ? this.send(b) : Promise.resolve({ lost: true }) // the client hung up while it was held
  }

  /** Sends a batch and resolves with what came back. */
  send(batch) {
    const answer = new Promise(resolve => { batch.done = r => { if (this.current === batch) this.current = null; resolve(r) } })
    batch.answer = { rows: 0, first: null, error: null }
    const bare = batch.end === 'H' && !batch.sqls.length // a Flush with nothing executed: no end marker to wait for
    if (!bare) this.current = batch
    const write = () => {
      if (!this.backend) return batch.done({ lost: true })
      this.backend.sock.write(Buffer.concat(batch.msgs.map(m =>
        m.type === 'Q' && this.gate.rewrite ? msg('Q', this.rewritten(readStr(m.body, 0)[0]))
          : m.type === 'P' && this.gate.rewrite ? this.parseMessage(m) : m.raw)))
      for (const m of batch.msgs) {
        if (m.type === 'P' && m.name) this.prepared.set(m.name, m)
        else if (m.type === 'C' && m.body[0] === 0x53) this.prepared.delete(readStr(m.body, 1)[0])
      }
      for (const sql of batch.sqls) if (isSessionSet(sql)) this.sets.push(sql)
      if (bare) batch.done({})
    }
    if (this.backend) write()
    else this.attach().then(write, e => { this.refuse(e); batch.done({ lost: true }) })
    return answer
  }
  parseMessage(m) { return msg('P', m.name, this.rewritten(m.sql), m.tail) }

  async attach() {
    this.connecting = true
    try {
      const { gate } = this
      const b = await connect(gate.target, { ...this.params, ...gate.params })
      // The app thinks this is the connection it always had, so give it back its settings and prepared statements.
      const again = [...this.sets.map(s => msg('Q', s)), ...[...this.prepared.values()].flatMap(m => [this.parseMessage(m), msg('S')])]
      if (again.length) await replay(b, again)
      b.sock.on('data', d => { b.framer.push(d); for (let m; (m = b.framer.next());) this.onAnswer(m) })
      b.sock.on('close', () => { if (this.backend === b) { this.backend = null; this.sock.destroy() } })
      if (this.sock.destroyed) b.sock.end(msg('X'))
      else this.backend = b
      return b
    } finally { this.connecting = false; queueMicrotask(() => this.pump()) }
  }

  onAnswer(m) {
    const a = this.current?.answer
    if (a) {
      if (m.type === 'D') { a.rows++; a.first ??= dataRow(m.body, readable) }
      else if (m.type === 'C') { a.tag = readStr(m.body, 0)[0] }
      else if (m.type === 'E') a.error = new PgError(errorFields(m.body))
      else if (m.type === 'G') this.copying = true
    }
    if (m.type === 'Z') { this.status = String.fromCharCode(m.body[0]); this.copying = false }
    const over = this.current && (m.type === 'Z' || (this.current.end === 'H' && 'CIsE'.includes(m.type)))
    if (over) this.current.done({ ...a, status: this.status })
    this.sock.write(Buffer.from(m.raw))
    if (over) this.pump()
  }

  dropBackend() {
    const b = this.backend
    if (!b) return
    this.backend = null
    const gone = new Promise(r => b.sock.once('close', r)).then(() => this.gate.closing.delete(gone))
    this.gate.closing.add(gone)
    b.sock.end(msg('X'))
    // A backend stuck waiting for a lock does not read the goodbye.
    setTimeout(() => b.sock.destroy(), 1000).unref()
  }
  detach() {
    const busy = this.current || this.held || this.status !== 'I'
    this.dropBackend()
    if (busy) this.sock.destroy()
  }
}

function boundValues(body, at) {
  const formats = Array.from({ length: body.readInt16BE(at) }, (_, i) => body.readInt16BE(at + 2 + i * 2))
  at += 2 + formats.length * 2
  const n = body.readInt16BE(at); at += 2
  return Array.from({ length: n }, (_, i) => {
    const len = body.readInt32BE(at); at += 4
    if (len < 0) return null
    const v = body.subarray(at, at + len); at += len
    return (formats.length === 1 ? formats[0] : formats[i]) ? readable(v) : v.toString()
  })
}

function replay(b, messages) {
  return new Promise((resolve, reject) => {
    let left = messages.filter(m => m[0] === 0x51 || m[0] === 0x53).length // one answer per Query or Sync
    const lost = () => reject(new Error('The server closed the connection'))
    const onData = d => {
      b.framer.push(d)
      for (let m; (m = b.framer.next());) if (m.type === 'Z' && !--left) { b.sock.off('data', onData); b.sock.off('close', lost); resolve() }
    }
    b.sock.on('data', onData); b.sock.on('close', lost)
    b.sock.write(Buffer.concat(messages))
  })
}
