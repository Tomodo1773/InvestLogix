import { serve } from "@hono/node-server"
import app from "./app.ts"
import { config } from "./config.ts"
import { client } from "./db/index.ts"
import { logger } from "./logger.ts"
import mcpApp from "./mcp/app.ts"

const target = config.APP_TARGET === "mcp" ? mcpApp : app
const server = serve({ fetch: target.fetch, port: config.PORT, hostname: "0.0.0.0" }, (info) => {
  logger.info(`${config.APP_TARGET} listening on ${info.port}`)
})

// Cloud Runは停止前にSIGTERMを送る。受付を止めてからDB接続を閉じる
process.on("SIGTERM", () => {
  server.close(() => void client.end())
})
