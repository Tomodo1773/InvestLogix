import { Hono } from "hono"
import { z } from "zod"
import type { AppEnv } from "../auth/middleware.ts"
import { withUserTransaction } from "../db/index.ts"
import { getNisaSummary, listAccounts } from "../services/account-service.ts"
import { nowJst } from "../utils/datetime.ts"
import { intText, validate } from "../validation.ts"

const nisaSummaryQuery = z.object({ year: intText.pipe(z.number().min(2000).max(2100)).optional() })

export const accountsRoute = new Hono<AppEnv>({ strict: false })
  .get("/", async (c) => {
    const { user_id } = c.get("user")
    return c.json(await withUserTransaction(user_id, (tx) => listAccounts(tx, user_id)))
  })
  // 年を省くとJSTの今年
  .get("/nisa-summary", validate("query", nisaSummaryQuery), async (c) => {
    const { user_id } = c.get("user")
    const year = c.req.valid("query").year ?? Number(nowJst().slice(0, 4))
    return c.json(await withUserTransaction(user_id, (tx) => getNisaSummary(tx, user_id, year)))
  })
