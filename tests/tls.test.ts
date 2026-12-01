import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import postgres from "postgres"
import type { Config } from "../src/config"
import { createDb } from "../src/db"
import { safeMessage } from "../src/errors"
import { pgCode, rejection, TEST_URL, testConfig } from "./helpers"

// Against `db-test-tls` of compose.yaml: a Postgres that only accepts TLS
// (pg_hba without a `host` line), with a certificate signed by its own CA that
// is valid for `localhost` and not for `127.0.0.1`. The container generates
// the certificates at startup (tests/tls/entrypoint.sh) and leaves the public
// ones in tests/tls/out.

const PORT = process.env.TEST_PG_TLS_PORT || "54330"
const USER = "reader_tls"
const PASSWORD = "s3cr3t-tls-p4ss"
const CA = readFileSync("tests/tls/out/ca.crt", "utf8")
const OTHER_CA = readFileSync("tests/tls/out/other-ca.crt", "utf8")

function url(host: string, query = ""): string {
  return `postgresql://${USER}:${PASSWORD}@${host}:${PORT}/test${query}`
}

function tlsConfig(host: string, extra: Partial<Config> = {}, query = "") {
  return testConfig({ databaseUrl: url(host, query), ...extra })
}

type Session = { ssl: boolean; version: string | null }

// What the server itself says about the connection it is asked through.
async function session(config: Config): Promise<Session> {
  const db = createDb(config)
  try {
    return await db.readOnly(async (tx) => {
      const [row] = await tx<Session[]>`
        select ssl, version from pg_stat_ssl where pid = pg_backend_pid()
      `
      if (!row) throw new Error("pg_stat_ssl did not return the session")
      return row
    })
  } finally {
    await db.close()
  }
}

// The error the connection fails with and the text the agent would see.
async function refusal(
  config: Config,
): Promise<{ error: Error; message: string }> {
  const error = await rejection(session(config))
  const message = safeMessage(error, config)
  // No message in this file may leak the connection string.
  expect(message).not.toContain(PASSWORD)
  expect(message).not.toContain(USER)
  expect(message).not.toContain(config.databaseUrl)
  expect(message).not.toContain("postgresql://")
  return { error, message }
}

beforeAll(async () => {
  const admin = postgres(
    `postgresql://postgres:postgres@localhost:${PORT}/test`,
    { max: 1, ssl: "require", onnotice: () => {} },
  )
  try {
    await admin.unsafe(`
      DROP ROLE IF EXISTS ${USER};
      CREATE ROLE ${USER} LOGIN PASSWORD '${PASSWORD}';
    `)
  } finally {
    await admin.end()
  }
})

afterAll(async () => {
  const admin = postgres(
    `postgresql://postgres:postgres@localhost:${PORT}/test`,
    { max: 1, ssl: "require", onnotice: () => {} },
  )
  try {
    await admin.unsafe(`DROP ROLE IF EXISTS ${USER}`)
  } finally {
    await admin.end()
  }
})

describe("MCP_PG_SSL=require", () => {
  test("connects encrypted: pg_stat_ssl confirms it", async () => {
    const s = await session(tlsConfig("localhost", { ssl: "require" }))
    expect(s.ssl).toBe(true)
    expect(s.version).toMatch(/^TLSv1\.[23]$/)
  })

  test("encrypts but does not verify: accepts a certificate that is not valid for that host and does not come from a known CA", async () => {
    const s = await session(tlsConfig("127.0.0.1", { ssl: "require" }))
    expect(s.ssl).toBe(true)
  })
})

describe("MCP_PG_SSL=verify-full", () => {
  test("with the right CA and the certificate's hostname, connects encrypted", async () => {
    const s = await session(
      tlsConfig("localhost", { ssl: "verify-full", sslCa: CA }),
    )
    expect(s.ssl).toBe(true)
  })

  test("a bundle with several CAs works if one of them signed the server", async () => {
    const s = await session(
      tlsConfig("localhost", {
        ssl: "verify-full",
        sslCa: `${OTHER_CA}\n${CA}`,
      }),
    )
    expect(s.ssl).toBe(true)
  })

  test("with another CA it refuses to connect", async () => {
    const { error, message } = await refusal(
      tlsConfig("localhost", { ssl: "verify-full", sslCa: OTHER_CA }),
    )
    expect(pgCode(error)).toBe("UNABLE_TO_VERIFY_LEAF_SIGNATURE")
    expect(message).toContain(
      "Database unavailable (UNABLE_TO_VERIFY_LEAF_SIGNATURE)",
    )
    expect(message).toContain("MCP_PG_SSL")
  })

  test("without MCP_PG_SSL_CA_FILE validates against the system CAs and rejects a private CA", async () => {
    const { error } = await refusal(
      tlsConfig("localhost", { ssl: "verify-full" }),
    )
    expect(pgCode(error)).toBe("UNABLE_TO_VERIFY_LEAF_SIGNATURE")
  })

  test("with the right CA but another hostname it refuses to connect", async () => {
    const { error, message } = await refusal(
      tlsConfig("127.0.0.1", { ssl: "verify-full", sslCa: CA }),
    )
    expect(pgCode(error)).toBe("ERR_TLS_CERT_ALTNAME_INVALID")
    expect(message).toContain(
      "Database unavailable (ERR_TLS_CERT_ALTNAME_INVALID)",
    )
  })
})

