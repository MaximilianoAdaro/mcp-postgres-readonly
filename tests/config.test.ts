import { describe, expect, test } from "bun:test"
import { configErrorMessage, readConfig } from "../src/config"

const URL_OK = "postgresql://lector:clave@127.0.0.1:5432/app"

describe("readConfig", () => {
  test("defaults: esquema public, 5 s de timeout, 256 KiB", () => {
    expect(readConfig({ DATABASE_URL: URL_OK })).toEqual({
      databaseUrl: URL_OK,
      schemas: ["public"],
      statementTimeoutMs: 5000,
      maxBytes: 262_144,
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
})
