/**
 * 検証環境の子プロセスで、本番の入口が無い操作を行う。environment.ts の nodeCommand から起動する
 * - create-user <username> <email>: 管理者の利用者を登録する（本番は管理者がAPIで行う）
 * - serve <api|mcp> <port>: 127.0.0.1 だけで待ち受ける（本番の src/server.ts は全インターフェースで待ち受ける）
 * 接続先がローカルのDBであることと外部通信の遮断は、先に読み込まれる preload.ts が保証する
 */
import { serve } from "@hono/node-server"
import app from "../app.ts"
import { client } from "../db/index.ts"
import mcpApp from "../mcp/app.ts"
import { createUser } from "../services/user-service.ts"

const [action, ...args] = process.argv.slice(2)

switch (action) {
  case "create-user": {
    const [username, email] = args
    try {
      await createUser({ username, email }, true)
    } finally {
      await client.end()
    }
    break
  }
  case "serve": {
    const [target, port] = args
    const server = serve({
      fetch: (target === "mcp" ? mcpApp : app).fetch,
      port: Number(port),
      hostname: "127.0.0.1",
    })
    process.on("SIGTERM", () => server.close(() => void client.end()))
    break
  }
  default:
    throw new Error(`未知の操作です: ${action}`)
}
