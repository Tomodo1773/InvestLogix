import { Hono } from "hono"
import { HTTPException } from "hono/http-exception"
import { z } from "zod"
import type { AppEnv } from "../auth/middleware.ts"
import { withUserTransaction } from "../db/index.ts"
import { rebuildPosition } from "../services/holding-service.ts"
import { createStockSplit, deleteStockSplit, listStockSplits } from "../services/stock-split-service.ts"
import { intText, jstDateTime, numeric, validate } from "../validation.ts"

const splitCreate = z.object({
  symbol: z.string().min(1).max(15),
  split_date: jstDateTime,
  // 4:1分割なら4.0、1:2併合なら0.5。0以下は調整値の計算が壊れる
  split_ratio: numeric(z.number().positive()),
})

export const stockSplitsRoute = new Hono<AppEnv>({ strict: false })
  .post("/", validate("json", splitCreate), async (c) => {
    const { user_id } = c.get("user")
    const input = c.req.valid("json")
    return c.json(await withUserTransaction(user_id, (tx) => createStockSplit(tx, user_id, input)), 201)
  })
  .get("/", validate("query", z.object({ symbol: z.string().optional() })), async (c) => {
    const { user_id } = c.get("user")
    const { symbol } = c.req.valid("query")
    return c.json(await withUserTransaction(user_id, (tx) => listStockSplits(tx, user_id, symbol)))
  })
  .delete("/:split_id", validate("param", z.object({ split_id: intText })), async (c) => {
    const { user_id } = c.get("user")
    const { split_id } = c.req.valid("param")
    const deleted = await withUserTransaction(user_id, (tx) => deleteStockSplit(tx, user_id, split_id))
    if (!deleted) throw new HTTPException(404, { message: "指定された株式分割情報が見つかりません" })
    return c.body(null, 204)
  })
  .post("/:symbol/recalculate", async (c) => {
    const { user_id } = c.get("user")
    const symbol = c.req.param("symbol")
    await withUserTransaction(user_id, (tx) => rebuildPosition(tx, user_id, symbol))
    return c.body(null, 204)
  })
