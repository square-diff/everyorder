// The parts of the PostgreSQL wire protocol (v3) the proxy and the admin queries need.
import net from 'node:net'
import os from 'node:os'
import crypto from 'node:crypto'

export const SSL_REQUEST = 80877103, GSS_REQUEST = 80877104, CANCEL_REQUEST = 80877102

const cstr = s => Buffer.from(s + '\0')
export function msg(type, ...parts) {
  const body = Buffer.concat(parts.map(p => (typeof p === 'string' ? cstr(p) : p)))
  const head = Buffer.alloc(type ? 5 : 4)
  if (type) head.write(type, 0, 'latin1')
  head.writeInt32BE(body.length + 4, type ? 1 : 0)
  return Buffer.concat([head, body])
}
export const int32 = n => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b }
export const int16 = n => { const b = Buffer.alloc(2); b.writeInt16BE(n); return b }
export function readStr(buf, at) {
  const end = buf.indexOf(0, at)
  return [buf.toString('utf8', at, end), end + 1]
}

/** Splits a byte stream into protocol messages. `startup` framing has no type byte. */
export class Framer {
  constructor(startup = false) { this.buf = Buffer.alloc(0); this.startup = startup }
  push(chunk) { this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk }
  next() {
    const at = this.startup ? 0 : 1
    if (this.buf.length < at + 4) return null
    const end = at + this.buf.readInt32BE(at)
    if (end < at + 4) throw new Error('not a PostgreSQL message')
    if (this.buf.length < end) return null
    const raw = this.buf.subarray(0, end)
    this.buf = this.buf.subarray(end)
    return { type: this.startup ? '' : String.fromCharCode(raw[0]), raw, body: raw.subarray(at + 4) }
  }
}

export function parseUrl(text) {
  let u
  try { u = new URL(text) } catch { throw new Error(`Not a database URL: ${text.replace(/:[^:@/]*@/, ':***@')}`) }
  if (!/^postgres(ql)?:$/.test(u.protocol)) throw new Error('The database URL has to start with postgres://')
  if (['require', 'verify-ca', 'verify-full'].includes(u.searchParams.get('sslmode')))
    throw new Error('TLS connections are not supported. Use a local or CI database.')
  const user = decodeURIComponent(u.username) || process.env.PGUSER || os.userInfo().username
  return {
    host: u.searchParams.get('host') || decodeURIComponent(u.hostname) || process.env.PGHOST || 'localhost',
    port: Number(u.port || u.searchParams.get('port') || process.env.PGPORT || 5432),
    user,
    password: decodeURIComponent(u.password) || process.env.PGPASSWORD || '',
    database: decodeURIComponent(u.pathname.slice(1)) || process.env.PGDATABASE || user,
  }
}

export class PgError extends Error {
  constructor(fields) { super(fields.M); this.code = fields.C; this.fields = fields }
}
export function errorFields(body) {
  const f = {}
  for (let at = 0; body[at];) { const k = String.fromCharCode(body[at]); [f[k], at] = readStr(body, at + 1) }
  return f
}

function scram(password) {
  const nonce = crypto.randomBytes(18).toString('base64')
  const first = `n=,r=${nonce}`
  const hmac = (k, s) => crypto.createHmac('sha256', k).update(s).digest()
  let serverSig
  return {
    first: () => msg('p', 'SCRAM-SHA-256', int32(first.length + 3), Buffer.from('n,,' + first)),
    final(challenge) {
      const { r, s, i } = Object.fromEntries(challenge.split(',').map(x => [x[0], x.slice(2)]))
      if (!r.startsWith(nonce)) throw new Error('SCRAM: the server returned a bad nonce')
      const salted = crypto.pbkdf2Sync(password.normalize('NFKC'), Buffer.from(s, 'base64'), Number(i), 32, 'sha256')
      const clientKey = hmac(salted, 'Client Key')
      const auth = `${first},${challenge},c=biws,r=${r}`
      const sig = hmac(crypto.createHash('sha256').update(clientKey).digest(), auth)
      serverSig = hmac(hmac(salted, 'Server Key'), auth).toString('base64')
      const proof = Buffer.from(clientKey.map((b, n) => b ^ sig[n])).toString('base64')
      return msg('p', Buffer.from(`c=biws,r=${r},p=${proof}`))
    },
    verify(text) { if (text !== `v=${serverSig}`) throw new Error('SCRAM: the server signature is wrong') },
  }
}

