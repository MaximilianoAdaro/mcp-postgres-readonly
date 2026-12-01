import type { Config } from "./config"
import { GuardError } from "./guard"

// Lo que ve el agente cuando una tool falla. Dos reglas: el mensaje tiene que
// servirle para corregir la llamada (código y texto de Postgres), y la cadena
// de conexión no puede aparecer nunca, ni entera ni por partes.

/** Error cuyo mensaje se escribió para el agente y se le puede mostrar tal cual. */
export class ToolError extends Error {
  override name = "ToolError"
}

function campo(error: object, nombre: string): string | undefined {
  const valor: unknown = Reflect.get(error, nombre)
  return typeof valor === "string" && valor !== "" ? valor : undefined
}

function redact(texto: string, config: Config): string {
  const secretos = new Set<string>([config.databaseUrl])
  try {
    const url = new URL(config.databaseUrl)
    for (const parte of [url.password, url.username, url.hostname]) {
      if (parte === "") continue
      secretos.add(parte)
      secretos.add(decodeURIComponent(parte))
    }
  } catch {
    // Una URL que `URL` no entiende igual queda cubierta por el patrón de abajo.
  }
  let limpio = texto
  // De la más larga a la más corta: primero la URL entera, después sus partes.
  for (const secreto of [...secretos].sort((a, b) => b.length - a.length)) {
    limpio = limpio.replaceAll(secreto, "[redacted]")
  }
  return limpio.replace(/postgres(?:ql)?:\/\/\S+/gi, "[redacted]")
}

export function safeMessage(error: unknown, config: Config): string {
  if (error instanceof ToolError || error instanceof GuardError) {
    return redact(error.message, config)
  }
  if (error instanceof Error && error.name === "PostgresError") {
    // Error que devolvió el servidor: sintaxis, permisos, timeout, read-only.
    const partes = [
      `Postgres error ${campo(error, "code") ?? "unknown"}: ${error.message}`,
    ]
    const detalle = campo(error, "detail")
    const pista = campo(error, "hint")
    if (detalle) partes.push(`Detail: ${detalle}`)
    if (pista) partes.push(`Hint: ${pista}`)
    return redact(partes.join("\n"), config)
  }
  // Cualquier otra cosa es de red o del driver, y sus mensajes suelen citar
  // host y puerto: sólo sale el código.
  const codigo = error instanceof Error ? campo(error, "code") : undefined
  return redact(
    `Database unavailable${codigo ? ` (${codigo})` : ""}. Check DATABASE_URL, the MCP_PG_SSL settings and that the server is reachable.`,
    config,
  )
}
