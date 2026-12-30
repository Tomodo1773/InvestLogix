import { Hono } from "hono"
import { HTTPException } from "hono/http-exception"
import { z } from "zod"
import type { AppEnv } from "../auth/middleware.ts"
import { type Tx, withUserTransaction } from "../db/index.ts"
import {
  listHoldings,
  prefetchQuotes,
  rebuildPosition,
  updateAllHoldingsPl,
  updateHoldingNote,
} from "../services/holding-service.ts"
import { intText, validate } from "../validation.ts"

const listQuery = z.object({ symbol: z.string().optional(), account_id: intText.optional() })
const noteUpdate = z.object({ note: z.string().max(2000).nullish() })

/** 1銘柄を更新し、同じトランザクションで表示用の保有を読み直す。更新対象が無ければ404 */
async function updateThenShow(userId: number, symbol: string, update: (tx: Tx) => Promise<unknown>) {
  const holding = await withUserTransaction(userId, async (tx) =>
    (await update(tx)) ? (await listHoldings(tx, userId, { symbol }))[0] : undefined
  )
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
    // 為替・基準価額はトランザクションの外で先に取る（DB接続を持ったまま外部APIを待たない）
    const quotes = await prefetchQuotes(user_id)
    const holdings = await withUserTransaction(user_id, async (tx) => {
      const { updatedSymbols } = await updateAllHoldingsPl(tx, user_id, quotes)
      return (await listHoldings(tx, user_id)).filter((h) => updatedSymbols.includes(h.symbol))
    })
    return c.json(holdings)
  })
  .post("/:symbol/recalculate", async (c) => {
    const { user_id } = c.get("user")
    const symbol = c.req.param("symbol")
    return c.json(
      await updateThenShow(user_id, symbol, (tx) =>
        rebuildPosition(tx, user_id, symbol, { fallbackToExternal: true })
      )
    )
  })
  // メモ（投資意図）。null でクリアする
  .put("/:symbol/note", validate("json", noteUpdate), async (c) => {
    const { user_id } = c.get("user")
    const symbol = c.req.param("symbol")
    const note = c.req.valid("json").note ?? null
    return c.json(await updateThenShow(user_id, symbol, (tx) => updateHoldingNote(tx, user_id, symbol, note)))
  })
