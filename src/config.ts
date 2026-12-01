import { readFileSync } from "node:fs"
import { z } from "zod"

// The only place that reads `process.env` (Biome forbids it in the rest of
// `src/`): a missing or malformed variable stops startup here, with a
// message, and not halfway through an agent call.

const integer = (min: number, max: number, defaultValue: number) =>
  z.coerce.number().int().min(min).max(max).default(defaultValue)

const schema = z.object({
  // Fixed message: Zod's default one does not repeat the value, but a
  // hand-written one makes it clear the URL (with its password) never travels
  // in an error.
  DATABASE_URL: z
    .string({ error: "is required" })
    .regex(/^postgres(ql)?:\/\/\S+$/, {
      error: "must be a postgres:// or postgresql:// connection string",
    }),
  MCP_PG_SCHEMAS: z
    .string()
    .default("public")
    .transform((list) => [
      ...new Set(
        list
          .split(",")
          .map((name) => name.trim())
          .filter((name) => name !== ""),
      ),
    ])
    .refine((names) => names.length > 0, {
      error: "must name at least one schema",
    }),
  MCP_PG_STATEMENT_TIMEOUT_MS: integer(1, 600_000, 5000),
  MCP_PG_MAX_BYTES: integer(1024, 10_485_760, 262_144),
  // No default on purpose: unset, the `sslmode` in DATABASE_URL decides (and
  // without `sslmode` there is no TLS), which is what the server did before
  // this variable existed. A `require` default would break every
  // `postgres://localhost`.
  MCP_PG_SSL: z
    .enum(["disable", "require", "verify-full"], {
      error: "must be disable, require or verify-full",
    })
    .optional(),
  // Read here and not on connect: a mistyped path stops startup, not the
  // agent's first call. The message repeats neither the path nor the reason.
  MCP_PG_SSL_CA_FILE: z
    .string()
    .transform((path, ctx) => {
      try {
        return readFileSync(path, "utf8")
      } catch {
        ctx.addIssue({
          code: "custom",
          message: "cannot be read: check the path and its permissions",
        })
        return z.NEVER
      }
    })
    .optional(),
  MCP_PG_POOL_MAX: integer(1, 100, 4),
  MCP_PG_CONNECT_TIMEOUT_S: integer(1, 300, 10),
})

export type SslMode = "disable" | "require" | "verify-full"

export type Config = {
  databaseUrl: string
  /** Schema allowlist: the tools touch nothing outside these. */
  schemas: string[]
  statementTimeoutMs: number
  /** Byte cap (JSON) on the rows one call returns. */
  maxBytes: number
  /** `undefined`: the `sslmode` in `databaseUrl` decides, as the driver does. */
  ssl: SslMode | undefined
  /** PEM content of `MCP_PG_SSL_CA_FILE`; only with `ssl: "verify-full"`. */
  sslCa: string | undefined
  /** Simultaneous connections the server opens to Postgres, at most. */
  poolMax: number
  connectTimeoutS: number
}

// An exported empty variable (`MCP_PG_SCHEMAS=`) counts as unset: otherwise it
// wins over the default and Zod rejects it with an error that does not say
// what happened.
function withoutEmpty(environment: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(environment).filter(
      (pair): pair is [string, string] =>
        pair[1] !== undefined && pair[1] !== "",
    ),
  )
}

export function readConfig(environment: NodeJS.ProcessEnv): Config {
  const env = schema.parse(withoutEmpty(environment))
  // A CA that will not be used is a verification the operator believes they
  // have and do not: better not to start.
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

// What gets printed if the configuration does not validate: the variable's
// name and what was expected, never the value received.
export function configErrorMessage(error: unknown): string {
  if (error instanceof z.ZodError) {
    const lines = error.issues.map(
      (issue) => `  ${issue.path.join(".")}: ${issue.message}`,
    )
    return `Invalid configuration:\n${lines.join("\n")}`
  }
  return "Invalid configuration."
}
