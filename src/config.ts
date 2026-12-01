import { readFileSync } from "node:fs"
import { z } from "zod"

// El único lugar que lee `process.env` (Biome lo prohíbe en el resto de
// `src/`): una variable que falta o viene mal corta el arranque acá, con un
// mensaje, y no a mitad de una llamada del agente.

const entero = (minimo: number, maximo: number, porDefecto: number) =>
  z.coerce.number().int().min(minimo).max(maximo).default(porDefecto)

const esquema = z.object({
  // Mensaje fijo: el de Zod por defecto no repite el valor, pero uno escrito
  // a mano deja claro que la URL (con su contraseña) nunca viaja en un error.
  DATABASE_URL: z
    .string({ error: "is required" })
    .regex(/^postgres(ql)?:\/\/\S+$/, {
      error: "must be a postgres:// or postgresql:// connection string",
    }),
  MCP_PG_SCHEMAS: z
    .string()
    .default("public")
    .transform((lista) => [
      ...new Set(
        lista
          .split(",")
          .map((nombre) => nombre.trim())
          .filter((nombre) => nombre !== ""),
      ),
    ])
    .refine((nombres) => nombres.length > 0, {
      error: "must name at least one schema",
    }),
  MCP_PG_STATEMENT_TIMEOUT_MS: entero(1, 600_000, 5000),
  MCP_PG_MAX_BYTES: entero(1024, 10_485_760, 262_144),
  // Sin default a propósito: ausente, decide el `sslmode` de DATABASE_URL (y
  // sin `sslmode` no hay TLS), que es lo que el server hacía antes de tener
  // esta variable. Un default `require` rompería todo `postgres://localhost`.
  MCP_PG_SSL: z
    .enum(["disable", "require", "verify-full"], {
      error: "must be disable, require or verify-full",
    })
    .optional(),
  // Se lee acá y no al conectar: una ruta mal escrita corta el arranque, no la
  // primera llamada del agente. El mensaje no repite la ruta ni el motivo.
  MCP_PG_SSL_CA_FILE: z
    .string()
    .transform((ruta, ctx) => {
      try {
        return readFileSync(ruta, "utf8")
      } catch {
        ctx.addIssue({
          code: "custom",
          message: "cannot be read: check the path and its permissions",
        })
        return z.NEVER
      }
    })
    .optional(),
  MCP_PG_POOL_MAX: entero(1, 100, 4),
  MCP_PG_CONNECT_TIMEOUT_S: entero(1, 300, 10),
})

export type SslMode = "disable" | "require" | "verify-full"

export type Config = {
  databaseUrl: string
  /** Allowlist de esquemas: las tools no tocan nada fuera de estos. */
  schemas: string[]
  statementTimeoutMs: number
  /** Tope de bytes (JSON) de las filas que devuelve una llamada. */
  maxBytes: number
  /** `undefined`: decide el `sslmode` de `databaseUrl`, como hace el driver. */
  ssl: SslMode | undefined
  /** Contenido PEM de `MCP_PG_SSL_CA_FILE`; sólo con `ssl: "verify-full"`. */
  sslCa: string | undefined
  /** Conexiones simultáneas que el server le abre a Postgres, como mucho. */
  poolMax: number
  connectTimeoutS: number
}

// Una variable exportada vacía (`MCP_PG_SCHEMAS=`) cuenta como ausente: si no,
// le gana al default y Zod la rechaza con un error que no dice qué pasó.
function sinVacias(entorno: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(entorno).filter(
      (par): par is [string, string] => par[1] !== undefined && par[1] !== "",
    ),
  )
}

export function readConfig(entorno: NodeJS.ProcessEnv): Config {
  const env = esquema.parse(sinVacias(entorno))
  // Una CA que no se va a usar es una verificación que el operador cree tener
  // y no tiene: mejor no arrancar.
  if (
    env.MCP_PG_SSL_CA_FILE !== undefined &&
    env.MCP_PG_SSL !== "verify-full"
  ) {
    throw new z.ZodError([
      {
        code: "custom",
        path: ["MCP_PG_SSL_CA_FILE"],
        message: "only applies with MCP_PG_SSL=verify-full",
      },
    ])
  }
  return {
    databaseUrl: env.DATABASE_URL,
    schemas: env.MCP_PG_SCHEMAS,
    statementTimeoutMs: env.MCP_PG_STATEMENT_TIMEOUT_MS,
    maxBytes: env.MCP_PG_MAX_BYTES,
    ssl: env.MCP_PG_SSL,
    sslCa: env.MCP_PG_SSL_CA_FILE,
    poolMax: env.MCP_PG_POOL_MAX,
    connectTimeoutS: env.MCP_PG_CONNECT_TIMEOUT_S,
  }
}

export function readConfigFromEnv(): Config {
  return readConfig(process.env)
}

// Lo que se imprime si la configuración no valida: nombre de la variable y
// qué se esperaba, nunca el valor recibido.
export function configErrorMessage(error: unknown): string {
  if (error instanceof z.ZodError) {
    const lineas = error.issues.map(
      (issue) => `  ${issue.path.join(".")}: ${issue.message}`,
    )
    return `Invalid configuration:\n${lineas.join("\n")}`
  }
  return "Invalid configuration."
}
