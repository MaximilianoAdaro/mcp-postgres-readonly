import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { type Config, configErrorMessage, readConfigFromEnv } from "./config"
import { createDb } from "./db"
import { createServer } from "./server"

// Punto de entrada: MCP por stdio. stdout es del protocolo; todo lo que el
// server tenga para decir va a stderr, y nunca incluye la cadena de conexión.

function loadConfig(): Config {
  try {
    return readConfigFromEnv()
  } catch (error) {
    console.error(configErrorMessage(error))
    process.exit(1)
  }
}

const config = loadConfig()
const db = createDb(config)
const server = createServer(db, config)

let closing = false
async function shutdown(): Promise<void> {
  if (closing) return
  closing = true
  await server.close().catch(() => {})
  await db.close().catch(() => {})
  process.exit(0)
}

// El cliente cierra stdin cuando termina: sin esto, el pool de conexiones
// mantendría vivo el proceso hasta su idle timeout.
process.stdin.on("end", shutdown)
process.on("SIGINT", shutdown)
process.on("SIGTERM", shutdown)

await server.connect(new StdioServerTransport())
console.error(
  `mcp-postgres-readonly ready (schemas: ${config.schemas.join(", ")}; statement timeout: ${config.statementTimeoutMs} ms)`,
)
