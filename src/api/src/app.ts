import { Hono } from "hono"
import { HTTPException } from "hono/http-exception"
import type { ContentfulStatusCode } from "hono/utils/http-status"
import { type AppEnv, requireUser } from "./auth/middleware.ts"
import { logger } from "./logger.ts"
import { accountsRoute } from "./routes/accounts.ts"
import { dividendsRoute } from "./routes/dividends.ts"
import { holdingsRoute } from "./routes/holdings.ts"
import { portfolioRoute } from "./routes/portfolio.ts"
import { stockSplitsRoute } from "./routes/stock-splits.ts"
import { stocksRoute } from "./routes/stocks.ts"
import { symbolsRoute } from "./routes/symbols.ts"
import { transactionsRoute } from "./routes/transactions.ts"
import { usersRoute } from "./routes/users.ts"
import {
  AccountNotFoundError,
  DuplicateStockSplitError,
  InsufficientHoldingQuantityError,
  InvalidRequestError,
  StockNotFoundError,
} from "./services/errors.ts"

const app = new Hono<AppEnv>({ strict: false })

// ルート単位で書き忘れても素通りしないよう、APIの入口でまとめて掛ける
app.use("/api/*", requireUser)

/**
 * ドメインエラーからHTTPレスポンスへの変換をここに集約する
 * detailは画面でそのまま利用者に表示されるため日本語にする（現行FastAPIと同じ形）
 */
function toErrorResponse(err: Error): [ContentfulStatusCode, string] | undefined {
  if (err instanceof HTTPException) return [err.status as ContentfulStatusCode, err.message]
  if (err instanceof StockNotFoundError) return [404, "指定された銘柄は登録されていません"]
  if (err instanceof DuplicateStockSplitError) {
    return [409, "同じ銘柄・同じ分割基準日の株式分割がすでに登録されています"]
  }
  if (err instanceof AccountNotFoundError) return [404, "指定された口座が見つかりません"]
  if (err instanceof InsufficientHoldingQuantityError) return [400, "売却数量が保有数量を超えています"]
  if (err instanceof InvalidRequestError) return [400, err.message]
  return undefined
}

app.notFound((c) => c.json({ detail: "Not Found" }, 404))
app.onError((err, c) => {
  const known = toErrorResponse(err)
  if (known) return c.json({ detail: known[1] }, known[0])
  logger.error("想定外のエラーが発生しました", { action: "request", path: c.req.path, error: String(err) })
  return c.json({ detail: "Internal Server Error" }, 500)
})

const routes = app
  .route("/api/v1/users", usersRoute)
  .route("/api/v1/accounts", accountsRoute)
  .route("/api/v1/stocks", stocksRoute)
  .route("/api/v1/transactions", transactionsRoute)
  .route("/api/v1/holdings", holdingsRoute)
  .route("/api/v1/stock-splits", stockSplitsRoute)
  .route("/api/v1/dividends", dividendsRoute)
  .route("/api/v1/portfolio", portfolioRoute)
  .route("/api/v1/symbols", symbolsRoute)

export type AppType = typeof routes
export default app
