import { serve } from "@hono/node-server"
import app from "./app.ts"
import { config } from "./config.ts"
import { client } from "./db/index.ts"

const server = serve({ fetch: app.fetch, port: config.PORT, hostname: "0.0.0.0" }, (info) => {
  console.log(JSON.stringify({ severity: "INFO", message: `listening on ${info.port}` }))
})

// Cloud Runは停止前にSIGTERMを送る。受付を止めてからDB接続を閉じる
process.on("SIGTERM", () => {
  server.close(() => void client.end())
})
