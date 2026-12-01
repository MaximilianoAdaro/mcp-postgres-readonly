import {
  assertSchemaAllowed,
  listColumns,
  listForeignKeys,
  listIndexes,
  listTables,
  primaryKey,
  resolveTable,
} from "./catalog"
import type { Config } from "./config"
import {
  type Capped,
  type Db,
  quoteIdent,
  runCapped,
  runExtended,
  type Tx,
} from "./db"
import { ToolError } from "./errors"
import { assertSingleSelect } from "./guard"

// The five tools, as plain functions: they take already-validated arguments
// and return the object the server serializes. `server.ts` registers them in
// MCP; the tests call them directly.

export const QUERY_DEFAULT_LIMIT = 100
export const QUERY_MAX_LIMIT = 1000
export const SAMPLE_DEFAULT_LIMIT = 10
export const SAMPLE_MAX_LIMIT = 100

// Collects the schemas of every relation an EXPLAIN plan touches (FORMAT JSON,
// VERBOSE): each node that reads a table carries "Relation Name" and "Schema",
// including those of subplans and those inside a view.
function planSchemas(node: unknown, found: Set<string>): Set<string> {
  if (Array.isArray(node)) {
    for (const child of node) planSchemas(child, found)
  } else if (node !== null && typeof node === "object") {
    const record: Record<string, unknown> = { ...node }
    const schema = record.Schema
    if ("Relation Name" in record && typeof schema === "string") {
      found.add(schema)
    }
    for (const value of Object.values(record)) planSchemas(value, found)
  }
  return found
}

// The allowlist for free-form SQL: instead of parsing the text, it asks
// Postgres for the plan and looks at which tables it will actually read. It
// covers unqualified names, subqueries, CTEs and views. It does not cover what
// a function reads internally: for that the boundary is the database role (see
// README).
async function assertPlanSchemas(
  tx: Tx,
  config: Config,
  sql: string,
): Promise<void> {
  const [row] = await runExtended(tx, `EXPLAIN (VERBOSE, FORMAT JSON) ${sql}`)
  const plan: unknown = row?.["QUERY PLAN"]
  // Without a plan there is no way to know what the query reads: reject it.
  if (!Array.isArray(plan)) {
    throw new ToolError("Postgres returned an unexpected EXPLAIN result.")
  }
  const used = planSchemas(plan, new Set<string>())
  for (const schema of used) assertSchemaAllowed(config, schema)
}

export function createTools(db: Db, config: Config) {
  const defaultSchema = config.schemas[0] ?? "public"

  return {
    async listTables(args: { schema?: string | undefined }) {
      if (args.schema !== undefined) assertSchemaAllowed(config, args.schema)
      const schemas = args.schema === undefined ? config.schemas : [args.schema]
      const tables = await db.readOnly((tx) => listTables(tx, schemas))
      return { tables: [...tables] }
    },

    async describeTable(args: { schema?: string | undefined; table: string }) {
      return db.readOnly(async (tx) => {
        const { oid, ...table } = await resolveTable(
          tx,
          config,
          args.schema ?? defaultSchema,
          args.table,
        )
        return {
          ...table,
          columns: [...(await listColumns(tx, oid))],
          primary_key: await primaryKey(tx, oid),
          foreign_keys: [...(await listForeignKeys(tx, oid))],
          indexes: [...(await listIndexes(tx, oid))],
        }
      })
    },

    async query(args: {
      sql: string
      limit?: number | undefined
    }): Promise<Capped> {
      assertSingleSelect(args.sql)
      return db.readOnly(async (tx) => {
        await assertPlanSchemas(tx, config, args.sql)
        return runCapped(
          tx,
          args.sql,
          Math.min(args.limit ?? QUERY_DEFAULT_LIMIT, QUERY_MAX_LIMIT),
          config.maxBytes,
        )
      })
    },

    async sampleRows(args: {
      schema?: string | undefined
      table: string
      limit?: number | undefined
    }): Promise<Capped> {
      return db.readOnly(async (tx) => {
        // The names that get quoted come from the catalog, not from the
        // arguments: if the table does not exist as given, no SQL is built.
        const table = await resolveTable(
          tx,
          config,
          args.schema ?? defaultSchema,
          args.table,
        )
        return runCapped(
          tx,
          `SELECT * FROM ${quoteIdent(table.schema)}.${quoteIdent(table.name)}`,
          Math.min(args.limit ?? SAMPLE_DEFAULT_LIMIT, SAMPLE_MAX_LIMIT),
          config.maxBytes,
        )
      })
    },

    async explain(args: { sql: string }): Promise<{ plan: string }> {
      assertSingleSelect(args.sql)
      return db.readOnly(async (tx) => {
        await assertPlanSchemas(tx, config, args.sql)
        // The option list is always explicit: without it, SQL that starts
        // with a parenthesis would be read as EXPLAIN's options. And never
        // ANALYZE: EXPLAIN ANALYZE executes the statement.
        const rows = await runExtended(tx, `EXPLAIN (FORMAT TEXT) ${args.sql}`)
        const lines = rows.map((row) => row["QUERY PLAN"])
        if (!lines.every((line) => typeof line === "string")) {
          throw new ToolError("Postgres returned an unexpected EXPLAIN result.")
        }
        return { plan: lines.join("\n") }
      })
    },
  }
}

export type Tools = ReturnType<typeof createTools>
