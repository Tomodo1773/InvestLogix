import { Hono } from "hono"
import type { AppEnv } from "../auth/middleware.ts"
import { withUserTransaction } from "../db/index.ts"
import {
  createPortfolioHistory,
  getPortfolioHistory,
  getPortfolioSummary,
  updateAndNotify,
} from "../services/portfolio-service.ts"
import { calculateWeeklyPerformance, getTopBottomPerformers } from "../services/weekly-performance.ts"
import { nowJst } from "../utils/datetime.ts"
import { accountIdQuery, validate } from "../validation.ts"

export const portfolioRoute = new Hono<AppEnv>({ strict: false })
  .get("/summary", validate("query", accountIdQuery), async (c) => {
    const { user_id } = c.get("user")
    const { account_id } = c.req.valid("query")
    return c.json(await withUserTransaction(user_id, (tx) => getPortfolioSummary(tx, user_id, account_id)))
  })
  // 現在の状態を履歴に保存し、最新のサマリーを返す
  .post("/summary", async (c) => {
    const { user_id } = c.get("user")
    return c.json(
      await withUserTransaction(user_id, async (tx) => (await createPortfolioHistory(tx, user_id)).summary)
    )
  })
  .get("/history", validate("query", accountIdQuery), async (c) => {
    const { user_id } = c.get("user")
    const { account_id } = c.req.valid("query")
    return c.json(await withUserTransaction(user_id, (tx) => getPortfolioHistory(tx, user_id, account_id)))
  })
  .post("/update-and-notify", async (c) => {
    const { user_id } = c.get("user")
    return c.json(await updateAndNotify(user_id))
  })
  // 画面表示用の週間騰落率（Slack通知はしない）
  .get("/weekly-performance", validate("query", accountIdQuery), async (c) => {
    const { user_id } = c.get("user")
    const { account_id } = c.req.valid("query")
    const performances = await withUserTransaction(user_id, (tx) =>
      calculateWeeklyPerformance(tx, user_id, account_id)
    )
    const { top, bottom } = getTopBottomPerformers(performances)
    return c.json({
      top_performers: top,
      bottom_performers: bottom,
      all_performers: performances,
      timestamp: nowJst(),
    })
  })
