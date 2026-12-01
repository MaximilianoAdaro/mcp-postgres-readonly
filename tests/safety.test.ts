import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createDb, type Db, runCapped, runExtended, type Tx } from "../src/db"
import { safeMessage } from "../src/errors"
import { createTools } from "../src/tools"
import {
  countCustomers,
  pgCode,
  rejection,
  seed,
  TEST_URL,
  testConfig,
  WEIRD_TABLE,
} from "./helpers"

const config = testConfig()
let db: Db
let tools: ReturnType<typeof createTools>

beforeAll(async () => {
  await seed()
  db = createDb(config)
  tools = createTools(db, config)
})

afterAll(async () => {
  await db.close()
})

describe("the read-only transaction is the real guard", () => {
  test("a DELETE inside a CTE passes the text filter and fails in the database", async () => {
    const error = await rejection(
      tools.query({
        sql: "WITH gone AS (DELETE FROM shop.customers RETURNING *) SELECT * FROM gone",
      }),
    )
    // 25006 = read_only_sql_transaction
    expect(pgCode(error)).toBe("25006")
    expect(await countCustomers()).toBe(5)
  })

  test("SELECT ... FOR UPDATE fails in the database", async () => {
    const error = await rejection(
      tools.query({ sql: "SELECT * FROM shop.customers FOR UPDATE" }),
    )
    expect(pgCode(error)).toBe("25006")
  })

  test("SELECT ... INTO (creates a table) fails in the database", async () => {
    const error = await rejection(
      tools.query({ sql: "SELECT * INTO shop.copy FROM shop.customers" }),
    )
    expect(pgCode(error)).toBe("25006")
  })

  test("a function that writes (nextval) fails in the database", async () => {
    const error = await rejection(
      tools.query({ sql: "SELECT nextval('shop.customers_id_seq')" }),
    )
    expect(pgCode(error)).toBe("25006")
  })

  test("read-only cannot be turned off from the SELECT itself", async () => {
    const error = await rejection(
      tools.query({
        sql: "SELECT set_config('transaction_read_only', 'off', true)",
      }),
    )
    // 25001 = active_sql_transaction: the mode does not change mid-query.
    expect(pgCode(error)).toBe("25001")
  })

  test("without the text filter, several statements still never get to run", async () => {
    // Skips assertSingleSelect on purpose: Postgres's extended protocol does
    // not accept more than one statement per message, so `COMMIT; DELETE`
    // cannot escape the read-only transaction.
    for (const sql of [
      "SELECT 1; DELETE FROM shop.customers",
      "COMMIT; DELETE FROM shop.customers",
    ]) {
      // The two paths agent SQL travels through: the EXPLAIN one and the one
      // of the cursor that reads rows.
      const paths: ((tx: Tx) => Promise<unknown>)[] = [
        (tx: Tx) => runExtended(tx, sql),
        (tx: Tx) => runCapped(tx, sql, 10, 10_000),
      ]
      for (const run of paths) {
        const error = await rejection(db.readOnly(run))
        // 42601 = syntax_error: "cannot insert multiple commands into a
        // prepared statement".
        expect(pgCode(error)).toBe("42601")
      }
    }
    expect(await countCustomers()).toBe(5)
  })

  test("the transaction is rolled back: the connection returns to the pool without traces", async () => {
    // A session SET (is_local = false) survives a COMMIT and not a ROLLBACK.
    // The calls go in series, so the pool opens a single connection and the
    // second read lands on the same one.
    await db.readOnly((tx) =>
      runExtended(
        tx,
        "SELECT set_config('application_name', 'touched', false)",
      ),
    )
    const [row] = await db.readOnly((tx) =>
      runExtended(tx, "SELECT current_setting('application_name') AS name"),
    )
    expect(row?.name).not.toBe("touched")
  })
})

describe("the text filter cuts off before reaching the database", () => {
  test("query rejects a DELETE and several statements", async () => {
    expect(
      (await rejection(tools.query({ sql: "DELETE FROM shop.customers" })))
        .message,
    ).toMatch(/only SELECT/i)
    expect(
      (
        await rejection(
          tools.query({ sql: "SELECT 1; DELETE FROM shop.customers" }),
        )
      ).message,
    ).toMatch(/single statement/i)
    expect(await countCustomers()).toBe(5)
  })

  test("explain rejects what is not a SELECT and never executes", async () => {
    expect(
      (await rejection(tools.explain({ sql: "DELETE FROM shop.customers" })))
        .message,
    ).toMatch(/only SELECT/i)
    // If EXPLAIN executed, pg_sleep(30) would hit the 5 s timeout.
    const { plan } = await tools.explain({ sql: "SELECT pg_sleep(30)" })
    expect(plan).toContain("Result")
  })
})

describe("statement timeout", () => {
  test("a slow query is cancelled", async () => {
    const slow = testConfig({ statementTimeoutMs: 200 })
    const slowDb = createDb(slow)
    try {
      const error = await rejection(
        createTools(slowDb, slow).query({ sql: "SELECT pg_sleep(10)" }),
      )
      // 57014 = query_canceled
      expect(pgCode(error)).toBe("57014")
    } finally {
      await slowDb.close()
    }
  })
})

