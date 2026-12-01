import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { countCustomers, seed, TEST_URL } from "./helpers"

// End to end: starts the server the way Claude Desktop would (a child process
// that speaks MCP over stdio) and calls each tool with the SDK's client.

let client: Client
let transport: StdioClientTransport
let stderr = ""

type ToolResult = { isError: boolean; text: string }

async function call(
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const result = await client.callTool({ name, arguments: args })
  const content = Array.isArray(result.content) ? result.content : []
  const first: unknown = content[0]
  const text =
    typeof first === "object" &&
    first !== null &&
    "text" in first &&
    typeof first.text === "string"
      ? first.text
      : ""
  return { isError: result.isError === true, text }
}

beforeAll(async () => {
  await seed()
  transport = new StdioClientTransport({
    command: process.execPath,
    args: ["src/index.ts"],
    env: { DATABASE_URL: TEST_URL, MCP_PG_SCHEMAS: "shop" },
    stderr: "pipe",
  })
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString()
  })
  client = new Client({ name: "e2e", version: "0.0.0" })
  await client.connect(transport)
})

afterAll(async () => {
  await client.close()
})

describe("MCP server over stdio", () => {
  test("publishes exactly the five tools, all read-only", async () => {
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name).sort()).toEqual([
      "describe_table",
      "explain",
      "list_tables",
      "query",
      "sample_rows",
    ])
    for (const tool of tools) {
      expect(tool.description?.length).toBeGreaterThan(20)
      expect(tool.annotations?.readOnlyHint).toBe(true)
      expect(tool.inputSchema.type).toBe("object")
    }
    const query = tools.find((t) => t.name === "query")
    expect(query?.inputSchema.required).toEqual(["sql"])
    expect(query?.inputSchema.properties?.limit).toMatchObject({
      type: "integer",
      default: 100,
      maximum: 1000,
    })
  })

  test("list_tables", async () => {
    const out = await call("list_tables", {})
    expect(out.isError).toBe(false)
    const { tables } = JSON.parse(out.text)
    expect(tables).toContainEqual({
      schema: "shop",
      name: "orders",
      kind: "table",
      estimated_rows: 8,
      comment: null,
    })
  })

  test("describe_table", async () => {
    const out = await call("describe_table", { table: "order_items" })
    expect(out.isError).toBe(false)
    const table = JSON.parse(out.text)
    expect(table.primary_key).toEqual(["order_id", "line_no"])
    expect(table.foreign_keys[0].references_table).toBe("orders")
  })

  test("query", async () => {
    const out = await call("query", {
      sql: "SELECT status, count(*)::int AS n FROM shop.orders GROUP BY status ORDER BY status",
    })
    expect(out.isError).toBe(false)
    expect(JSON.parse(out.text).rows).toEqual([
      { status: "cancelled", n: 1 },
      { status: "paid", n: 3 },
      { status: "pending", n: 2 },
      { status: "shipped", n: 2 },
    ])
  })

  test("sample_rows", async () => {
    const out = await call("sample_rows", { table: "customers", limit: 2 })
    expect(out.isError).toBe(false)
    const sample = JSON.parse(out.text)
    expect(sample.row_count).toBe(2)
    expect(sample.truncated).toBe(true)
  })

  test("explain", async () => {
    const out = await call("explain", {
      sql: "SELECT * FROM shop.customers WHERE id = 1",
    })
    expect(out.isError).toBe(false)
    expect(JSON.parse(out.text).plan).toContain("customers")
  })

  test("a write comes back as a tool error and changes nothing", async () => {
    const direct = await call("query", { sql: "DELETE FROM shop.customers" })
    expect(direct.isError).toBe(true)
    expect(direct.text).toMatch(/only SELECT/i)

    const viaCte = await call("query", {
      sql: "WITH gone AS (DELETE FROM shop.customers RETURNING *) SELECT * FROM gone",
    })
    expect(viaCte.isError).toBe(true)
    expect(viaCte.text).toContain("25006")
    expect(viaCte.text).toMatch(/read-only transaction/)

    expect(await countCustomers()).toBe(5)
  })

  test("inputs are validated with the schema: out-of-range limit", async () => {
    const out = await call("query", { sql: "SELECT 1", limit: 1001 })
    expect(out.isError).toBe(true)
    expect(out.text).toMatch(/limit/)
  })

  test("a schema outside the allowlist comes back as a tool error", async () => {
    const out = await call("sample_rows", {
      schema: "shop_internal",
      table: "api_keys",
    })
    expect(out.isError).toBe(true)
    expect(out.text).toMatch(/not in the allowlist/)
    expect(out.text).not.toContain("not-for-agents")
  })

  test("neither stderr nor the responses carry the connection string", async () => {
    const password = new URL(TEST_URL).password
    const out = await call("query", { sql: "SELECT 1 FROM does_not_exist" })
    expect(out.isError).toBe(true)
    expect(stderr).toContain("ready")
    for (const text of [stderr, out.text]) {
      expect(text).not.toContain(TEST_URL)
      expect(text).not.toContain(`:${password}@`)
    }
  })
})
