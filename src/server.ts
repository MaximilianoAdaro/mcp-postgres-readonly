import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { z } from "zod"
import pkg from "../package.json" with { type: "json" }
import type { Config } from "./config"
import type { Db } from "./db"
import { safeMessage } from "./errors"
import {
  createTools,
  QUERY_DEFAULT_LIMIT,
  QUERY_MAX_LIMIT,
  SAMPLE_DEFAULT_LIMIT,
  SAMPLE_MAX_LIMIT,
} from "./tools"

// Registers the five tools in MCP. Only the contract with the agent lives
// here (names, descriptions, input schemas); the logic is in `tools.ts`.

// All five read, change nothing and stay inside the configured database.
const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const

export function createServer(db: Db, config: Config): McpServer {
  const server = new McpServer({ name: pkg.name, version: pkg.version })
  const tools = createTools(db, config)
  const allowed = config.schemas.join(", ")
  const defaultSchema = config.schemas[0] ?? "public"

  // A failure comes back as a tool result with `isError`, not as a protocol
  // error: that way the agent reads it and corrects. The text goes through
  // `safeMessage`.
  async function respond(
    work: () => Promise<unknown>,
  ): Promise<CallToolResult> {
    try {
      return { content: [{ type: "text", text: JSON.stringify(await work()) }] }
    } catch (error) {
      return {
        content: [{ type: "text", text: safeMessage(error, config) }],
        isError: true,
      }
    }
  }

  const schemaArg = z
    .string()
    .min(1)
    .optional()
    .describe(`Schema name. Allowed: ${allowed}. Default: ${defaultSchema}.`)
  const tableArg = z
    .string()
    .min(1)
    .describe("Exact table or view name, as returned by list_tables.")
  const sqlArg = z
    .string()
    .min(1)
    .max(100_000)
    .describe(
      "One SELECT statement (it may start with WITH). No semicolon-separated statements.",
    )

  server.registerTool(
    "list_tables",
    {
      title: "List tables",
      description: `List the tables and views in the allowed schemas (${allowed}) with their kind, estimated row count and comment. Start here to discover what the database contains. Row counts are planner estimates, not exact counts.`,
      inputSchema: {
        schema: z
          .string()
          .min(1)
          .optional()
          .describe(
            `Only list this schema. Allowed: ${allowed}. Default: all of them.`,
          ),
      },
      annotations: READ_ONLY,
    },
    (args) => respond(() => tools.listTables(args)),
  )

  server.registerTool(
    "describe_table",
    {
      title: "Describe table",
      description:
        "Describe one table or view: columns with type, nullability and default, primary key, foreign keys (with the table and columns they reference) and indexes. Use it before writing a query to get names and join keys right.",
      inputSchema: { schema: schemaArg, table: tableArg },
      annotations: READ_ONLY,
    },
    (args) => respond(() => tools.describeTable(args)),
  )

  server.registerTool(
    "query",
    {
      title: "Run a read-only query",
      description: `Run one read-only SELECT and return its rows as JSON. It runs inside a READ ONLY transaction with a ${config.statementTimeoutMs} ms statement timeout, so writes and DDL fail. Results are capped by 'limit' and by total size; when 'truncated' is true, narrow the query or aggregate instead of asking for more. Only tables in the allowed schemas (${allowed}) can be read.`,
      inputSchema: {
        sql: sqlArg,
        limit: z
          .number()
          .int()
          .min(1)
          .max(QUERY_MAX_LIMIT)
          .default(QUERY_DEFAULT_LIMIT)
          .describe("Maximum number of rows to return."),
      },
      annotations: READ_ONLY,
    },
    (args) => respond(() => tools.query(args)),
  )

  server.registerTool(
    "sample_rows",
    {
      title: "Sample rows",
      description:
        "Return the first rows of a table or view, in no particular order, to see what the data looks like. The table must exist in an allowed schema; it is checked against the catalog before anything runs.",
      inputSchema: {
        schema: schemaArg,
        table: tableArg,
        limit: z
          .number()
          .int()
          .min(1)
          .max(SAMPLE_MAX_LIMIT)
          .default(SAMPLE_DEFAULT_LIMIT)
          .describe("Number of rows to return."),
      },
      annotations: READ_ONLY,
    },
    (args) => respond(() => tools.sampleRows(args)),
  )

  server.registerTool(
    "explain",
    {
      title: "Explain a query",
      description:
        "Return the Postgres execution plan (EXPLAIN, without ANALYZE) for one SELECT. The query is planned but never executed. Use it to check cost and index usage before running an expensive query.",
      inputSchema: { sql: sqlArg },
      annotations: READ_ONLY,
    },
    (args) => respond(() => tools.explain(args)),
  )

  return server
}