describe("row and byte caps", () => {
  test("query cuts off at 100 rows by default and says so", async () => {
    const out = await tools.query({
      sql: "SELECT n FROM generate_series(1, 5000) AS n",
    })
    expect(out.row_count).toBe(100)
    expect(out.rows).toHaveLength(100)
    expect(out.truncated).toBe(true)
    expect(out.truncated_by).toBe("rows")
  })

  test("query does not flag truncation when everything fits", async () => {
    const out = await tools.query({
      sql: "SELECT n FROM generate_series(1, 100) AS n",
    })
    expect(out.row_count).toBe(100)
    expect(out.truncated).toBe(false)
    expect(out.truncated_by).toBeNull()
  })

  test("query honors the requested limit", async () => {
    const out = await tools.query({
      sql: "SELECT n FROM generate_series(1, 5000) AS n",
      limit: 1000,
    })
    expect(out.row_count).toBe(1000)
    expect(out.truncated_by).toBe("rows")
  })

  test("the byte cap cuts off before the row cap", async () => {
    const small = testConfig({ maxBytes: 2000 })
    const smallDb = createDb(small)
    try {
      const out = await createTools(smallDb, small).query({
        sql: "SELECT repeat('x', 500) AS filler FROM generate_series(1, 50)",
      })
      expect(out.truncated).toBe(true)
      expect(out.truncated_by).toBe("bytes")
      expect(out.row_count).toBe(3)
      expect(Buffer.byteLength(JSON.stringify(out.rows))).toBeLessThanOrEqual(
        2000 + 10,
      )
    } finally {
      await smallDb.close()
    }
  })
})

describe("schema allowlist", () => {
  test("list_tables only shows the allowed schemas", async () => {
    const { tables } = await tools.listTables({})
    expect(tables.map((t) => t.schema)).not.toContain("shop_internal")
    expect(tables.map((t) => t.name)).toContain("customers")
  })

  test("list_tables, describe_table and sample_rows reject another schema", async () => {
    for (const call of [
      () => tools.listTables({ schema: "shop_internal" }),
      () => tools.describeTable({ schema: "shop_internal", table: "api_keys" }),
      () => tools.sampleRows({ schema: "shop_internal", table: "api_keys" }),
      () => tools.sampleRows({ schema: "pg_catalog", table: "pg_authid" }),
    ]) {
      expect((await rejection(call())).message).toMatch(/not in the allowlist/)
    }
  })

  test("query and explain reject tables of another schema", async () => {
    for (const call of [
      () => tools.query({ sql: "SELECT * FROM shop_internal.api_keys" }),
      () => tools.explain({ sql: "SELECT * FROM shop_internal.api_keys" }),
      () => tools.query({ sql: "SELECT rolname FROM pg_catalog.pg_roles" }),
      () =>
        tools.query({
          sql: "SELECT c.email, (SELECT secret FROM shop_internal.api_keys LIMIT 1) FROM shop.customers c",
        }),
      // An allowed view is not a door into a schema that is not.
      () => tools.query({ sql: "SELECT * FROM shop.leaky_view" }),
    ]) {
      expect((await rejection(call())).message).toMatch(/not in the allowlist/)
    }
  })

  test("unqualified names resolve inside the allowlist", async () => {
    const out = await tools.query({
      sql: "SELECT count(*)::int AS n FROM customers",
    })
    expect(out.rows).toEqual([{ n: 5 }])
  })
})

describe("identifiers", () => {
  test("sample_rows quotes a name with quotes and a semicolon correctly", async () => {
    const out = await tools.sampleRows({ schema: "shop", table: WEIRD_TABLE })
    expect(out.rows).toEqual([{ id: 1, note: "still here" }])
    expect(await countCustomers()).toBe(5)
  })

  test("a name that is not in the catalog is rejected without touching anything", async () => {
    for (const table of [
      "customers; DROP TABLE shop.customers",
      'customers" WHERE false; --',
      "does_not_exist",
    ]) {
      const error = await rejection(tools.sampleRows({ schema: "shop", table }))
      expect(error.message).toMatch(/not found/)
    }
    expect(await countCustomers()).toBe(5)
  })
})

describe("the connection string does not leak", () => {
  const secret = "s3cr3t-p4ss"

  test("wrong password: the message carries neither the URL nor the password", async () => {
    const url = new URL(TEST_URL)
    url.password = secret
    const bad = testConfig({ databaseUrl: url.toString() })
    const badDb = createDb(bad)
    try {
      const error = await rejection(createTools(badDb, bad).listTables({}))
      const message = safeMessage(error, bad)
      expect(message).not.toContain(secret)
      expect(message).not.toContain("postgres://")
      expect(message).not.toContain("postgresql://")
      expect(message).toMatch(/28P01|password authentication/)
    } finally {
      await badDb.close()
    }
  })

  test("unreachable host: the message carries neither the URL nor the password", async () => {
    const bad = testConfig({
      databaseUrl: `postgresql://someone:${secret}@127.0.0.1:1/nothing`,
    })
    const badDb = createDb(bad)
    try {
      const error = await rejection(createTools(badDb, bad).listTables({}))
      const message = safeMessage(error, bad)
      expect(message).not.toContain(secret)
      expect(message).not.toContain("postgresql://")
      expect(message).toMatch(/Database unavailable/)
    } finally {
      await badDb.close()
    }
  })

  test("any error that quotes the URL comes out redacted", () => {
    const withSecret = testConfig({
      databaseUrl: `postgresql://someone:${secret}@db.internal:5432/app`,
    })
    const message = safeMessage(
      Object.assign(new Error(`failed ${withSecret.databaseUrl} (${secret})`), {
        name: "PostgresError",
        code: "XX000",
      }),
      withSecret,
    )
    expect(message).not.toContain(secret)
    expect(message).not.toContain("db.internal")
  })
})
