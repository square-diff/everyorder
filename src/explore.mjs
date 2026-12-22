// Tries every order that matters and compares each result with running the commands one at a time.
import { setsIsolation, withRowLock, oneLine } from './sql.mjs'

const RETRY = new Set(['40001'])
/** Worst first. */
export const KINDS = ['data', 'answers', 'hang', 'deadlock', 'error']

export const permutations = xs => (xs.length < 2 ? [xs] : xs.flatMap((x, i) => permutations(xs.toSpliced(i, 1)).map(p => [x, ...p])))
const TIME = /\d{4}-\d\d-\d\d[T ]\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d(:?\d\d)?)?/g
export const tokens = text => text.replace(TIME, '‹time›').match(/[\w-]+(?:\.\w+)*|[^\w-]/g) ?? []

export class Explorer {
  serial = new Map() // "0,1" -> result of running in that order
  noisy = new Map() // actor -> token positions that vary between identical runs, or "all"
  constructor(lab, state, { maxRuns, onRun = () => {} }) { Object.assign(this, { lab, state, maxRuns, onRun }) }

  async #serial(order) {
    const id = order.join()
    if (!this.serial.has(id)) {
      const r = await this.lab.run({ serial: order })
      this.onRun(r)
      if (r.hung) throw new Error(`"${this.lab.commands[order.at(-1)]}" did not finish on its own within ${this.lab.timeout / 1000} s. Raise --timeout if it is just slow.`)
      this.serial.set(id, r)
    }
    return this.serial.get(id)
  }

  /** Runs every one-at-a-time order twice: the results are what "correct" means, the differences are noise. */
  async baseline() {
    const everyone = this.lab.commands.map((_, i) => i)
    const pairs = []
    for (const order of permutations(everyone)) {
      const again = await this.lab.run({ serial: order })
      this.onRun(again)
      pairs.push([await this.#serial(order), again])
    }
    for (const [a, b] of pairs) this.state.learn(a.changes, b.changes)
    for (const [a, b] of pairs) for (const i of everyone) {
      const x = tokens(a.actors[i].out), y = tokens(b.actors[i].out)
      if (x.length !== y.length) this.noisy.set(i, 'all')
      else if (this.noisy.get(i) !== 'all') {
        const ids = [this.state.ids(a.changes), this.state.ids(b.changes)]
        x.forEach((t, k) => { if (t !== y[k] && !(ids[0].has(t) && ids[1].has(y[k]))) this.noisy.set(i, (this.noisy.get(i) ?? new Set()).add(k)) })
      }
    }
    const silent = everyone.filter(i => !pairs.some(([a]) => a.steps.some(s => s.actor === i)))
    if (silent.length) {
      const a = pairs[0][0].actors[silent[0]]
      throw new Error(`"${a.command}" sent nothing through everyorder (exit code ${a.code}). It has to connect using DATABASE_URL or the PG* variables, which point at port ${this.lab.port}.${a.err ? `\n\nIts error output:\n${a.err.trim().slice(0, 800)}` : ''}`)
    }
    this.lab.strict = pairs.some(([a]) => a.steps.some(s => setsIsolation([s.sql]))) || /repeatable|serializable/.test(this.lab.base.default_transaction_isolation ?? '')
  }

  #sameAnswer(i, run, other) {
    const a = run.actors[i], b = other.actors[i]
    if (a.code !== b.code) return false
    const noisy = this.noisy.get(i)
    if (noisy === 'all') return true
    const x = tokens(a.out), y = tokens(b.out)
    if (x.length !== y.length) return false
    const mine = this.state.ids(run.changes), theirs = this.state.ids(other.changes)
    return x.every((t, k) => t === y[k] || noisy?.has(k) || (mine.has(t) && theirs.has(y[k])))
  }

  /** null when some one-at-a-time order explains the result, otherwise what is wrong with it. */
  async judge(run) {
    if (run.hung) return { kind: 'hang' }
    const everyone = run.actors.map((_, i) => i)
    const text = this.state.canonical(run.changes).text
    const fits = (order, who) => {
      const s = this.serial.get(order.join())
      return this.state.canonical(s.changes).text === text && who.every(i => this.#sameAnswer(i, run, s))
    }
    const orders = permutations(everyone)
    if (orders.some(o => fits(o, everyone))) return null

    // A side that hit a database error it never hits alone may have done nothing. The others must still add up.
    const alone = new Set(orders.flatMap(o => this.serial.get(o.join()).steps.filter(s => s.error).map(s => s.actor + s.error.code)))
    const raced = run.steps.filter(s => s.error && s.error.code !== '25P02' && !alone.has(s.actor + s.error.code))
    if (raced.length) {
      const failed = new Set(raced.map(s => s.actor)), fine = everyone.filter(i => !failed.has(i))
      const codes = new Set(raced.map(s => s.error.code))
      const kind = [...codes].every(c => RETRY.has(c)) ? 'retry' : codes.has('40P01') ? 'deadlock' : 'error'
      const verdict = { kind, error: raced[0].error, actor: raced[0].actor }
      if (orders.some(o => fits(o, fine))) return verdict
      for (const subset of subsets([...failed])) for (const o of permutations([...fine, ...subset])) {
        if (o.length) await this.#serial(o)
        if (o.length ? fits(o, fine) : text === '') return verdict
      }
    }
    if (orders.some(o => fits(o, []))) return { kind: 'answers' }
    return { kind: 'data' }
  }

  /** Orders with the fewest switches come first, so the first failure found is the easiest to follow. */
  async explore(variant = {}, { stopEarly = false } = {}) {
    const found = new Map(), queue = [{ prefix: [], cost: 0 }]
    const sum = { runs: 0, orders: 0, bad: 0, retries: 0, diverged: 0, background: 0, complete: true, found }
    while (queue.length) {
      if (sum.runs >= this.maxRuns) { sum.complete = false; sum.stopped = `after ${this.maxRuns} runs`; break }
      queue.sort((a, b) => a.cost - b.cost)
      const item = queue.shift()
      const run = await this.lab.run(item, variant)
      sum.runs++
      sum.background += run.background
      if (run.diverged) sum.diverged++
      let cost = item.cost
      run.nodes.forEach((node, k) => {
        if (k < item.prefix.length) return
        const tried = new Map(node.asleep)
        const options = [...node.options].sort((a, b) => (b.i === node.pick) - (a.i === node.pick))
        for (const o of options) {
          if (o.i !== node.pick) {
            queue.push({
              prefix: [...run.choices.slice(0, k), o.i],
              asleep: [...tried].filter(([, kind]) => kind === 'read' && o.kind === 'read'),
              cost: cost + (node.options.some(x => x.i === node.last) && o.i !== node.last ? 1 : 0),
            })
          }
          tried.set(o.i, o.kind)
        }
      })
      this.onRun(run, sum)
      if (run.redundant) continue
      sum.orders++
      const verdict = await this.judge(run)
      if (!verdict) continue
      if (verdict.kind === 'retry') { sum.retries++; continue }
      sum.bad++
      const known = found.get(verdict.kind)
      if (known) known.count++
      else found.set(verdict.kind, { ...verdict, run, count: 1 })
      if (stopEarly) break
      // Each stuck run costs a full timeout, and more of them teach nothing new.
      if (found.get('hang')?.count === 3) { sum.complete = !queue.length; sum.stopped = 'after 3 stuck runs'; break }
    }
    return sum
  }

  async single(choices) {
    const run = await this.lab.run({ prefix: choices })
    return { run, verdict: await this.judge(run) }
  }

  /** Applies each candidate fix to the live traffic and explores again. */
  async *tryFixes(result) {
    const candidates = [
      ...['repeatable read', 'serializable'].map(level => ({
        name: `${level.toUpperCase()} isolation`, variant: { params: { default_transaction_isolation: level }, strict: true },
      })),
    ]
    const reads = new Set()
    for (const { run } of result.found.values()) for (const s of run.steps) {
      if (s.open && s.kind === 'read' && !reads.has(s.sql) && withRowLock(s.sql)) {
        reads.add(s.sql)
        candidates.push({ name: `FOR UPDATE on: ${oneLine(s.sql)}`, variant: { rewrite: sql => (oneLine(sql) === oneLine(s.sql) ? withRowLock(sql) : sql) } })
      }
    }
    for (const c of candidates) {
      // A fix that breaks the commands even when they run alone is no fix.
      const alone = await this.lab.run({ serial: this.lab.commands.map((_, i) => i) }, c.variant)
      this.onRun(alone)
      const verdict = await this.judge(alone)
      if (verdict) { yield { name: c.name, works: false, reason: 'breaks the commands even one at a time' }; continue }
      const r = await this.explore(c.variant, { stopEarly: true })
      const left = KINDS.find(k => r.found.has(k))
      yield { name: c.name, works: !left && r.complete, reason: left ?? (r.complete ? null : 'ran out of runs'), orders: r.orders, retries: r.retries }
    }
  }
}

function subsets(xs) { return xs.reduce((all, x) => [...all, ...all.map(s => [...s, x])], [[]]) }
