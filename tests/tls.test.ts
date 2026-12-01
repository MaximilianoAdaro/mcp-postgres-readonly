import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import postgres from "postgres"
import type { Config } from "../src/config"
import { createDb } from "../src/db"
import { safeMessage } from "../src/errors"
import { pgCode, rejection, TEST_URL, testConfig } from "./helpers"

// Contra `db-test-tls` de compose.yaml: un Postgres que sólo acepta TLS
// (pg_hba sin línea `host`), con un certificado firmado por una CA propia que
// vale para `localhost` y no para `127.0.0.1`. Los certificados los genera el
// contenedor al arrancar (tests/tls/entrypoint.sh) y deja los públicos en
// tests/tls/out.

const PUERTO = process.env.TEST_PG_TLS_PORT || "54330"
const USUARIO = "lector_tls"
const CLAVE = "s3cr3t-tls-p4ss"
const CA = readFileSync("tests/tls/out/ca.crt", "utf8")
const OTRA_CA = readFileSync("tests/tls/out/otra-ca.crt", "utf8")

function url(host: string, query = ""): string {
  return `postgresql://${USUARIO}:${CLAVE}@${host}:${PUERTO}/test${query}`
}

function configTls(host: string, extra: Partial<Config> = {}, query = "") {
  return testConfig({ databaseUrl: url(host, query), ...extra })
}

type Sesion = { ssl: boolean; version: string | null }

// Lo que el propio servidor dice de la conexión por la que se le pregunta.
async function sesion(config: Config): Promise<Sesion> {
  const db = createDb(config)
  try {
    return await db.readOnly(async (tx) => {
      const [fila] = await tx<Sesion[]>`
        select ssl, version from pg_stat_ssl where pid = pg_backend_pid()
      `
      if (!fila) throw new Error("pg_stat_ssl no devolvió la sesión")
      return fila
    })
  } finally {
    await db.close()
  }
}

// El error con el que falla la conexión y el texto que vería el agente.
async function rechazo(
  config: Config,
): Promise<{ error: Error; mensaje: string }> {
  const error = await rejection(sesion(config))
  const mensaje = safeMessage(error, config)
  // Ningún mensaje de este archivo puede filtrar la cadena de conexión.
  expect(mensaje).not.toContain(CLAVE)
  expect(mensaje).not.toContain(USUARIO)
  expect(mensaje).not.toContain(config.databaseUrl)
  expect(mensaje).not.toContain("postgresql://")
  return { error, mensaje }
}

beforeAll(async () => {
  const admin = postgres(
    `postgresql://postgres:postgres@localhost:${PUERTO}/test`,
    { max: 1, ssl: "require", onnotice: () => {} },
  )
  try {
    await admin.unsafe(`
      DROP ROLE IF EXISTS ${USUARIO};
      CREATE ROLE ${USUARIO} LOGIN PASSWORD '${CLAVE}';
    `)
  } finally {
    await admin.end()
  }
})

afterAll(async () => {
  const admin = postgres(
    `postgresql://postgres:postgres@localhost:${PUERTO}/test`,
    { max: 1, ssl: "require", onnotice: () => {} },
  )
  try {
    await admin.unsafe(`DROP ROLE IF EXISTS ${USUARIO}`)
  } finally {
    await admin.end()
  }
})

describe("MCP_PG_SSL=require", () => {
  test("conecta cifrado: pg_stat_ssl lo confirma", async () => {
    const s = await sesion(configTls("localhost", { ssl: "require" }))
    expect(s.ssl).toBe(true)
    expect(s.version).toMatch(/^TLSv1\.[23]$/)
  })

  test("cifra pero no verifica: acepta un certificado que no vale para ese host ni viene de una CA conocida", async () => {
    const s = await sesion(configTls("127.0.0.1", { ssl: "require" }))
    expect(s.ssl).toBe(true)
  })
})

describe("MCP_PG_SSL=verify-full", () => {
  test("con la CA correcta y el hostname del certificado, conecta cifrado", async () => {
    const s = await sesion(
      configTls("localhost", { ssl: "verify-full", sslCa: CA }),
    )
    expect(s.ssl).toBe(true)
  })

  test("un bundle con varias CA sirve si una de ellas firmó al servidor", async () => {
    const s = await sesion(
      configTls("localhost", {
        ssl: "verify-full",
        sslCa: `${OTRA_CA}\n${CA}`,
      }),
    )
    expect(s.ssl).toBe(true)
  })

  test("con otra CA se niega a conectar", async () => {
    const { error, mensaje } = await rechazo(
      configTls("localhost", { ssl: "verify-full", sslCa: OTRA_CA }),
    )
    expect(pgCode(error)).toBe("UNABLE_TO_VERIFY_LEAF_SIGNATURE")
    expect(mensaje).toContain(
      "Database unavailable (UNABLE_TO_VERIFY_LEAF_SIGNATURE)",
    )
    expect(mensaje).toContain("MCP_PG_SSL")
  })

  test("sin MCP_PG_SSL_CA_FILE valida contra las CA del sistema y rechaza una CA privada", async () => {
    const { error } = await rechazo(
      configTls("localhost", { ssl: "verify-full" }),
    )
    expect(pgCode(error)).toBe("UNABLE_TO_VERIFY_LEAF_SIGNATURE")
  })

  test("con la CA correcta pero otro hostname se niega a conectar", async () => {
    const { error, mensaje } = await rechazo(
      configTls("127.0.0.1", { ssl: "verify-full", sslCa: CA }),
    )
    expect(pgCode(error)).toBe("ERR_TLS_CERT_ALTNAME_INVALID")
    expect(mensaje).toContain(
      "Database unavailable (ERR_TLS_CERT_ALTNAME_INVALID)",
    )
  })
})

