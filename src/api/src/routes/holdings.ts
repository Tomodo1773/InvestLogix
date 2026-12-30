import { Hono } from "hono"
import { HTTPException } from "hono/http-exception"
import { z } from "zod"
import type { AppEnv } from "../auth/middleware.ts"
import { withUserTransaction } from "../db/index.ts"
import {
  type HoldingView,
  listHoldings,
  rebuildPosition,
  updateAllHoldingsPl,
  updateHoldingNote,
} from "../services/holding-service.ts"
import { intText, validate } from "../validation.ts"

const listQuery = z.object({ symbol: z.string().optional(), account_id: intText.optional() })
const noteUpdate = z.object({ note: z.string().max(2000).nullish() })

function found(holding: HoldingView | null | undefined, symbol: string): HoldingView {
  if (!holding) throw new HTTPException(404, { message: `Symbol ${symbol} not found in user's holdings` })
  return holding
}

export const holdingsRoute = new Hono<AppEnv>({ strict: false })
  // account_id を省くと全口座合算
  .get("/", validate("query", listQuery), async (c) => {
    const { user_id } = c.get("user")
    const { symbol, account_id } = c.req.valid("query")
    return c.json(
      await withUserTransaction(user_id, (tx) => listHoldings(tx, user_id, { symbol, accountId: account_id }))
    )
  })
  .post("/recalculate-all", async (c) => {
    const { user_id } = c.get("user")
    const { holdings } = await withUserTransaction(user_id, (tx) => updateAllHoldingsPl(tx, user_id))
    return c.json(holdings)
  })
  .post("/:symbol/recalculate", async (c) => {
    const { user_id } = c.get("user")
    const symbol = c.req.param("symbol")
    const holding = await withUserTransaction(user_id, (tx) =>
      rebuildPosition(tx, user_id, symbol, { fallbackToExternal: true })
    )
    return c.json(found(holding, symbol))
  })
  // メモ（投資意図）。null でクリアする
  .put("/:symbol/note", validate("json", noteUpdate), async (c) => {
    const { user_id } = c.get("user")
    const symbol = c.req.param("symbol")
    const note = c.req.valid("json").note ?? null
    const holding = await withUserTransaction(user_id, (tx) => updateHoldingNote(tx, user_id, symbol, note))
    return c.json(found(holding, symbol))
  })
