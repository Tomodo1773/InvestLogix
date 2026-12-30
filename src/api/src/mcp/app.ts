/**
 * Streamable HTTPで提供するInvestLogix MCPアプリ
 * - セッションを持たない（stateless）。リクエストごとにサーバーとトランスポートを作り、認証済みの利用者に束縛する
 * - 認証は /mcp の境界で強制する。initialize・tools/list も含め、未認証は401、未登録は403
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
import { Hono } from "hono"
import { HTTPException } from "hono/http-exception"
import { type AppEnv, requireUser } from "../auth/middleware.ts"
import { errorMessage, logger } from "../logger.ts"
import { registerTools } from "./tools.ts"

const mcpApp = new Hono<AppEnv>({ strict: false })

mcpApp.use("/mcp", requireUser)
mcpApp.all("/mcp", async (c) => {
  const server = new McpServer(
    { name: "investlogix", title: "InvestLogix", version: "2.0.0" },
    { instructions: "参照系ツールだけを提供します。金額は特記がなければ日本円です。" }
  )
  registerTools(server, c.get("user"))
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  })
  transport.onerror = (error) => {
    logger.warning("MCPリクエストが拒否されました", { action: "mcp_request", error: errorMessage(error) })
  }
  await server.connect(transport)
  return transport.handleRequest(c.req.raw)
})

mcpApp.notFound((c) => c.json({ detail: "Not Found" }, 404))
mcpApp.onError((err, c) => {
  if (err instanceof HTTPException) return c.json({ detail: err.message }, err.status)
  logger.error("想定外のエラーが発生しました", { action: "mcp_request", error: errorMessage(err) })
  return c.json({ detail: "Internal Server Error" }, 500)
})

export default mcpApp
