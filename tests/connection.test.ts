import { describe, expect, test } from "bun:test"
import { createDb, type Db } from "../src/db"
import { safeMessage } from "../src/errors"
import { pgCode, rejection, TEST_URL, testConfig } from "./helpers"

// Connection options other than TLS, against the test Postgres without TLS.

async function distinctPids(db: Db, calls: number): Promise<number> {
  const pids = await Promise.all(
    Array.from({ length: calls }, () =>
      db.readOnly(async (tx) => {
        const [row] = await tx`select pg_backend_pid() as pid, pg_sleep(0.2)`
        return Number(row?.pid)
      }),
    ),
  )
  return new Set(pids).size
}

describe("application_name", () => {
  test("the session shows up as mcp-postgres-readonly in pg_stat_activity", async () => {
    const db = createDb(testConfig())
    try {
      const name = await db.readOnly(async (tx) => {
        const [row] = await tx`
          select application_name from pg_stat_activity
          where pid = pg_backend_pid()
        `
        return row?.application_name
      })
      expect(name).toBe("mcp-postgres-readonly")
    } finally {
      await db.close()
    }
  })

  test("an application_name in DATABASE_URL replaces it", async () => {
    const db = createDb(
      testConfig({ databaseUrl: `${TEST_URL}?application_name=from-the-url` }),
    )
    try {
      const name = await db.readOnly(async (tx) => {
        const [row] = await tx`select current_setting('application_name') as n`
        return row?.n
      })
      expect(name).toBe("from-the-url")
    } finally {
      await db.close()
    }
  })
})

describe("MCP_PG_POOL_MAX", () => {
  test("six simultaneous calls with poolMax 2 use two connections", async () => {
    const db = createDb(testConfig({ poolMax: 2 }))
    try {
      expect(await distinctPids(db, 6)).toBe(2)
    } finally {
      await db.close()
    }
  })

  test("with poolMax 1 they all go through the same connection", async () => {
    const db = createDb(testConfig({ poolMax: 1 }))
    try {
      expect(await distinctPids(db, 3)).toBe(1)
    } finally {
      await db.close()
    }
  })
})

describe("MCP_PG_CONNECT_TIMEOUT_S", () => {
  test("a server that does not answer is cut off after connectTimeoutS seconds, without leaking the URL", async () => {
    // A port that accepts the TCP connection and never answers: what you see
    // when a firewall or a proxy swallows the traffic.
    const silent = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: { data() {} },
    })
    const url = new URL(TEST_URL)
    url.port = String(silent.port)
    url.password = "s3cr3t-p4ss"
    const config = testConfig({
      databaseUrl: url.toString(),
      connectTimeoutS: 1,
    })
    const db = createDb(config)
    try {
      const start = performance.now()
      const error = await rejection(db.readOnly(async (tx) => tx`select 1`))
      const seconds = (performance.now() - start) / 1000
      expect(pgCode(error)).toBe("CONNECT_TIMEOUT")
      expect(seconds).toBeGreaterThan(0.9)
      expect(seconds).toBeLessThan(4)
      const message = safeMessage(error, config)
      expect(message).toContain("Database unavailable (CONNECT_TIMEOUT)")
      expect(message).not.toContain("s3cr3t-p4ss")
      expect(message).not.toContain("postgresql://")
    } finally {
      await db.close()
      silent.stop(true)
    }
  })
})
