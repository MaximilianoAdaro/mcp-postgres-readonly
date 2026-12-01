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

describe("la transacción read-only es el guard de verdad", () => {
  test("un DELETE dentro de un CTE pasa el filtro de texto y falla en la base", async () => {
    const error = await rejection(
      tools.query({
        sql: "WITH gone AS (DELETE FROM shop.customers RETURNING *) SELECT * FROM gone",
      }),
    )
    // 25006 = read_only_sql_transaction
    expect(pgCode(error)).toBe("25006")
    expect(await countCustomers()).toBe(5)
  })

  test("SELECT ... FOR UPDATE falla en la base", async () => {
    const error = await rejection(
      tools.query({ sql: "SELECT * FROM shop.customers FOR UPDATE" }),
    )
    expect(pgCode(error)).toBe("25006")
  })

  test("SELECT ... INTO (crea una tabla) falla en la base", async () => {
    const error = await rejection(
      tools.query({ sql: "SELECT * INTO shop.copia FROM shop.customers" }),
    )
    expect(pgCode(error)).toBe("25006")
  })

  test("una función que escribe (nextval) falla en la base", async () => {
    const error = await rejection(
      tools.query({ sql: "SELECT nextval('shop.customers_id_seq')" }),
    )
    expect(pgCode(error)).toBe("25006")
  })

  test("no se puede apagar el read-only desde el propio SELECT", async () => {
    const error = await rejection(
      tools.query({
        sql: "SELECT set_config('transaction_read_only', 'off', true)",
      }),
    )
    // 25001 = active_sql_transaction: el modo no cambia con la query en curso.
    expect(pgCode(error)).toBe("25001")
  })

  test("sin el filtro de texto, varias sentencias igual no llegan a correr", async () => {
    // Saltea assertSingleSelect a propósito: el protocolo extendido de
    // Postgres no acepta más de una sentencia por mensaje, así que
    // `COMMIT; DELETE` no puede salirse de la transacción read-only.
    for (const sql of [
      "SELECT 1; DELETE FROM shop.customers",
      "COMMIT; DELETE FROM shop.customers",
    ]) {
      // Los dos caminos por los que viaja SQL del agente: el de EXPLAIN y el
      // del cursor que lee filas.
      const caminos: ((tx: Tx) => Promise<unknown>)[] = [
        (tx: Tx) => runExtended(tx, sql),
        (tx: Tx) => runCapped(tx, sql, 10, 10_000),
      ]
      for (const correr of caminos) {
        const error = await rejection(db.readOnly(correr))
        // 42601 = syntax_error: "cannot insert multiple commands into a
        // prepared statement".
        expect(pgCode(error)).toBe("42601")
      }
    }
    expect(await countCustomers()).toBe(5)
  })

  test("la transacción se revierte: la conexión vuelve al pool sin rastros", async () => {
    // Un SET de sesión (is_local = false) sobrevive a un COMMIT y no a un
    // ROLLBACK. Las llamadas van en serie, así que el pool abre una sola
    // conexión y la segunda lectura cae en la misma.
    await db.readOnly((tx) =>
      runExtended(tx, "SELECT set_config('application_name', 'tocada', false)"),
    )
    const [row] = await db.readOnly((tx) =>
      runExtended(tx, "SELECT current_setting('application_name') AS nombre"),
    )
    expect(row?.nombre).not.toBe("tocada")
  })
})

