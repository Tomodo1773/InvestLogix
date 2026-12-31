import { Hono } from "hono"
import { HTTPException } from "hono/http-exception"
import { z } from "zod"
import type { AppEnv } from "../auth/middleware.ts"
import { withUserTransaction } from "../db/index.ts"
import { accountType } from "../db/schema.ts"
import { ensureAccountExists } from "../services/account-service.ts"
import {
  confirmCsvImport,
  createTransaction,
  getMonthlySummary,
  getYearlySummary,
  listTransactions,
  listTransactionsWithPl,
  parseCsvWithRates,
  previewCsvImport,
} from "../services/transaction-service.ts"
import { accountIdQuery, intText, jstDateTime, numeric, validate } from "../validation.ts"

const MAX_CSV_BYTES = 1024 * 1024

const transactionItem = z.object({
  symbol: z.string(),
  transaction_type: z.enum(["buy", "sell"]),
  quantity: numeric(z.number().positive()),
  price: numeric(z.number().positive()),
  usd_price: numeric(z.number().positive()).nullish(),
  account_type: z.enum(accountType.enumValues),
  fee: numeric(z.number().nonnegative()),
  tax: numeric(z.number().nonnegative()),
  transaction_date: jstDateTime,
  settlement_date: z.iso.date().nullish(),
})
const transactionCreate = transactionItem.extend({ account_id: z.number().int() })
const importConfirm = z.object({ account_id: z.number().int(), transactions: z.array(transactionItem) })
const importPreview = z.object({ file: z.instanceof(File), account_id: intText })

const listQuery = z.object({
  symbol: z.string().optional(),
  account_id: intText.optional(),
  // 買付に含み損益を添える（symbolと併用）
  include_unrealized_pl: z.stringbool().default(false),
})

type TransactionListItem = Awaited<ReturnType<typeof listTransactions>>[number] &
  Partial<
    Pick<
      Awaited<ReturnType<typeof listTransactionsWithPl>>[number],
      "unrealized_pl" | "unrealized_pl_percentage"
    >
  >

export const transactionsRoute = new Hono<AppEnv>({ strict: false })
  // 口座・銘柄が無ければ404、売却数量が足りなければ400（app.tsで変換する）
  .post("/", validate("json", transactionCreate), async (c) => {
    const { user_id } = c.get("user")
    const input = c.req.valid("json")
    return c.json(await withUserTransaction(user_id, (tx) => createTransaction(tx, user_id, input)))
  })
  .get("/", validate("query", listQuery), async (c) => {
    const { user_id } = c.get("user")
    const { symbol, account_id: accountId, include_unrealized_pl } = c.req.valid("query")
    // 含み損益は include_unrealized_pl のときだけ付く。RPCの型で両方の形を表せるよう省略可能として返す
    const rows: TransactionListItem[] = await withUserTransaction(user_id, (tx) =>
      include_unrealized_pl && symbol
        ? listTransactionsWithPl(tx, user_id, symbol, accountId)
        : listTransactions(tx, user_id, { symbol, accountId })
    )
    return c.json(rows)
  })
  .get("/monthly-summary", validate("query", z.object({ account_id: intText.optional() })), async (c) => {
    const { user_id } = c.get("user")
    const { account_id } = c.req.valid("query")
    return c.json(await withUserTransaction(user_id, (tx) => getMonthlySummary(tx, user_id, account_id)))
  })
  .get("/yearly-summary", validate("query", accountIdQuery), async (c) => {
    const { user_id } = c.get("user")
    const { account_id } = c.req.valid("query")
    return c.json(await withUserTransaction(user_id, (tx) => getYearlySummary(tx, user_id, account_id)))
  })
  // CSVをアップロードし、指定口座の既存取引との差分を返す（登録はしない）
  .post("/import/preview", validate("form", importPreview), async (c) => {
    const { user_id } = c.get("user")
    const { file, account_id } = c.req.valid("form")
    await withUserTransaction(user_id, (tx) => ensureAccountExists(tx, user_id, account_id))
    if (file.size > MAX_CSV_BYTES)
      throw new HTTPException(400, { message: "ファイルサイズが1MBを超えています" })

    const csv = await parseCsvWithRates(new Uint8Array(await file.arrayBuffer()))
    return c.json(await withUserTransaction(user_id, (tx) => previewCsvImport(tx, user_id, account_id, csv)))
  })
  .post("/import/confirm", validate("json", importConfirm), async (c) => {
    const { user_id } = c.get("user")
    const { account_id, transactions } = c.req.valid("json")
    return c.json(
      await withUserTransaction(user_id, (tx) => confirmCsvImport(tx, user_id, account_id, transactions))
    )
  })
