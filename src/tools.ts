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

// Las cinco tools, como funciones comunes: reciben argumentos ya validados y
// devuelven el objeto que el server serializa. `server.ts` las registra en MCP;
// los tests las llaman directo.

export const QUERY_DEFAULT_LIMIT = 100
export const QUERY_MAX_LIMIT = 1000
export const SAMPLE_DEFAULT_LIMIT = 10
export const SAMPLE_MAX_LIMIT = 100

// Junta los esquemas de todas las relaciones que toca un plan de EXPLAIN
// (FORMAT JSON, VERBOSE): cada nodo que lee una tabla trae "Relation Name" y
// "Schema", incluidos los de subplanes y los de adentro de una vista.
function planSchemas(nodo: unknown, encontrados: Set<string>): Set<string> {
  if (Array.isArray(nodo)) {
    for (const hijo of nodo) planSchemas(hijo, encontrados)
  } else if (nodo !== null && typeof nodo === "object") {
    const registro: Record<string, unknown> = { ...nodo }
    const esquema = registro.Schema
    if ("Relation Name" in registro && typeof esquema === "string") {
      encontrados.add(esquema)
    }
    for (const valor of Object.values(registro)) planSchemas(valor, encontrados)
  }
  return encontrados
}

// La allowlist para SQL libre: en vez de parsear el texto, se le pide el plan a
// Postgres y se mira qué tablas va a leer de verdad. Cubre nombres sin esquema,
// subconsultas, CTEs y vistas. No cubre lo que una función lea por dentro: para
// eso el límite es el rol de la base (ver README).
async function assertPlanSchemas(
  tx: Tx,
  config: Config,
  sql: string,
): Promise<void> {
  const [fila] = await runExtended(tx, `EXPLAIN (VERBOSE, FORMAT JSON) ${sql}`)
  const plan: unknown = fila?.["QUERY PLAN"]
  // Sin plan no hay forma de saber qué lee la query: se rechaza.
  if (!Array.isArray(plan)) {
    throw new ToolError("Postgres returned an unexpected EXPLAIN result.")
  }
  const usados = planSchemas(plan, new Set<string>())
  for (const esquema of usados) assertSchemaAllowed(config, esquema)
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
        const { oid, ...tabla } = await resolveTable(
          tx,
          config,
          args.schema ?? defaultSchema,
          args.table,
        )
        return {
          ...tabla,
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
        // Los nombres que se citan salen del catálogo, no de los argumentos:
        // si la tabla no existe tal cual, no se arma ningún SQL.
        const tabla = await resolveTable(
          tx,
          config,
          args.schema ?? defaultSchema,
          args.table,
        )
        return runCapped(
          tx,
          `SELECT * FROM ${quoteIdent(tabla.schema)}.${quoteIdent(tabla.name)}`,
          Math.min(args.limit ?? SAMPLE_DEFAULT_LIMIT, SAMPLE_MAX_LIMIT),
          config.maxBytes,
        )
      })
    },

    async explain(args: { sql: string }): Promise<{ plan: string }> {
      assertSingleSelect(args.sql)
      return db.readOnly(async (tx) => {
        await assertPlanSchemas(tx, config, args.sql)
        // La lista de opciones va siempre explícita: sin ella, un SQL que
        // empieza con paréntesis se leería como las opciones de EXPLAIN. Y
        // nunca ANALYZE: EXPLAIN ANALYZE ejecuta la sentencia.
        const filas = await runExtended(tx, `EXPLAIN (FORMAT TEXT) ${args.sql}`)
        const lineas = filas.map((fila) => fila["QUERY PLAN"])
        if (!lineas.every((linea) => typeof linea === "string")) {
          throw new ToolError("Postgres returned an unexpected EXPLAIN result.")
        }
        return { plan: lineas.join("\n") }
      })
    },
  }
}

export type Tools = ReturnType<typeof createTools>
