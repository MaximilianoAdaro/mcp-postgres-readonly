import postgres from "postgres"
import type { Config } from "./config"

// Everything the server sends to Postgres goes through `readOnly`: a reserved
// connection, `BEGIN TRANSACTION READ ONLY`, the transaction-scoped timeout
// and, whatever happens, `ROLLBACK`. That transaction is the read-only
// guarantee; the filter in `guard.ts` only saves the round trip.

export type Tx = postgres.ReservedSql
export type Row = Record<string, unknown>

export type Db = {
  readOnly<T>(fn: (tx: Tx) => Promise<T>): Promise<T>
  close(): Promise<void>
}

export type Capped = {
  columns: string[]
  rows: Row[]
  row_count: number
  truncated: boolean
  truncated_by: "rows" | "bytes" | null
}

export function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

// `MCP_PG_SSL` translated to the `ssl` option of postgres.js (3.4):
// - "require" encrypts and verifies nothing (the driver sets
//   `rejectUnauthorized: false`).
// - an object goes as is to `tls.connect`, with the URL's host as
//   `servername`: chain and hostname verified, against `ca` or, without `ca`,
//   against the runtime's CAs.
// Without `MCP_PG_SSL` the `ssl` key is not passed: the driver checks `'ssl' in
// options`, and an `ssl: undefined` would win over the URL's `sslmode` and
// leave the connection unencrypted.
function sslOptions(config: Config): Pick<postgres.Options<never>, "ssl"> {
  switch (config.ssl) {
    case undefined:
      return {}
    case "disable":
      return { ssl: false }
    case "require":
      return { ssl: "require" }
    case "verify-full":
      return {
        ssl: {
          rejectUnauthorized: true,
          ...(config.sslCa === undefined ? {} : { ca: config.sslCa }),
        },
      }
  }
}

export function createDb(config: Config): Db {
  const sql = postgres(config.databaseUrl, {
    max: config.poolMax,
    idle_timeout: 30,
    connect_timeout: config.connectTimeoutS,
    // What a DBA sees in `pg_stat_activity`.
    connection: { application_name: "mcp-postgres-readonly" },
    ...sslOptions(config),
    // No named prepared statements: every agent query is different and they
    // would pile up on the server. It is still the extended protocol.
    prepare: false,
    // Server NOTICEs would go to stdout, which is the protocol's channel.
    onnotice: () => {},
  })
  const searchPath = config.schemas.map(quoteIdent).join(", ")
  const timeout = String(config.statementTimeoutMs)

  return {
    async readOnly(fn) {
      const tx = await sql.reserve()
      try {
        await tx.unsafe("BEGIN TRANSACTION READ ONLY")
        try {
          // `true` = transaction scope (SET LOCAL): the ROLLBACK undoes it
          // and the connection goes back to the pool as it was. The
          // search_path makes an unqualified name resolve inside the allowlist.
          await tx`
            select set_config('statement_timeout', ${timeout}, true),
                   set_config('search_path', ${searchPath}, true)
          `
          return await fn(tx)
        } finally {
          // If the connection dropped, the ROLLBACK fails too: it must not
          // mask the original error (the server already discarded the
          // transaction).
          await tx.unsafe("ROLLBACK").catch(() => {})
        }
      } finally {
        tx.release()
      }
    },
    close: () => sql.end({ timeout: 5 }),
  }
}

// bigint, bytea and dates have no JSON form of their own: they are pinned here
// so the agent always gets the same thing and the byte cap measures what is
// sent.
function toJson(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString()
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString()
  }
  if (value instanceof Uint8Array) {
    return `\\x${Buffer.from(value).toString("hex")}`
  }
  if (Array.isArray(value)) return value.map(toJson)
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, v]) => [key, toJson(v)]),
    )
  }
  return value
}

/**
 * Runs `text` through the extended protocol (Parse/Bind/Execute) and reads
 * with a cursor until it reaches `maxRows` rows or `maxBytes` bytes of JSON.
 *
 * The extended protocol is part of the safety model: there Postgres rejects
 * more than one statement per message, so a `COMMIT; DELETE ...` cannot escape
 * the read-only transaction even if the text filter failed. The cursor avoids
 * loading into memory a result that will be trimmed anyway.
 */
export async function runCapped(
  tx: Tx,
  text: string,
  maxRows: number,
  maxBytes: number,
): Promise<Capped> {
  const rows: Row[] = []
  let columns: string[] = []
  let bytes = 0
  let truncatedBy: Capped["truncated_by"] = null

  const batchSize = Math.min(maxRows + 1, 100)
  reading: for await (const batch of tx.unsafe<Row[]>(text).cursor(batchSize)) {
    for (const raw of batch) {
      if (rows.length === 0) columns = Object.keys(raw)
      if (rows.length === maxRows) {
        truncatedBy = "rows"
        break reading
      }
      const row = toJson(raw) as Row
      const size = Buffer.byteLength(JSON.stringify(row))
      if (bytes + size > maxBytes) {
        truncatedBy = "bytes"
        break reading
      }
      bytes += size
      rows.push(row)
    }
  }

  return {
    columns,
    rows,
    row_count: rows.length,
    truncated: truncatedBy !== null,
    truncated_by: truncatedBy,
  }
}

/**
 * One statement through the extended protocol, without a cursor: for EXPLAIN.
 *
 * The postgres.js cursor discards the rows of a statement whose completion tag
 * carries no count, and EXPLAIN's does not. A bare `unsafe()` would use the
 * simple protocol, which does accept several statements; as a fragment of a
 * tagged query it goes through Parse/Bind/Execute.
 */
export async function runExtended(tx: Tx, text: string): Promise<Row[]> {
  const rows = await tx<Row[]>`${tx.unsafe(text)}`
  return [...rows]
}