describe("el filtro de texto corta antes de llegar a la base", () => {
  test("query rechaza un DELETE y varias sentencias", async () => {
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

  test("explain rechaza lo que no es un SELECT y nunca ejecuta", async () => {
    expect(
      (await rejection(tools.explain({ sql: "DELETE FROM shop.customers" })))
        .message,
    ).toMatch(/only SELECT/i)
    // Si EXPLAIN ejecutara, pg_sleep(30) chocaría con el timeout de 5 s.
    const { plan } = await tools.explain({ sql: "SELECT pg_sleep(30)" })
    expect(plan).toContain("Result")
  })
})

describe("statement timeout", () => {
  test("una query lenta se cancela", async () => {
    const lento = testConfig({ statementTimeoutMs: 200 })
    const dbLento = createDb(lento)
    try {
      const error = await rejection(
        createTools(dbLento, lento).query({ sql: "SELECT pg_sleep(10)" }),
      )
      // 57014 = query_canceled
      expect(pgCode(error)).toBe("57014")
    } finally {
      await dbLento.close()
    }
  })
})

describe("topes de filas y de bytes", () => {
  test("query corta en 100 filas por defecto y avisa", async () => {
    const out = await tools.query({
      sql: "SELECT n FROM generate_series(1, 5000) AS n",
    })
    expect(out.row_count).toBe(100)
    expect(out.rows).toHaveLength(100)
    expect(out.truncated).toBe(true)
    expect(out.truncated_by).toBe("rows")
  })

  test("query no marca truncado cuando entra todo", async () => {
    const out = await tools.query({
      sql: "SELECT n FROM generate_series(1, 100) AS n",
    })
    expect(out.row_count).toBe(100)
    expect(out.truncated).toBe(false)
    expect(out.truncated_by).toBeNull()
  })

  test("query respeta el límite pedido", async () => {
    const out = await tools.query({
      sql: "SELECT n FROM generate_series(1, 5000) AS n",
      limit: 1000,
    })
    expect(out.row_count).toBe(1000)
    expect(out.truncated_by).toBe("rows")
  })

  test("el tope de bytes corta antes que el de filas", async () => {
    const chico = testConfig({ maxBytes: 2000 })
    const dbChico = createDb(chico)
    try {
      const out = await createTools(dbChico, chico).query({
        sql: "SELECT repeat('x', 500) AS relleno FROM generate_series(1, 50)",
      })
      expect(out.truncated).toBe(true)
      expect(out.truncated_by).toBe("bytes")
      expect(out.row_count).toBe(3)
      expect(Buffer.byteLength(JSON.stringify(out.rows))).toBeLessThanOrEqual(
        2000 + 10,
      )
    } finally {
      await dbChico.close()
    }
  })
})

describe("allowlist de esquemas", () => {
  test("list_tables sólo muestra los esquemas permitidos", async () => {
    const { tables } = await tools.listTables({})
    expect(tables.map((t) => t.schema)).not.toContain("shop_internal")
    expect(tables.map((t) => t.name)).toContain("customers")
  })

  test("list_tables, describe_table y sample_rows rechazan otro esquema", async () => {
    for (const llamada of [
      () => tools.listTables({ schema: "shop_internal" }),
      () => tools.describeTable({ schema: "shop_internal", table: "api_keys" }),
      () => tools.sampleRows({ schema: "shop_internal", table: "api_keys" }),
      () => tools.sampleRows({ schema: "pg_catalog", table: "pg_authid" }),
    ]) {
      expect((await rejection(llamada())).message).toMatch(
        /not in the allowlist/,
      )
    }
  })

  test("query y explain rechazan tablas de otro esquema", async () => {
    for (const llamada of [
      () => tools.query({ sql: "SELECT * FROM shop_internal.api_keys" }),
      () => tools.explain({ sql: "SELECT * FROM shop_internal.api_keys" }),
      () => tools.query({ sql: "SELECT rolname FROM pg_catalog.pg_roles" }),
      () =>
        tools.query({
          sql: "SELECT c.email, (SELECT secret FROM shop_internal.api_keys LIMIT 1) FROM shop.customers c",
        }),
      // Una vista permitida no es una puerta al esquema que no lo está.
      () => tools.query({ sql: "SELECT * FROM shop.leaky_view" }),
    ]) {
      expect((await rejection(llamada())).message).toMatch(
        /not in the allowlist/,
      )
    }
  })

  test("los nombres sin esquema resuelven dentro de la allowlist", async () => {
    const out = await tools.query({
      sql: "SELECT count(*)::int AS n FROM customers",
    })
    expect(out.rows).toEqual([{ n: 5 }])
  })
})

describe("identificadores", () => {
  test("sample_rows cita bien un nombre con comillas y punto y coma", async () => {
    const out = await tools.sampleRows({ schema: "shop", table: WEIRD_TABLE })
    expect(out.rows).toEqual([{ id: 1, note: "still here" }])
    expect(await countCustomers()).toBe(5)
  })

  test("un nombre que no está en el catálogo se rechaza sin tocar nada", async () => {
    for (const table of [
      "customers; DROP TABLE shop.customers",
      'customers" WHERE false; --',
      "no_existe",
    ]) {
      const error = await rejection(tools.sampleRows({ schema: "shop", table }))
      expect(error.message).toMatch(/not found/)
    }
    expect(await countCustomers()).toBe(5)
  })
})

describe("la cadena de conexión no se filtra", () => {
  const secreto = "s3cr3t-p4ss"

  test("contraseña incorrecta: el mensaje no trae ni la URL ni la contraseña", async () => {
    const url = new URL(TEST_URL)
    url.password = secreto
    const malo = testConfig({ databaseUrl: url.toString() })
    const dbMalo = createDb(malo)
    try {
      const error = await rejection(createTools(dbMalo, malo).listTables({}))
      const mensaje = safeMessage(error, malo)
      expect(mensaje).not.toContain(secreto)
      expect(mensaje).not.toContain("postgres://")
      expect(mensaje).not.toContain("postgresql://")
      expect(mensaje).toMatch(/28P01|password authentication/)
    } finally {
      await dbMalo.close()
    }
  })

  test("host inalcanzable: el mensaje no trae ni la URL ni la contraseña", async () => {
    const malo = testConfig({
      databaseUrl: `postgresql://alguien:${secreto}@127.0.0.1:1/nada`,
    })
    const dbMalo = createDb(malo)
    try {
      const error = await rejection(createTools(dbMalo, malo).listTables({}))
      const mensaje = safeMessage(error, malo)
      expect(mensaje).not.toContain(secreto)
      expect(mensaje).not.toContain("postgresql://")
      expect(mensaje).toMatch(/Database unavailable/)
    } finally {
      await dbMalo.close()
    }
  })

  test("un error cualquiera que cite la URL sale redactado", () => {
    const conSecreto = testConfig({
      databaseUrl: `postgresql://alguien:${secreto}@db.interna:5432/app`,
    })
    const mensaje = safeMessage(
      Object.assign(new Error(`falló ${conSecreto.databaseUrl} (${secreto})`), {
        name: "PostgresError",
        code: "XX000",
      }),
      conSecreto,
    )
    expect(mensaje).not.toContain(secreto)
    expect(mensaje).not.toContain("db.interna")
  })
})