describe("MCP_PG_SSL=disable", () => {
  test("against a server that demands TLS fails with the Postgres error, redacted", async () => {
    const { error, message } = await refusal(
      tlsConfig("localhost", { ssl: "disable" }),
    )
    // 28000 = invalid_authorization_specification: there is no pg_hba entry
    // for an unencrypted connection.
    expect(pgCode(error)).toBe("28000")
    expect(message).toContain("Postgres error 28000: no pg_hba.conf entry")
    expect(message).toContain("no encryption")
  })
})

describe("MCP_PG_SSL and the sslmode in DATABASE_URL", () => {
  test("MCP_PG_SSL=disable wins over ?sslmode=require", async () => {
    const { error } = await refusal(
      tlsConfig("localhost", { ssl: "disable" }, "?sslmode=require"),
    )
    expect(pgCode(error)).toBe("28000")
  })

  test("MCP_PG_SSL=require wins over ?sslmode=disable", async () => {
    const s = await session(
      tlsConfig("localhost", { ssl: "require" }, "?sslmode=disable"),
    )
    expect(s.ssl).toBe(true)
  })

  test("MCP_PG_SSL=verify-full wins over ?sslmode=require: the wrong hostname does not get through", async () => {
    const { error } = await refusal(
      tlsConfig(
        "127.0.0.1",
        { ssl: "verify-full", sslCa: CA },
        "?sslmode=require",
      ),
    )
    expect(pgCode(error)).toBe("ERR_TLS_CERT_ALTNAME_INVALID")
  })

  test("without MCP_PG_SSL the URL decides: ?sslmode=require still connects encrypted", async () => {
    const s = await session(tlsConfig("localhost", {}, "?sslmode=require"))
    expect(s.ssl).toBe(true)
  })

  test("without MCP_PG_SSL and without sslmode there is no TLS, as before", async () => {
    const { error } = await refusal(tlsConfig("localhost"))
    expect(pgCode(error)).toBe("28000")
  })
})

// The README describes what postgres.js does with a URL without MCP_PG_SSL.
// These tests pin that description: if a new driver version changes, they fail.
describe("without MCP_PG_SSL: what the driver does with the URL", () => {
  test("?sslmode=verify-full verifies against the public CAs: rejects a private CA", async () => {
    const { error } = await refusal(
      tlsConfig("localhost", {}, "?sslmode=verify-full"),
    )
    expect(pgCode(error)).toBe("UNABLE_TO_VERIFY_LEAF_SIGNATURE")
  })

  test("?sslmode=verify-ca verifies the hostname too: there is no chain-only mode", async () => {
    const { error } = await refusal(
      tlsConfig("localhost", {}, "?sslmode=verify-ca"),
    )
    expect(pgCode(error)).toBe("UNABLE_TO_VERIFY_LEAF_SIGNATURE")
  })

  test("?sslrootcert=<path> is not read: the right CA there is not enough", async () => {
    const { error } = await refusal(
      tlsConfig(
        "localhost",
        {},
        `?sslmode=verify-full&sslrootcert=${process.cwd()}/tests/tls/out/ca.crt`,
      ),
    )
    expect(pgCode(error)).toBe("UNABLE_TO_VERIFY_LEAF_SIGNATURE")
  })

  test("a parameter the driver does not know (channel_binding) travels to the server, which rejects it", async () => {
    const { error, message } = await refusal(
      tlsConfig("localhost", {}, "?sslmode=require&channel_binding=require"),
    )
    // 42704 = undefined_object
    expect(pgCode(error)).toBe("42704")
    expect(message).toContain(
      'unrecognized configuration parameter "channel_binding"',
    )
  })

  test("?sslmode=prefer against a server without TLS connects unencrypted", async () => {
    const s = await session(
      testConfig({ databaseUrl: `${TEST_URL}?sslmode=prefer` }),
    )
    expect(s.ssl).toBe(false)
  })
})
