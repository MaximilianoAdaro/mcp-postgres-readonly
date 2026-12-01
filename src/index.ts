import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { type Config, configErrorMessage, readConfigFromEnv } from "./config"
import { createDb } from "./db"
import { createServer } from "./server"

// Entry point: MCP over stdio. stdout belongs to the protocol; anything the
// server has to say goes to stderr, and never includes the connection string.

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

// The client closes stdin when it is done: without this, the connection pool
// would keep the process alive until its idle timeout.
process.stdin.on("end", shutdown)
process.on("SIGINT", shutdown)
process.on("SIGTERM", shutdown)

await server.connect(new StdioServerTransport())
console.error(
  `mcp-postgres-readonly ready (schemas: ${config.schemas.join(", ")}; statement timeout: ${config.statementTimeoutMs} ms)`,
)