/** Opens and authenticates a connection. Resolves once the server is ready for queries. */
export function connect(target, params = {}) {
  return new Promise((resolve, reject) => {
    const { host, port, user, password } = target
    const sock = host.startsWith('/') ? net.connect(`${host}/.s.PGSQL.${port}`) : net.connect(port, host)
    sock.setNoDelay(true)
    const framer = new Framer(), greeting = []
    let auth, key
    const fail = e => { sock.destroy(); reject(e) }
    const onData = chunk => {
      framer.push(chunk)
      try {
        for (let m; (m = framer.next());) {
          if (m.type === 'E') return fail(new PgError(errorFields(m.body)))
          if (m.type === 'S') greeting.push(Buffer.from(m.raw))
          if (m.type === 'K') key = Buffer.from(m.body)
          if (m.type === 'R') {
            const kind = m.body.readInt32BE(0)
            if (kind === 3) sock.write(msg('p', password))
            else if (kind === 5) {
              const md5 = (...x) => x.reduce((h, y) => h.update(y), crypto.createHash('md5')).digest('hex')
              sock.write(msg('p', 'md5' + md5(md5(password, user), m.body.subarray(4, 8))))
            } else if (kind === 10) sock.write((auth = scram(password)).first())
            else if (kind === 11) sock.write(auth.final(m.body.toString('utf8', 4)))
            else if (kind === 12) auth.verify(m.body.toString('utf8', 4))
            else if (kind !== 0) return fail(new Error(`This server wants an unsupported login method (${kind})`))
          }
          if (m.type === 'Z') {
            sock.off('data', onData); sock.off('error', fail); sock.off('close', onClose)
            sock.on('error', () => {})
            return resolve({ sock, framer, greeting, key, pid: key.readInt32BE(0) })
          }
        }
      } catch (e) { fail(e) }
    }
    const onClose = () => fail(new Error('The server closed the connection during login'))
    sock.on('data', onData); sock.on('error', fail); sock.on('close', onClose)
    const all = { ...params, user, database: target.database }
    sock.write(msg('', int32(196608), ...Object.entries(all).flat(), Buffer.from([0])))
  })
}

/** Minimal client. `query` uses the simple protocol, or the extended one when given parameters. */
export class Client {
  static async open(target, params) {
    const c = new Client()
    Object.assign(c, await connect(target, params), { waiting: [] })
    c.sock.on('data', d => { c.framer.push(d); for (let m; (m = c.framer.next());) c.#on(m) })
    c.sock.on('close', () => { c.closed = true; for (const w of c.waiting.splice(0)) w.reject(new Error('The database connection closed')) })
    return c
  }
  #on({ type, body }) {
    const w = this.waiting[0]
    if (!w) return
    if (type === 'T') {
      w.fields = []
      for (let i = 0, at = 2; i < body.readInt16BE(0); i++, at += 18) { const [n, e] = readStr(body, at); w.fields.push(n); at = e }
    } else if (type === 'D') w.rows.push(dataRow(body))
    else if (type === 'C') w.tag = readStr(body, 0)[0]
    else if (type === 'E') w.error = new PgError(errorFields(body))
    else if (type === 'Z') {
      this.waiting.shift()
      if (w.error) w.reject(w.error)
      else w.resolve({ tag: w.tag, fields: w.fields, values: w.rows, rows: w.rows.map(r => Object.fromEntries(r.map((v, i) => [w.fields[i], v]))) })
    }
  }
  query(sql, values) {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error('The database connection closed'))
      this.waiting.push({ resolve, reject, rows: [], fields: [] })
      if (!values) return this.sock.write(msg('Q', sql))
      const bound = values.flatMap(v => (v == null ? [int32(-1)] : [int32(Buffer.byteLength(String(v))), Buffer.from(String(v))]))
      this.sock.write(Buffer.concat([
        msg('P', '', sql, int16(0)),
        msg('B', '', '', int16(0), int16(values.length), ...bound, int16(0)),
        msg('D', Buffer.from('P\0')), msg('E', '', int32(0)), msg('S'),
      ]))
    })
  }
  end() { this.sock.end(msg('X')); return new Promise(r => (this.closed ? r() : this.sock.once('close', r))) }
}

export function dataRow(body, decode = v => v.toString('utf8')) {
  const row = []
  for (let i = 0, at = 2; i < body.readInt16BE(0); i++) {
    const n = body.readInt32BE(at); at += 4
    row.push(n < 0 ? null : decode(body.subarray(at, at + n)))
    if (n > 0) at += n
  }
  return row
}
/** Bytes as text for display. Binary values carry no type here, so small integers are a guess. */
export function readable(v) {
  const text = v.toString('utf8')
  if (!/[\x00-\x08\x0e-\x1f\ufffd]/.test(text)) return text
  const int = v.length === 2 ? v.readInt16BE() : v.length === 4 ? v.readInt32BE() : v.length === 8 ? Number(v.readBigInt64BE()) : NaN
  return v.length === 1 ? (v[0] ? 't' : 'f') : Math.abs(int) < 1e12 ? String(int) : '…'
}
export const ident = s => '"' + s.replace(/"/g, '""') + '"'
