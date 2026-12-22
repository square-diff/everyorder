// Commands with known bugs, run by e2e.test.mjs.
import http from 'node:http'
import { Client, parseUrl } from '../src/pg.mjs'

const [what, ...args] = process.argv.slice(2)
const open = () => Client.open(parseUrl(process.env.DATABASE_URL))

if (what === 'get') {
  const r = await fetch(args[0])
  console.log(r.status, await r.text())
} else if (what === 'serve') {
  const free = [await open(), await open()], queue = []
  const take = () => (free.length ? free.shift() : new Promise(r => queue.push(r)))
  const give = c => (queue.length ? queue.shift()(c) : free.push(c))
  const routes = {
    async '/buy'(c) {
      await c.query('BEGIN')
      const { stock } = (await c.query('SELECT stock FROM items WHERE id = 1')).rows[0]
      if (stock > 0) await c.query('UPDATE items SET stock = stock - 1 WHERE id = 1')
      await c.query('COMMIT')
      return stock > 0 ? 'sold' : 'sold out'
    },
    async '/nested'(c) {
      await c.query('SELECT stock FROM items')
      const second = await take()
      await second.query("INSERT INTO users (email) VALUES (random()::text)")
      give(second)
      return 'ok'
    },
  }
  http.createServer(async (req, res) => {
    if (!routes[req.url]) return res.end('up')
    const c = await take()
    try { res.end(await routes[req.url](c)) } finally { give(c) }
  }).listen(Number(args[0]), '127.0.0.1')
} else {
  const db = await open()
  if (what === 'seat') {
    const { holder } = (await db.query('SELECT holder FROM seat WHERE id = 1')).rows[0]
    if (holder) console.log('taken')
    else { await db.query('UPDATE seat SET holder = $1 WHERE id = 1', [args[0]]); console.log('it is yours') }
  } else if (what === 'impatient') {
    // Hangs up if the database does not answer at once.
    setTimeout(() => process.exit(3), 60)
    await db.query('INSERT INTO users (email) VALUES (random()::text)')
    process.exit(0)
  } else if (what === 'lock') {
    await db.query('BEGIN')
    try {
      for (const name of args) await db.query('UPDATE doctors SET on_call = NOT on_call WHERE name = $1', [name])
      await db.query('COMMIT')
    } catch { await db.query('ROLLBACK'); process.exitCode = 1 }
  }
  await db.end()
}
