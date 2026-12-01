import type { Config } from "./config"
import { GuardError } from "./guard"

// What the agent sees when a tool fails. Two rules: the message has to help it
// fix the call (Postgres code and text), and the connection string can never
// appear, neither whole nor in parts.

/** Error whose message was written for the agent and can be shown to it as is. */
export class ToolError extends Error {
  override name = "ToolError"
}

function field(error: object, name: string): string | undefined {
  const value: unknown = Reflect.get(error, name)
  return typeof value === "string" && value !== "" ? value : undefined
}

function redact(text: string, config: Config): string {
  const secrets = new Set<string>([config.databaseUrl])
  try {
    const url = new URL(config.databaseUrl)
    for (const part of [url.password, url.username, url.hostname]) {
      if (part === "") continue
      secrets.add(part)
      secrets.add(decodeURIComponent(part))
    }
  } catch {
    // A URL that `URL` cannot parse is still covered by the pattern below.
  }
  let clean = text
  // Longest to shortest: first the whole URL, then its parts.
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    clean = clean.replaceAll(secret, "[redacted]")
  }
  return clean.replace(/postgres(?:ql)?:\/\/\S+/gi, "[redacted]")
}

export function safeMessage(error: unknown, config: Config): string {
  if (error instanceof ToolError || error instanceof GuardError) {
    return redact(error.message, config)
  }
  if (error instanceof Error && error.name === "PostgresError") {
    // Error returned by the server: syntax, permissions, timeout, read-only.
    const parts = [
      `Postgres error ${field(error, "code") ?? "unknown"}: ${error.message}`,
    ]
    const detail = field(error, "detail")
    const hint = field(error, "hint")
    if (detail) parts.push(`Detail: ${detail}`)
    if (hint) parts.push(`Hint: ${hint}`)
    return redact(parts.join("\n"), config)
  }
  // Anything else comes from the network or the driver, and their messages
  // tend to quote host and port: only the code goes out.
  const code = error instanceof Error ? field(error, "code") : undefined
  return redact(
    `Database unavailable${code ? ` (${code})` : ""}. Check DATABASE_URL, the MCP_PG_SSL settings and that the server is reachable.`,
    config,
  )
}
