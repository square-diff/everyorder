// A small shop with the usual mistakes in it. Each action is one command: node examples/shop.mjs buy ann
import { Client, parseUrl } from '../src/pg.mjs'

const actions = {
  // Reads the stock, then writes back what it computed: two buyers can both get the last ticket.
  async buy(db, buyer) {
    await db.query('BEGIN')
    const [item] = (await db.query('SELECT stock FROM items WHERE id = $1', [1])).rows
    if (Number(item.stock) < 1) { await db.query('ROLLBACK'); return 'sold out' }
    await db.query('UPDATE items SET stock = $1 WHERE id = $2', [item.stock - 1, 1])
    await db.query('INSERT INTO orders (item_id, buyer) VALUES ($1, $2)', [1, buyer])
    await db.query('COMMIT')
    return `sold to ${buyer}`
  },
  // The same job in one statement. This one is safe.
  async 'buy-safely'(db, buyer) {
    const { rows } = await db.query(`WITH sold AS (UPDATE items SET stock = stock - 1 WHERE id = 1 AND stock > 0 RETURNING id)
      INSERT INTO orders (item_id, buyer) SELECT id, $1 FROM sold RETURNING id`, [buyer])
    return rows.length ? `sold to ${buyer}, order ${rows[0].id}` : 'sold out'
  },
  // Each doctor may leave only if another stays, and each checks a row the other is about to change.
  async 'go-home'(db, name) {
    await db.query('BEGIN')
    const others = (await db.query('SELECT name FROM doctors WHERE on_call AND name <> $1', [name])).rows
    if (others.length) await db.query('UPDATE doctors SET on_call = false WHERE name = $1', [name])
    await db.query('COMMIT')
    return others.length ? 'bye' : 'you have to stay'
  },
  // The unique index protects the data, but the loser of the race gets a crash instead of "already taken".
  async signup(db, email) {
    if ((await db.query('SELECT 1 FROM users WHERE email = $1', [email])).rows.length) return 'already taken'
    return `welcome, user ${(await db.query('INSERT INTO users (email) VALUES ($1) RETURNING id', [email])).rows[0].id}`
  },
}

const [action, who] = process.argv.slice(2)
const db = await Client.open(parseUrl(process.env.DATABASE_URL))
console.log(await actions[action](db, who))
await db.end()
