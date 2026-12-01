import { describe, expect, test } from "bun:test"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { configErrorMessage, readConfig } from "../src/config"

const URL_OK = "postgresql://reader:passw0rd@127.0.0.1:5432/app"

describe("readConfig", () => {
  test("defaults: public schema, 5 s timeout, 256 KiB, pool of 4, 10 s to connect, TLS as the URL says", () => {
    expect(readConfig({ DATABASE_URL: URL_OK })).toStrictEqual({
      databaseUrl: URL_OK,
      schemas: ["public"],
      statementTimeoutMs: 5000,
      maxBytes: 262_144,
      ssl: undefined,
      sslCa: undefined,
      poolMax: 4,
      connectTimeoutS: 10,
    })
  })

  test("MCP_PG_SCHEMAS is a comma-separated list", () => {
    const config = readConfig({
      DATABASE_URL: URL_OK,
      MCP_PG_SCHEMAS: " shop , analytics,shop ",
    })
    expect(config.schemas).toEqual(["shop", "analytics"])
  })

  test("an empty variable counts as unset", () => {
    const config = readConfig({
      DATABASE_URL: URL_OK,
      MCP_PG_SCHEMAS: "",
      MCP_PG_STATEMENT_TIMEOUT_MS: "",
    })
    expect(config.schemas).toEqual(["public"])
    expect(config.statementTimeoutMs).toBe(5000)
  })

  test("without DATABASE_URL it does not start", () => {
    expect(() => readConfig({})).toThrow()
  })

  test("rejects out-of-range numbers", () => {
    for (const extra of [
      { MCP_PG_STATEMENT_TIMEOUT_MS: "0" },
      { MCP_PG_STATEMENT_TIMEOUT_MS: "abc" },
      { MCP_PG_MAX_BYTES: "-1" },
      { MCP_PG_SCHEMAS: " , " },
      { MCP_PG_POOL_MAX: "0" },
      { MCP_PG_POOL_MAX: "2.5" },
      { MCP_PG_CONNECT_TIMEOUT_S: "0" },
      { MCP_PG_CONNECT_TIMEOUT_S: "soon" },
    ]) {
      expect(() => readConfig({ DATABASE_URL: URL_OK, ...extra })).toThrow()
    }
  })

  test("the error for an invalid DATABASE_URL does not repeat its value", () => {
    let message = ""
    try {
      readConfig({ DATABASE_URL: "mysql://root:hunter2@db/app" })
    } catch (error) {
      message = configErrorMessage(error)
    }
    expect(message).toContain("DATABASE_URL")
    expect(message).not.toContain("hunter2")
    expect(message).not.toContain("mysql://")
  })

  test("MCP_PG_POOL_MAX and MCP_PG_CONNECT_TIMEOUT_S are read as integers", () => {
    const config = readConfig({
      DATABASE_URL: URL_OK,
      MCP_PG_POOL_MAX: "12",
      MCP_PG_CONNECT_TIMEOUT_S: "3",
    })
    expect(config.poolMax).toBe(12)
    expect(config.connectTimeoutS).toBe(3)
  })
})

describe("readConfig: TLS", () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-pg-config-"))
  const caFile = join(dir, "ca.pem")
  const PEM =
    "-----BEGIN CERTIFICATE-----\nZmFsc28=\n-----END CERTIFICATE-----\n"
  writeFileSync(caFile, PEM)

  test("MCP_PG_SSL accepts disable, require and verify-full", () => {
    for (const mode of ["disable", "require", "verify-full"] as const) {
      const config = readConfig({ DATABASE_URL: URL_OK, MCP_PG_SSL: mode })
      expect(config.ssl).toBe(mode)
    }
  })

  test("MCP_PG_SSL rejects any other mode and the error names the variable", () => {
    for (const mode of ["prefer", "verify-ca", "true", "REQUIRE"]) {
      let message = ""
      try {
        readConfig({ DATABASE_URL: URL_OK, MCP_PG_SSL: mode })
      } catch (error) {
        message = configErrorMessage(error)
      }
      expect(message).toContain(
        "MCP_PG_SSL: must be disable, require or verify-full",
      )
    }
  })

  test("MCP_PG_SSL_CA_FILE brings the PEM content of the file", () => {
    const config = readConfig({
      DATABASE_URL: URL_OK,
      MCP_PG_SSL: "verify-full",
      MCP_PG_SSL_CA_FILE: caFile,
    })
    expect(config.sslCa).toBe(PEM)
  })

  test("an MCP_PG_SSL_CA_FILE that cannot be read stops startup naming the variable, never the URL", () => {
    for (const path of [join(dir, "does-not-exist.pem"), dir]) {
      let message = ""
      try {
        readConfig({
          DATABASE_URL: URL_OK,
          MCP_PG_SSL: "verify-full",
          MCP_PG_SSL_CA_FILE: path,
        })
      } catch (error) {
        message = configErrorMessage(error)
      }
      expect(message).toContain("MCP_PG_SSL_CA_FILE: cannot be read")
      expect(message).not.toContain("passw0rd")
      expect(message).not.toContain("postgresql://")
      expect(message).not.toContain("127.0.0.1")
    }
  })

  test("MCP_PG_SSL_CA_FILE without MCP_PG_SSL=verify-full does not start: the CA would go unused", () => {
    for (const extra of [
      {},
      { MCP_PG_SSL: "require" },
      { MCP_PG_SSL: "disable" },
    ]) {
      let message = ""
      try {
        readConfig({
          DATABASE_URL: URL_OK,
          MCP_PG_SSL_CA_FILE: caFile,
          ...extra,
        })
      } catch (error) {
        message = configErrorMessage(error)
      }
      expect(message).toContain(
        "MCP_PG_SSL_CA_FILE: only applies with MCP_PG_SSL=verify-full",
      )
    }
  })
})
