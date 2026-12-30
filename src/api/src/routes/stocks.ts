import { Hono } from "hono"
import { z } from "zod"
import type { AppEnv } from "../auth/middleware.ts"
import { withUserTransaction } from "../db/index.ts"
import { StockNotFoundError } from "../services/errors.ts"
import { deleteStock, getOrCreateStock, listStocks, refreshStock } from "../services/stock-service.ts"
import { validate } from "../validation.ts"

// 銘柄マスターは利用者に依らない共有データ。トランザクションの閉じ方を他のルートとそろえる
export const stocksRoute = new Hono<AppEnv>({ strict: false })
  // 登録済みならそのまま返す。外部APIで見つからなければ404
  .post("/", validate("json", z.object({ symbol: z.string() })), async (c) => {
    const { symbol } = c.req.valid("json")
    return c.json(await withUserTransaction(c.get("user").user_id, (tx) => getOrCreateStock(tx, symbol)))
  })
  .get("/", validate("query", z.object({ market: z.string().optional() })), async (c) => {
    const { market } = c.req.valid("query")
    return c.json(await withUserTransaction(c.get("user").user_id, (tx) => listStocks(tx, market)))
  })
  .put("/:symbol", async (c) => {
    const symbol = c.req.param("symbol")
    return c.json(await withUserTransaction(c.get("user").user_id, (tx) => refreshStock(tx, symbol)))
  })
  .delete("/:symbol", async (c) => {
    const symbol = c.req.param("symbol")
    const deleted = await withUserTransaction(c.get("user").user_id, (tx) => deleteStock(tx, symbol))
    if (!deleted) throw new StockNotFoundError(`Stock not found: ${symbol}`)
    return c.json(deleted)
  })
