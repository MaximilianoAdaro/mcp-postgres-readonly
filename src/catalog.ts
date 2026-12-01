import type { Config } from "./config"
import type { Tx } from "./db"
import { ToolError } from "./errors"

// Reads of the Postgres catalog (pg_catalog) for list_tables and
// describe_table, and the name validation sample_rows uses. Names sent by the
// agent always travel as parameters, never inside the SQL.

// r = table, p = partitioned, v = view, m = materialized view, f = foreign.
const KINDS = ["r", "p", "v", "m", "f"]

export type TableSummary = {
  schema: string
  name: string
  kind: string
  estimated_rows: number | null
  comment: string | null
}

export type Column = {
  name: string
  type: string
  nullable: boolean
  default: string | null
  comment: string | null
}

export type ForeignKey = {
  name: string
  columns: string[]
  references_schema: string
  references_table: string
  references_columns: string[]
  definition: string
}

export type Index = {
  name: string
  unique: boolean
  primary: boolean
  definition: string
}

export function assertSchemaAllowed(config: Config, schema: string): void {
  if (!config.schemas.includes(schema)) {
    throw new ToolError(
      `Schema "${schema}" is not in the allowlist. Allowed schemas: ${config.schemas.join(", ")}.`,
    )
  }
}

export async function listTables(
  tx: Tx,
  schemas: string[],
): Promise<TableSummary[]> {
  // `reltuples` is the planner's estimate: -1 if the table never went through
  // ANALYZE or VACUUM. A real count would be a seq scan per table.
  return tx<TableSummary[]>`
    select n.nspname as schema,
           c.relname as name,
           case c.relkind
             when 'r' then 'table'
             when 'p' then 'partitioned table'
             when 'v' then 'view'
             when 'm' then 'materialized view'
             when 'f' then 'foreign table'
           end as kind,
           case when c.reltuples < 0 or c.relkind = 'v' then null
                else c.reltuples::float8 end as estimated_rows,
           obj_description(c.oid, 'pg_class') as comment
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = any(${schemas}::text[])
      and c.relkind = any(${KINDS}::text[])
    order by n.nspname, c.relname
  `
}

/**
 * Looks the table up in the catalog, by exact name and inside the allowlist.
 * Returns its oid: from there on nobody uses the name the agent sent to look
 * anything up again.
 */
export async function resolveTable(
  tx: Tx,
  config: Config,
  schema: string,
  table: string,
): Promise<TableSummary & { oid: string }> {
  assertSchemaAllowed(config, schema)
  const [found] = await tx<(TableSummary & { oid: string })[]>`
    select c.oid::text as oid,
           n.nspname as schema,
           c.relname as name,
           case c.relkind
             when 'r' then 'table'
             when 'p' then 'partitioned table'
             when 'v' then 'view'
             when 'm' then 'materialized view'
             when 'f' then 'foreign table'
           end as kind,
           case when c.reltuples < 0 or c.relkind = 'v' then null
                else c.reltuples::float8 end as estimated_rows,
           obj_description(c.oid, 'pg_class') as comment
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = ${schema}
      and c.relname = ${table}
      and c.relkind = any(${KINDS}::text[])
  `
  if (!found) {
    throw new ToolError(
      `Table "${schema}"."${table}" not found. Use list_tables to see what exists.`,
    )
  }
  return found
}

export function listColumns(tx: Tx, oid: string): Promise<Column[]> {
  return tx<Column[]>`
    select a.attname::text as name,
           format_type(a.atttypid, a.atttypmod) as type,
           not a.attnotnull as nullable,
           pg_get_expr(d.adbin, d.adrelid) as "default",
           col_description(a.attrelid, a.attnum) as comment
    from pg_catalog.pg_attribute a
    left join pg_catalog.pg_attrdef d
      on d.adrelid = a.attrelid and d.adnum = a.attnum
    where a.attrelid = ${oid}::oid and a.attnum > 0 and not a.attisdropped
    order by a.attnum
  `
}

export async function primaryKey(tx: Tx, oid: string): Promise<string[]> {
  const rows = await tx<{ name: string }[]>`
    select a.attname::text as name
    from pg_catalog.pg_constraint c
    cross join lateral unnest(c.conkey) with ordinality as k(attnum, ord)
    join pg_catalog.pg_attribute a
      on a.attrelid = c.conrelid and a.attnum = k.attnum
    where c.conrelid = ${oid}::oid and c.contype = 'p'
    order by k.ord
  `
  return rows.map((row) => row.name)
}

export function listForeignKeys(tx: Tx, oid: string): Promise<ForeignKey[]> {
  return tx<ForeignKey[]>`
    select c.conname::text as name,
           (select array_agg(a.attname::text order by k.ord)
              from unnest(c.conkey) with ordinality as k(attnum, ord)
              join pg_catalog.pg_attribute a
                on a.attrelid = c.conrelid and a.attnum = k.attnum) as columns,
           fn.nspname::text as references_schema,
           fc.relname::text as references_table,
           (select array_agg(a.attname::text order by k.ord)
              from unnest(c.confkey) with ordinality as k(attnum, ord)
              join pg_catalog.pg_attribute a
                on a.attrelid = c.confrelid and a.attnum = k.attnum) as references_columns,
           pg_get_constraintdef(c.oid) as definition
    from pg_catalog.pg_constraint c
    join pg_catalog.pg_class fc on fc.oid = c.confrelid
    join pg_catalog.pg_namespace fn on fn.oid = fc.relnamespace
    where c.conrelid = ${oid}::oid and c.contype = 'f'
    order by c.conname
  `
}

export function listIndexes(tx: Tx, oid: string): Promise<Index[]> {
  return tx<Index[]>`
    select ic.relname::text as name,
           i.indisunique as "unique",
           i.indisprimary as "primary",
           pg_get_indexdef(i.indexrelid) as definition
    from pg_catalog.pg_index i
    join pg_catalog.pg_class ic on ic.oid = i.indexrelid
    where i.indrelid = ${oid}::oid
    order by ic.relname
  `
}
