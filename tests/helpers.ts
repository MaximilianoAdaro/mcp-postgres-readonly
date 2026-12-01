import postgres from "postgres"
import type { Config } from "../src/config"

// Resolved and validated by tests/preload.ts.
export const TEST_URL = process.env.DATABASE_URL_TEST ?? ""

// A name with quotes, a semicolon and a DROP inside: if identifier quoting
// failed, sample_rows would break (or drop) something.
export const WEIRD_TABLE = 'Weird "name"; DROP TABLE shop.customers; --'

export function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    databaseUrl: TEST_URL,
    schemas: ["shop"],
    statementTimeoutMs: 5000,
    maxBytes: 262_144,
    ssl: undefined,
    sslCa: undefined,
    poolMax: 4,
    connectTimeoutS: 10,
    ...overrides,
  }
}

// The suite's admin connection: it seeds and then verifies, outside the
// server, that the data did not change.
export function adminClient() {
  return postgres(TEST_URL, { max: 1, onnotice: () => {} })
}

export async function seed(): Promise<void> {
  const sql = adminClient()
  try {
    await sql.unsafe(await Bun.file("demo/seed.sql").text())
    await sql.unsafe(`
      CREATE TABLE shop."${WEIRD_TABLE.replaceAll('"', '""')}" (id integer, note text);
      INSERT INTO shop."${WEIRD_TABLE.replaceAll('"', '""')}" VALUES (1, 'still here');
      CREATE TABLE shop.blobs (id integer, big bigint, payload bytea, tags text[]);
      INSERT INTO shop.blobs VALUES (1, 9007199254740993, '\\xdeadbeef', '{a,b}');
      DROP SCHEMA IF EXISTS shop_internal CASCADE;
      CREATE SCHEMA shop_internal;
      CREATE TABLE shop_internal.api_keys (id integer, secret text);
      INSERT INTO shop_internal.api_keys VALUES (1, 'not-for-agents');
      CREATE VIEW shop.leaky_view AS SELECT secret FROM shop_internal.api_keys;
    `)
  } finally {
    await sql.end()
  }
}

export async function countCustomers(): Promise<number> {
  const sql = adminClient()
  try {
    const [row] = await sql`select count(*)::int as n from shop.customers`
    return Number(row?.n)
  } finally {
    await sql.end()
  }
}

// Returns the error a promise rejects with (or fails if it does not reject).
export async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise
  } catch (error) {
    if (error instanceof Error) return error
    throw new Error(
      `rejected with something that is not an Error: ${String(error)}`,
    )
  }
  throw new Error("expected a rejection and the promise resolved")
}

export function pgCode(error: Error): string | undefined {
  return "code" in error && typeof error.code === "string"
    ? error.code
    : undefined
}
