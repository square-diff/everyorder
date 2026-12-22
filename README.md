# everyorder

Find race conditions between your app and PostgreSQL.

You give it two commands, such as two requests that buy the last ticket. It runs them at the same time, over and over, once for every order their SQL statements can interleave. If a result could not have come from running them one at a time, you have a race, and it shows you the exact order that causes it.

It works with any language or framework, because it sits between your app and the database. You write no assertions and change no code.

```
$ everyorder --db postgres://localhost/shop --setup examples/shop.sql \
    'node examples/shop.mjs buy ann' 'node examples/shop.mjs buy ben'

Wrong data  16 orders, shortest: --schedule ABBBBAAA

      A  node examples/shop.mjs buy ann           B  node examples/shop.mjs buy ben
  1   SELECT stock FROM items WHERE id = $1 [1]
        → 1
  2                                               SELECT stock FROM items WHERE id = $1 [1]
                                                    → 1
  3                                               UPDATE items SET stock = $1 WHERE id = …
                                                    → 1 row
  4                                               INSERT INTO orders (item_id, buyer) VAL…
                                                    → 1 row
  5                                               COMMIT
  6   UPDATE items SET stock = $1 WHERE id = …
        → 1 row
  7   INSERT INTO orders (item_id, buyer) VAL…
        → 1 row
  8   COMMIT

  No one-at-a-time order leaves the database like this.
  Ended with:
    new in orders: id=‹new id› item_id=1 buyer=ben created_at=‹time›

16 of 18 orders go wrong (all 18 orders tried).

Would it help?
  yes  REPEATABLE READ isolation
       clean in all 18 orders, but in 16 of them the database rejects one side with 40001 and your code has to retry it
  yes  SERIALIZABLE isolation
       clean in all 18 orders, but in 16 of them the database rejects one side with 40001 and your code has to retry it
  yes  FOR UPDATE on: SELECT stock FROM items WHERE id = $1
       clean in all 8 orders
```

The answers under "Would it help?" are measured. everyorder changes your app's statements on their way to the database and tries every order again.

## Install

You need Node.js 22.13 or newer and PostgreSQL 13 or newer. There are no other dependencies.

From GitHub:

```bash
npm install -g github:square-diff/everyorder
```

## Use

**Commands that connect by themselves,** such as scripts and jobs, need nothing else. everyorder sets `DATABASE_URL` and the `PG*` variables for them.

```bash
everyorder --db postgres://localhost/shop './refund.py 7' './refund.py 7'
```

One command on its own runs against itself, so `everyorder --db … './refund.py 7'` does the same.

**A web server** is started for you, with the same variables:

```bash
everyorder --db postgres://localhost/shop --app 'npm start' --ready http://localhost:3000/ \
  'curl -s -X POST localhost:3000/buy?user=ann' 'curl -s -X POST localhost:3000/buy?user=ben'
```

**In CI,** exit code 1 means a race was found and 2 means it could not test. `--setup seed.sql` loads test data first, and `--json` gives the full result to a script or a coding agent.

`everyorder --help` lists the other options.

## What it reports

| | |
|---|---|
| **Wrong data** | The database ends up in a state no one-at-a-time order produces: lost updates, write skew, double inserts. |
| **Wrong answer** | The data is fine, but the commands were told things that cannot all be true, such as two people getting the same seat. |
| **Deadlock** | PostgreSQL had to cancel one side. |
| **Unexpected error** | One side fails with a database error it never gets alone, such as an unhandled unique violation. |
| **Stuck** | Neither side can finish, for example because both wait for a free pool connection. |

Generated ids, timestamps and random values are recognised and left out of the comparison. If a column still causes noise, use `--ignore table.column`.

## Your data

everyorder never writes to the database you point it at. It makes copies on the same server with `CREATE DATABASE … TEMPLATE`, works in those and drops them at the end, also on Ctrl-C. This needs a user with `CREATEDB`, and nobody else may be connected to the original while the first copy is made. If the process is killed outright, copies named `everyorder_…` stay behind and can be dropped.

Anything your commands do outside the database, such as sending email or charging a card, really happens, once per run. Use test settings.

## Limits

- It sees races in the database. Races in your app's memory, in Redis or in files are not explored.
- "No race found" covers the commands and data you gave it. When all orders were tried it says so; otherwise it says where it stopped.
- Two commands with about ten statements each are quick. The number of orders grows steeply after that, and the ones with the fewest switches are tried first.
- Statements from background jobs in your server are let through and counted, not reordered.
- All connections use the user in `--db`, so row-level security for other users is not tested.
- No TLS, so use a local or CI database. A small one, too: all tables are read after every run.

## How it works

Your app connects to a small PostgreSQL proxy that holds each statement. Only one side moves at a time: the proxy releases a statement, waits until that side sends its next one, finishes or is waiting for a lock, then picks who goes next. Each run gets a fresh copy of the database. Connections in your app's pool stay open while the database behind them is swapped, including their settings and prepared statements.

Orders that differ only in which of two reads came first give the same result, so they are run once. `BEGIN`, `SET` and catalog queries are not counted as steps. A statement everyorder is unsure about counts as a write, which costs time but never hides a race.

## Develop

```bash
TEST_DATABASE_URL=postgres://localhost/postgres npm test
```

MIT licence.
