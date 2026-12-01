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
})

export type Config = {
  databaseUrl: string
  /** Allowlist de esquemas: las tools no tocan nada fuera de estos. */
  schemas: string[]
  statementTimeoutMs: number
  /** Tope de bytes (JSON) de las filas que devuelve una llamada. */
  maxBytes: number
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
  return {
    databaseUrl: env.DATABASE_URL,
    schemas: env.MCP_PG_SCHEMAS,
    statementTimeoutMs: env.MCP_PG_STATEMENT_TIMEOUT_MS,
    maxBytes: env.MCP_PG_MAX_BYTES,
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
