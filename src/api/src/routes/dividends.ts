import { Hono } from "hono"
import { HTTPException } from "hono/http-exception"
import { z } from "zod"
import type { AppEnv } from "../auth/middleware.ts"
import { withUserTransaction } from "../db/index.ts"
import { ensureAccountExists } from "../services/account-service.ts"
import {
  confirmDividendCsvImport,
  createDividend,
  getDividendsBySymbol,
  getMonthlyDividends,
  listDividends,
  previewDividendCsvImport,
} from "../services/dividend-service.ts"
import { intText, jstDateTime, numeric, validate } from "../validation.ts"

const MAX_CSV_BYTES = 1024 * 1024

const dividendItem = z.object({
  symbol: z.string(),
  payment_date: jstDateTime,
  shares_owned: numeric(z.number()),
  total_amount: numeric(z.number()),
})
const dividendCreate = dividendItem.extend({
  account_id: z.number().int(),
  tax: numeric(z.number()).nullable(),
  fee: numeric(z.number()).nullable(),
})
const importConfirm = z.object({
  account_id: z.number().int(),
  dividends: z.array(
    // 省略は0、明示的な null は現行と同じくそのまま保存する（集計ではCOALESCEで0扱い）
    dividendItem.extend({
      tax: numeric(z.number()).nullable().default(0),
      fee: numeric(z.number()).nullable().default(0),
    })
  ),
})
const importPreview = z.object({ file: z.instanceof(File), account_id: intText })

const accountQuery = z.object({ account_id: intText.optional() })
const bySymbolQuery = accountQuery
  .extend({
    year: intText.pipe(z.number().min(2000).max(2100)).optional(),
    month: intText.pipe(z.number().min(1).max(12)).optional(),
  })
  .refine((q) => (q.year === undefined) === (q.month === undefined), {
    message: "year and month must be specified together",
  })

export const dividendsRoute = new Hono<AppEnv>({ strict: false })
  .post("/", validate("json", dividendCreate), async (c) => {
    const { user_id } = c.get("user")
    const input = c.req.valid("json")
    return c.json(await withUserTransaction(user_id, (tx) => createDividend(tx, user_id, input)))
  })
  .get("/", validate("query", accountQuery.extend({ symbol: z.string().optional() })), async (c) => {
    const { user_id } = c.get("user")
    const { symbol, account_id: accountId } = c.req.valid("query")
    return c.json(
      await withUserTransaction(user_id, (tx) => listDividends(tx, user_id, { symbol, accountId }))
    )
  })
  .get("/monthly", validate("query", accountQuery), async (c) => {
    const { user_id } = c.get("user")
    const { account_id } = c.req.valid("query")
    return c.json(await withUserTransaction(user_id, (tx) => getMonthlyDividends(tx, user_id, account_id)))
  })
  .get("/by-symbol", validate("query", bySymbolQuery), async (c) => {
    const { user_id } = c.get("user")
    const { year, month, account_id: accountId } = c.req.valid("query")
    return c.json(
      await withUserTransaction(user_id, (tx) =>
        getDividendsBySymbol(tx, user_id, { year, month, accountId })
      )
    )
  })
  // 配当金CSVをアップロードし、指定口座の既存配当との差分を返す（登録はしない）
  .post("/import/preview", validate("form", importPreview), async (c) => {
    const { user_id } = c.get("user")
    const { file, account_id } = c.req.valid("form")
    return c.json(
      await withUserTransaction(user_id, async (tx) => {
        await ensureAccountExists(tx, user_id, account_id)
        if (file.size > MAX_CSV_BYTES)
          throw new HTTPException(400, { message: "ファイルサイズが1MBを超えています" })
        const content = new Uint8Array(await file.arrayBuffer())
        return previewDividendCsvImport(tx, user_id, account_id, content)
      })
    )
  })
  .post("/import/confirm", validate("json", importConfirm), async (c) => {
    const { user_id } = c.get("user")
    const { account_id, dividends } = c.req.valid("json")
    return c.json(
      await withUserTransaction(user_id, (tx) => confirmDividendCsvImport(tx, user_id, account_id, dividends))
    )
  })
