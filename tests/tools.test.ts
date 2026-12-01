import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createDb, type Db } from "../src/db"
import { createTools } from "../src/tools"
import { seed, testConfig } from "./helpers"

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

describe("list_tables", () => {
  test("lista tablas y vistas con su estimación de filas", async () => {
    const { tables } = await tools.listTables({})
    const porNombre = new Map(tables.map((t) => [t.name, t]))
    expect(porNombre.get("customers")).toEqual({
      schema: "shop",
      name: "customers",
      kind: "table",
      estimated_rows: 5,
      comment: "People who have placed at least one order",
    })
    expect(porNombre.get("orders")?.estimated_rows).toBe(8)
    expect(porNombre.get("order_items")?.estimated_rows).toBe(12)
    expect(porNombre.get("leaky_view")?.kind).toBe("view")
  })
})

describe("describe_table", () => {
  test("columnas, tipos y nulabilidad", async () => {
    const out = await tools.describeTable({ schema: "shop", table: "orders" })
    expect(out.columns.map((c) => [c.name, c.type, c.nullable])).toEqual([
      ["id", "integer", false],
      ["customer_id", "integer", false],
      ["status", "text", false],
      ["placed_at", "timestamp with time zone", false],
    ])
    expect(out.columns[2]?.default).toBe("'pending'::text")
    expect(out.primary_key).toEqual(["id"])
  })

  test("claves foráneas con la tabla y columnas que referencian", async () => {
    const out = await tools.describeTable({ schema: "shop", table: "orders" })
    expect(out.foreign_keys).toEqual([
      {
        name: "orders_customer_id_fkey",
        columns: ["customer_id"],
        references_schema: "shop",
        references_table: "customers",
        references_columns: ["id"],
        // Sin esquema: `shop` está en el search_path de la transacción.
        definition: "FOREIGN KEY (customer_id) REFERENCES customers(id)",
      },
    ])
  })

  test("índices y clave primaria compuesta", async () => {
    const orders = await tools.describeTable({
      schema: "shop",
      table: "orders",
    })
    expect(orders.indexes.map((i) => [i.name, i.unique, i.primary])).toEqual([
      ["orders_customer_id_idx", false, false],
      ["orders_pkey", true, true],
      ["orders_status_idx", false, false],
    ])
    const items = await tools.describeTable({ table: "order_items" })
    expect(items.schema).toBe("shop")
    expect(items.primary_key).toEqual(["order_id", "line_no"])
  })
})

describe("query", () => {
  test("devuelve columnas y filas de un join", async () => {
    const out = await tools.query({
      sql: `SELECT c.full_name, count(o.id)::int AS orders
            FROM shop.customers c JOIN shop.orders o ON o.customer_id = c.id
            GROUP BY c.full_name ORDER BY orders DESC, c.full_name LIMIT 2`,
    })
    expect(out).toEqual({
      columns: ["full_name", "orders"],
      rows: [
        { full_name: "Ada Lovelace", orders: 2 },
        { full_name: "Barbara Liskov", orders: 2 },
      ],
      row_count: 2,
      truncated: false,
      truncated_by: null,
    })
  })

  test("serializa bigint, bytea, arrays, numeric y fechas a JSON estable", async () => {
    const out = await tools.query({
      sql: `SELECT b.big, b.payload, b.tags, i.unit_price, c.created_at
            FROM shop.blobs b, shop.order_items i, shop.customers c
            WHERE i.order_id = 1 AND i.line_no = 1 AND c.id = 1`,
    })
    expect(out.rows).toEqual([
      {
        big: "9007199254740993",
        payload: "\\xdeadbeef",
        tags: ["a", "b"],
        unit_price: "89.90",
        created_at: "2026-01-05T10:00:00.000Z",
      },
    ])
  })

  test("un error de SQL llega con el código de Postgres", async () => {
    await expect(
      tools.query({ sql: "SELECT nope FROM shop.customers" }),
    ).rejects.toMatchObject({ code: "42703" })
  })
})

describe("sample_rows", () => {
  test("trae las primeras N filas", async () => {
    const out = await tools.sampleRows({
      schema: "shop",
      table: "orders",
      limit: 3,
    })
    expect(out.row_count).toBe(3)
    expect(out.truncated).toBe(true)
    expect(out.truncated_by).toBe("rows")
    expect(out.columns).toEqual(["id", "customer_id", "status", "placed_at"])
  })

  test("por defecto trae hasta 10", async () => {
    const out = await tools.sampleRows({ table: "order_items" })
    expect(out.row_count).toBe(10)
  })
})

describe("explain", () => {
  test("devuelve el plan sin ejecutar la query", async () => {
    const { plan } = await tools.explain({
      sql: "SELECT * FROM shop.orders WHERE id = 3",
    })
    expect(plan).toContain("orders")
    expect(plan).toMatch(/cost=/)
    expect(plan).not.toMatch(/actual time/)
  })

  test("acepta un SELECT entre paréntesis", async () => {
    const { plan } = await tools.explain({
      sql: "(SELECT id FROM shop.orders) UNION (SELECT id FROM shop.customers)",
    })
    expect(plan).toContain("customers")
  })
})
