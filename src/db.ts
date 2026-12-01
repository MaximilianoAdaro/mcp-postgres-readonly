import postgres from "postgres"
import type { Config } from "./config"

// Todo lo que el server le manda a Postgres pasa por `readOnly`: una conexión
// reservada, `BEGIN TRANSACTION READ ONLY`, el timeout con alcance de
// transacción y, pase lo que pase, `ROLLBACK`. Esa transacción es la garantía
// de sólo lectura; el filtro de `guard.ts` sólo ahorra el viaje.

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

export function quoteIdent(nombre: string): string {
  return `"${nombre.replaceAll('"', '""')}"`
}

export function createDb(config: Config): Db {
  const sql = postgres(config.databaseUrl, {
    max: 4,
    idle_timeout: 30,
    connect_timeout: 10,
    // Sin sentencias preparadas con nombre: cada query del agente es distinta
    // y quedarían acumuladas en el servidor. Sigue siendo protocolo extendido.
    prepare: false,
    // Los NOTICE del servidor irían a stdout, que es el canal del protocolo.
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
          // `true` = alcance de transacción (SET LOCAL): el ROLLBACK lo
          // deshace y la conexión vuelve al pool como estaba. El search_path
          // hace que un nombre sin esquema resuelva dentro de la allowlist.
          await tx`
            select set_config('statement_timeout', ${timeout}, true),
                   set_config('search_path', ${searchPath}, true)
          `
          return await fn(tx)
        } finally {
          // Si la conexión se cayó, el ROLLBACK también falla: que no tape el
          // error original (el servidor ya descartó la transacción).
          await tx.unsafe("ROLLBACK").catch(() => {})
        }
      } finally {
        tx.release()
      }
    },
    close: () => sql.end({ timeout: 5 }),
  }
}

// bigint, bytea y fechas no tienen forma JSON propia: se fijan acá para que el
// agente reciba siempre lo mismo y el tope de bytes mida lo que se envía.
function toJson(valor: unknown): unknown {
  if (typeof valor === "bigint") return valor.toString()
  if (valor instanceof Date) {
    return Number.isNaN(valor.getTime()) ? null : valor.toISOString()
  }
  if (valor instanceof Uint8Array) {
    return `\\x${Buffer.from(valor).toString("hex")}`
  }
  if (Array.isArray(valor)) return valor.map(toJson)
  if (valor !== null && typeof valor === "object") {
    return Object.fromEntries(
      Object.entries(valor).map(([clave, v]) => [clave, toJson(v)]),
    )
  }
  return valor
}

/**
 * Corre `text` por el protocolo extendido (Parse/Bind/Execute) y lee con un
 * cursor hasta llegar a `maxRows` filas o `maxBytes` bytes de JSON.
 *
 * El protocolo extendido es parte del modelo de seguridad: Postgres rechaza
 * ahí más de una sentencia por mensaje, así que un `COMMIT; DELETE ...` no
 * puede salirse de la transacción read-only aunque el filtro de texto fallara.
 * El cursor evita traer a memoria un resultado que igual se va a recortar.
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

  const lote = Math.min(maxRows + 1, 100)
  lectura: for await (const filas of tx.unsafe<Row[]>(text).cursor(lote)) {
    for (const cruda of filas) {
      if (rows.length === 0) columns = Object.keys(cruda)
      if (rows.length === maxRows) {
        truncatedBy = "rows"
        break lectura
      }
      const fila = toJson(cruda) as Row
      const peso = Buffer.byteLength(JSON.stringify(fila))
      if (bytes + peso > maxBytes) {
        truncatedBy = "bytes"
        break lectura
      }
      bytes += peso
      rows.push(fila)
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
 * Una sentencia por el protocolo extendido, sin cursor: para EXPLAIN.
 *
 * El cursor de postgres.js descarta las filas de una sentencia cuyo tag de
 * finalización no trae conteo, y el de EXPLAIN no lo trae. `unsafe()` a secas
 * usaría el protocolo simple, que sí acepta varias sentencias; como fragmento
 * de una query etiquetada va por Parse/Bind/Execute.
 */
export async function runExtended(tx: Tx, text: string): Promise<Row[]> {
  const filas = await tx<Row[]>`${tx.unsafe(text)}`
  return [...filas]
}