describe("MCP_PG_SSL=disable", () => {
  test("contra un servidor que exige TLS falla con el error de Postgres, redactado", async () => {
    const { error, mensaje } = await rechazo(
      configTls("localhost", { ssl: "disable" }),
    )
    // 28000 = invalid_authorization_specification: no hay entrada en pg_hba
    // para una conexión sin cifrar.
    expect(pgCode(error)).toBe("28000")
    expect(mensaje).toContain("Postgres error 28000: no pg_hba.conf entry")
    expect(mensaje).toContain("no encryption")
  })
})

describe("MCP_PG_SSL y el sslmode de DATABASE_URL", () => {
  test("MCP_PG_SSL=disable le gana a ?sslmode=require", async () => {
    const { error } = await rechazo(
      configTls("localhost", { ssl: "disable" }, "?sslmode=require"),
    )
    expect(pgCode(error)).toBe("28000")
  })

  test("MCP_PG_SSL=require le gana a ?sslmode=disable", async () => {
    const s = await sesion(
      configTls("localhost", { ssl: "require" }, "?sslmode=disable"),
    )
    expect(s.ssl).toBe(true)
  })

  test("MCP_PG_SSL=verify-full le gana a ?sslmode=require: el hostname equivocado no pasa", async () => {
    const { error } = await rechazo(
      configTls(
        "127.0.0.1",
        { ssl: "verify-full", sslCa: CA },
        "?sslmode=require",
      ),
    )
    expect(pgCode(error)).toBe("ERR_TLS_CERT_ALTNAME_INVALID")
  })

  test("sin MCP_PG_SSL decide la URL: ?sslmode=require sigue conectando cifrado", async () => {
    const s = await sesion(configTls("localhost", {}, "?sslmode=require"))
    expect(s.ssl).toBe(true)
  })

  test("sin MCP_PG_SSL y sin sslmode no hay TLS, como hasta ahora", async () => {
    const { error } = await rechazo(configTls("localhost"))
    expect(pgCode(error)).toBe("28000")
  })
})

// El README describe qué hace postgres.js con una URL sin MCP_PG_SSL. Estos
// tests fijan esa descripción: si una versión nueva del driver cambia, fallan.
describe("sin MCP_PG_SSL: lo que el driver hace con la URL", () => {
  test("?sslmode=verify-full verifica contra las CA públicas: rechaza una CA privada", async () => {
    const { error } = await rechazo(
      configTls("localhost", {}, "?sslmode=verify-full"),
    )
    expect(pgCode(error)).toBe("UNABLE_TO_VERIFY_LEAF_SIGNATURE")
  })

  test("?sslmode=verify-ca también verifica el hostname: no hay modo sólo-cadena", async () => {
    const { error } = await rechazo(
      configTls("localhost", {}, "?sslmode=verify-ca"),
    )
    expect(pgCode(error)).toBe("UNABLE_TO_VERIFY_LEAF_SIGNATURE")
  })

  test("?sslrootcert=<ruta> no se lee: la CA correcta ahí no alcanza", async () => {
    const { error } = await rechazo(
      configTls(
        "localhost",
        {},
        `?sslmode=verify-full&sslrootcert=${process.cwd()}/tests/tls/out/ca.crt`,
      ),
    )
    expect(pgCode(error)).toBe("UNABLE_TO_VERIFY_LEAF_SIGNATURE")
  })

  test("un parámetro que el driver no conoce (channel_binding) viaja al servidor, que lo rechaza", async () => {
    const { error, mensaje } = await rechazo(
      configTls("localhost", {}, "?sslmode=require&channel_binding=require"),
    )
    // 42704 = undefined_object
    expect(pgCode(error)).toBe("42704")
    expect(mensaje).toContain(
      'unrecognized configuration parameter "channel_binding"',
    )
  })

  test("?sslmode=prefer contra un servidor sin TLS conecta sin cifrar", async () => {
    const s = await sesion(
      testConfig({ databaseUrl: `${TEST_URL}?sslmode=prefer` }),
    )
    expect(s.ssl).toBe(false)
  })
})
