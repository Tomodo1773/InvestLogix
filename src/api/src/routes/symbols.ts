import { Hono } from "hono"
import { z } from "zod"
import type { AppEnv } from "../auth/middleware.ts"
import { db } from "../db/index.ts"
import { getPriceHistory, PRICE_INTERVALS } from "../services/price-history-service.ts"
import { intText, validate } from "../validation.ts"

const priceHistoryQuery = z.object({
  interval: z.enum(PRICE_INTERVALS).default("daily"),
  // 月足は60件まで（サービスで400にする）
  limit: intText.pipe(z.number().min(1).max(500)).default(80),
})

// 銘柄マスタと外部APIだけを読み、利用者のデータには触れない
export const symbolsRoute = new Hono<AppEnv>({ strict: false }).get(
  "/:symbol/price-history",
  validate("query", priceHistoryQuery),
  async (c) => {
    const { interval, limit } = c.req.valid("query")
    return c.json(await getPriceHistory(db, c.req.param("symbol"), interval, limit))
  }
)
