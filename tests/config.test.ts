import { describe, expect, test } from "bun:test"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { configErrorMessage, readConfig } from "../src/config"

const URL_OK = "postgresql://lector:clave@127.0.0.1:5432/app"

describe("readConfig", () => {
  test("defaults: esquema public, 5 s de timeout, 256 KiB, pool de 4, 10 s para conectar, TLS según la URL", () => {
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

  test("MCP_PG_SCHEMAS es una lista separada por comas", () => {
    const config = readConfig({
      DATABASE_URL: URL_OK,
      MCP_PG_SCHEMAS: " shop , analytics,shop ",
    })
    expect(config.schemas).toEqual(["shop", "analytics"])
  })

  test("una variable vacía cuenta como ausente", () => {
    const config = readConfig({
      DATABASE_URL: URL_OK,
      MCP_PG_SCHEMAS: "",
      MCP_PG_STATEMENT_TIMEOUT_MS: "",
    })
    expect(config.schemas).toEqual(["public"])
    expect(config.statementTimeoutMs).toBe(5000)
  })

  test("sin DATABASE_URL no arranca", () => {
    expect(() => readConfig({})).toThrow()
  })

  test("rechaza números fuera de rango", () => {
    for (const extra of [
      { MCP_PG_STATEMENT_TIMEOUT_MS: "0" },
      { MCP_PG_STATEMENT_TIMEOUT_MS: "abc" },
      { MCP_PG_MAX_BYTES: "-1" },
      { MCP_PG_SCHEMAS: " , " },
      { MCP_PG_POOL_MAX: "0" },
      { MCP_PG_POOL_MAX: "2.5" },
      { MCP_PG_CONNECT_TIMEOUT_S: "0" },
      { MCP_PG_CONNECT_TIMEOUT_S: "pronto" },
    ]) {
      expect(() => readConfig({ DATABASE_URL: URL_OK, ...extra })).toThrow()
    }
  })

  test("el error de una DATABASE_URL inválida no repite su valor", () => {
    let mensaje = ""
    try {
      readConfig({ DATABASE_URL: "mysql://root:hunter2@db/app" })
    } catch (error) {
      mensaje = configErrorMessage(error)
    }
    expect(mensaje).toContain("DATABASE_URL")
    expect(mensaje).not.toContain("hunter2")
    expect(mensaje).not.toContain("mysql://")
  })

  test("MCP_PG_POOL_MAX y MCP_PG_CONNECT_TIMEOUT_S se leen como enteros", () => {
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
  const carpeta = mkdtempSync(join(tmpdir(), "mcp-pg-config-"))
  const caFile = join(carpeta, "ca.pem")
  const PEM =
    "-----BEGIN CERTIFICATE-----\nZmFsc28=\n-----END CERTIFICATE-----\n"
  writeFileSync(caFile, PEM)

  test("MCP_PG_SSL acepta disable, require y verify-full", () => {
    for (const modo of ["disable", "require", "verify-full"] as const) {
      const config = readConfig({ DATABASE_URL: URL_OK, MCP_PG_SSL: modo })
      expect(config.ssl).toBe(modo)
    }
  })

  test("MCP_PG_SSL rechaza cualquier otro modo y el error nombra la variable", () => {
    for (const modo of ["prefer", "verify-ca", "true", "REQUIRE"]) {
      let mensaje = ""
      try {
        readConfig({ DATABASE_URL: URL_OK, MCP_PG_SSL: modo })
      } catch (error) {
        mensaje = configErrorMessage(error)
      }
      expect(mensaje).toContain(
        "MCP_PG_SSL: must be disable, require or verify-full",
      )
    }
  })

  test("MCP_PG_SSL_CA_FILE trae el contenido PEM del archivo", () => {
    const config = readConfig({
      DATABASE_URL: URL_OK,
      MCP_PG_SSL: "verify-full",
      MCP_PG_SSL_CA_FILE: caFile,
    })
    expect(config.sslCa).toBe(PEM)
  })

  test("un MCP_PG_SSL_CA_FILE que no se puede leer corta el arranque nombrando la variable, nunca la URL", () => {
    for (const ruta of [join(carpeta, "no-existe.pem"), carpeta]) {
      let mensaje = ""
      try {
        readConfig({
          DATABASE_URL: URL_OK,
          MCP_PG_SSL: "verify-full",
          MCP_PG_SSL_CA_FILE: ruta,
        })
      } catch (error) {
        mensaje = configErrorMessage(error)
      }
      expect(mensaje).toContain("MCP_PG_SSL_CA_FILE: cannot be read")
      expect(mensaje).not.toContain("clave")
      expect(mensaje).not.toContain("postgresql://")
      expect(mensaje).not.toContain("127.0.0.1")
    }
  })

  test("MCP_PG_SSL_CA_FILE sin MCP_PG_SSL=verify-full no arranca: la CA quedaría sin usar", () => {
    for (const extra of [
      {},
      { MCP_PG_SSL: "require" },
      { MCP_PG_SSL: "disable" },
    ]) {
      let mensaje = ""
      try {
        readConfig({
          DATABASE_URL: URL_OK,
          MCP_PG_SSL_CA_FILE: caFile,
          ...extra,
        })
      } catch (error) {
        mensaje = configErrorMessage(error)
      }
      expect(mensaje).toContain(
        "MCP_PG_SSL_CA_FILE: only applies with MCP_PG_SSL=verify-full",
      )
    }
  })
})
