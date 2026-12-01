import { describe, expect, test } from "bun:test"
import { createDb, type Db } from "../src/db"
import { safeMessage } from "../src/errors"
import { pgCode, rejection, TEST_URL, testConfig } from "./helpers"

// Opciones de conexión que no son TLS, contra el Postgres de test sin TLS.

async function pidsDistintos(db: Db, llamadas: number): Promise<number> {
  const pids = await Promise.all(
    Array.from({ length: llamadas }, () =>
      db.readOnly(async (tx) => {
        const [fila] = await tx`select pg_backend_pid() as pid, pg_sleep(0.2)`
        return Number(fila?.pid)
      }),
    ),
  )
  return new Set(pids).size
}

describe("application_name", () => {
  test("la sesión se ve como mcp-postgres-readonly en pg_stat_activity", async () => {
    const db = createDb(testConfig())
    try {
      const nombre = await db.readOnly(async (tx) => {
        const [fila] = await tx`
          select application_name from pg_stat_activity
          where pid = pg_backend_pid()
        `
        return fila?.application_name
      })
      expect(nombre).toBe("mcp-postgres-readonly")
    } finally {
      await db.close()
    }
  })

  test("un application_name en DATABASE_URL lo reemplaza", async () => {
    const db = createDb(
      testConfig({ databaseUrl: `${TEST_URL}?application_name=desde-la-url` }),
    )
    try {
      const nombre = await db.readOnly(async (tx) => {
        const [fila] = await tx`select current_setting('application_name') as n`
        return fila?.n
      })
      expect(nombre).toBe("desde-la-url")
    } finally {
      await db.close()
    }
  })
})

describe("MCP_PG_POOL_MAX", () => {
  test("seis llamadas simultáneas con poolMax 2 usan dos conexiones", async () => {
    const db = createDb(testConfig({ poolMax: 2 }))
    try {
      expect(await pidsDistintos(db, 6)).toBe(2)
    } finally {
      await db.close()
    }
  })

  test("con poolMax 1 todas pasan por la misma conexión", async () => {
    const db = createDb(testConfig({ poolMax: 1 }))
    try {
      expect(await pidsDistintos(db, 3)).toBe(1)
    } finally {
      await db.close()
    }
  })
})

describe("MCP_PG_CONNECT_TIMEOUT_S", () => {
  test("un servidor que no contesta corta a los connectTimeoutS segundos, sin filtrar la URL", async () => {
    // Un puerto que acepta la conexión TCP y no contesta nunca: lo que se ve
    // cuando un firewall o un proxy se traga el tráfico.
    const mudo = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: { data() {} },
    })
    const url = new URL(TEST_URL)
    url.port = String(mudo.port)
    url.password = "s3cr3t-p4ss"
    const config = testConfig({
      databaseUrl: url.toString(),
      connectTimeoutS: 1,
    })
    const db = createDb(config)
    try {
      const inicio = performance.now()
      const error = await rejection(db.readOnly(async (tx) => tx`select 1`))
      const segundos = (performance.now() - inicio) / 1000
      expect(pgCode(error)).toBe("CONNECT_TIMEOUT")
      expect(segundos).toBeGreaterThan(0.9)
      expect(segundos).toBeLessThan(4)
      const mensaje = safeMessage(error, config)
      expect(mensaje).toContain("Database unavailable (CONNECT_TIMEOUT)")
      expect(mensaje).not.toContain("s3cr3t-p4ss")
      expect(mensaje).not.toContain("postgresql://")
    } finally {
      await db.close()
      mudo.stop(true)
    }
  })
})
