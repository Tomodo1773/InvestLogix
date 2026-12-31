/** 取引（transactions）の登録・一覧・集計と、SBI証券CSVからの取込 */
import { and, desc, eq, sql } from "drizzle-orm"
import type { Executor, Tx } from "../db/index.ts"
import { accounts, stocks, transactions } from "../db/schema.ts"
import { errorMessage, logger } from "../logger.ts"
import { epochMicros } from "../utils/datetime.ts"
import { jstYearMonth } from "../utils/query.ts"
import { compareText } from "../utils/text.ts"
import { ensureAccountExists } from "./account-service.ts"
import { fetchUsdjpyDailyRates } from "./alphavantage.ts"
import { applyUsdjpyRates, detectNewTransactions, parseCsvContent } from "./csv-import.ts"
import { InsufficientHoldingQuantityError, StockNotFoundError } from "./errors.ts"
import { acquireSymbolLock, listHoldings, rebuildPosition } from "./holding-service.ts"
import { getOrCreateStock } from "./stock-service.ts"

type Transaction = typeof transactions.$inferSelect
type AccountType = Transaction["account_type"]

/** 登録する取引。口座IDは利用者の口座であることをサービスで確かめる */
export type TransactionInput = Pick<
  typeof transactions.$inferInsert,
  "account_id" | "symbol" | "transaction_type" | "quantity" | "price" | "account_type" | "fee" | "tax"
> & { usd_price?: number | null; transaction_date: string; settlement_date?: string | null }

// 集計結果のキー（画面が使う英語名）
const PURCHASE_KEYS: Record<AccountType, string> = {
  ジュニアNISA: "juniorNISA",
  旧NISA: "oldNISA",
  "NISA(つみたて投資枠)": "NISAAccumulation",
  "NISA(成長投資枠)": "NISAGrowth",
  特定: "specific",
}

const emptyPurchase = () =>
  Object.fromEntries(Object.values(PURCHASE_KEYS).map((key) => [key, 0])) as Record<string, number>

/**
 * 取引を登録し、分割調整と時系列リプレイで実現損益と保有情報を作り直す
 * - 口座が無ければ AccountNotFoundError、銘柄が無ければ StockNotFoundError
 * - 売却数量が足りなければ InsufficientHoldingQuantityError（呼び出し元のトランザクションごと取り消す）
 */
export async function createTransaction(tx: Tx, userId: number, input: TransactionInput) {
  const account = await ensureAccountExists(tx, userId, input.account_id)
  await getOrCreateStock(tx, input.symbol)
  await acquireSymbolLock(tx, userId, input.symbol)

  const [{ transaction_id }] = await tx
    .insert(transactions)
    .values({ ...input, user_id: userId })
    .returning({ transaction_id: transactions.transaction_id })
  await rebuildPosition(tx, userId, input.symbol, { fallbackToExternal: true })

  // 分割の調整値と実現損益は作り直しで書き込まれるため、読み直して返す
  const [created] = await tx
    .select()
    .from(transactions)
    .where(and(eq(transactions.user_id, userId), eq(transactions.transaction_id, transaction_id)))
  logger.info("Transactionに登録しました", {
    action: "create",
    user_id: userId,
    account_id: input.account_id,
    symbol: input.symbol,
    type: input.transaction_type,
    transaction_id,
  })
  return { ...created, account_name: account.name }
}

/** 取引履歴（約定日の新しい順）。銘柄名と口座名を添える */
export async function listTransactions(
  tx: Executor,
  userId: number,
  { symbol, accountId, limit }: { symbol?: string; accountId?: number; limit?: number } = {}
) {
  if (accountId !== undefined) await ensureAccountExists(tx, userId, accountId)
  const query = tx
    .select({ transaction: transactions, stock_name: stocks.name, account_name: accounts.name })
    .from(transactions)
    .innerJoin(stocks, eq(transactions.symbol, stocks.symbol))
    .innerJoin(accounts, eq(transactions.account_id, accounts.account_id))
    .where(
      and(
        eq(transactions.user_id, userId),
        symbol ? eq(transactions.symbol, symbol) : undefined,
        accountId === undefined ? undefined : eq(transactions.account_id, accountId)
      )
    )
    .orderBy(desc(transactions.transaction_date), desc(transactions.transaction_id))
    .$dynamic()
  if (limit !== undefined) query.limit(limit)
  const rows = await query
  return rows.map(({ transaction, ...names }) => ({ ...transaction, ...names }))
}

/**
 * 1銘柄の取引履歴に、買付ごとの含み損益を添える（売却は null）
 * - 現在値は保有情報から取る。取れなければ買付も null
 */
export async function listTransactionsWithPl(
  tx: Executor,
  userId: number,
  symbol: string,
  accountId?: number
) {
  const rows = await listTransactions(tx, userId, { symbol, accountId })
  const [holding] = await listHoldings(tx, userId, { symbol, accountId })
  const currentPrice = holding?.current_price || null

  return rows.map((row) => {
    if (row.transaction_type !== "buy" || !currentPrice) {
      return { ...row, unrealized_pl: null, unrealized_pl_percentage: null }
    }
    const quantity = row.adjusted_quantity || row.quantity
    const cost = (row.adjusted_price || row.price) * quantity
    const unrealizedPl = currentPrice * quantity - cost
    return {
      ...row,
      unrealized_pl: unrealizedPl,
      unrealized_pl_percentage: cost > 0 ? (unrealizedPl / cost) * 100 : 0,
    }
  })
}

const purchaseAmount = sql<number>`SUM(${transactions.price} * ${transactions.quantity})`
const isBuyBy = (userId: number) =>
  and(eq(transactions.user_id, userId), eq(transactions.transaction_type, "buy"))

/** 月ごと（JST）・預り区分ごとの買付額 */
export async function getMonthlySummary(tx: Executor, userId: number, accountId?: number) {
  if (accountId !== undefined) await ensureAccountExists(tx, userId, accountId)
  const rows = await tx
    .select({
      ...jstYearMonth(transactions.transaction_date),
      account_type: transactions.account_type,
      total: purchaseAmount,
    })
    .from(transactions)
    .where(and(isBuyBy(userId), accountId === undefined ? undefined : eq(transactions.account_id, accountId)))
    .groupBy((f) => [f.year, f.month, f.account_type])
    .orderBy((f) => [f.year, f.month])

  return groupPurchases(rows, ({ year, month }) => ({ year, month }))
}

/**
 * 期間（年または年月）ごとに、預り区分別の買付額を total_purchase へまとめる
 * - 行は期間の昇順で並んでいること
 */
function groupPurchases<Row extends { account_type: AccountType; total: number }, Period extends object>(
  rows: Row[],
  periodOf: (row: Row) => Period
) {
  const summaries = new Map<string, Period & { total_purchase: Record<string, number> }>()
  for (const row of rows) {
    const period = periodOf(row)
    const key = JSON.stringify(period)
    const summary = summaries.get(key) ?? { ...period, total_purchase: emptyPurchase() }
    summary.total_purchase[PURCHASE_KEYS[row.account_type]] = row.total
    summaries.set(key, summary)
  }
  return [...summaries.values()]
}

/** 年ごと（JST）・預り区分ごとの買付額 */
export async function getYearlySummary(tx: Executor, userId: number, accountId?: number) {
  if (accountId !== undefined) await ensureAccountExists(tx, userId, accountId)
  const { year } = jstYearMonth(transactions.transaction_date)
  const rows = await tx
    .select({ year, account_type: transactions.account_type, total: purchaseAmount })
    .from(transactions)
    .where(and(isBuyBy(userId), accountId === undefined ? undefined : eq(transactions.account_id, accountId)))
    .groupBy((f) => [f.year, f.account_type])
    .orderBy((f) => [f.year])

  return groupPurchases(rows, ({ year }) => ({ year }))
}

/**
 * CSVを読み、円建ての単価が無い外貨建て取引へ約定日のドル円レートを当てる
 * - DBに触れないため、トランザクションの外で呼ぶ（外部APIの待ち時間で接続を占有しない）
 */
export async function parseCsvWithRates(content: Uint8Array) {
  const { transactions: parsed, errors } = parseCsvContent(content)
  // 為替が無くて除いた行も、CSVの件数には数える
  const totalCount = parsed.length
  let rates = new Map<string, number>()
  // 為替が要るのはドル決済の外貨建て取引があるときだけ
  if (parsed.some((t) => t.price === null)) {
    try {
      rates = await fetchUsdjpyDailyRates()
    } catch (error) {
      logger.warning("USD/JPY日次レート取得に失敗しました", {
        action: "csv_preview",
        error: errorMessage(error),
      })
    }
  }
  const applied = applyUsdjpyRates(parsed, rates)
  return { parsed: applied.transactions, errors: [...errors, ...applied.errors], totalCount }
}

/** CSV取込の差分プレビュー。指定口座の既存取引と突き合わせ、新しい取引だけを返す */
export async function previewCsvImport(
  tx: Executor,
  userId: number,
  accountId: number,
  { parsed, errors, totalCount }: Awaited<ReturnType<typeof parseCsvWithRates>>
) {
  const existing = await listTransactions(tx, userId, { accountId })
  const newTransactions = detectNewTransactions(parsed, existing)
  logger.info("CSV差分を検出しました", {
    action: "csv_preview",
    user_id: userId,
    account_id: accountId,
    new_count: newTransactions.length,
    existing_count: existing.length,
    csv_total_count: totalCount,
  })
  return {
    new_transactions: newTransactions.map(({ settlement_currency: _, transaction_type, ...t }) => ({
      ...t,
      transaction_type: transaction_type === "買付" ? ("buy" as const) : ("sell" as const),
    })),
    existing_count: existing.length,
    csv_total_count: totalCount,
    skipped_count: errors.length,
    errors,
  }
}

/** 取込の失敗理由。画面にそのまま表示する */
function importErrorMessage(symbol: string, error: unknown) {
  if (error instanceof InsufficientHoldingQuantityError) {
    return `登録失敗: ${symbol} - 保有なしの売却/数量不足などの理由で登録できませんでした`
  }
  if (error instanceof StockNotFoundError) return `銘柄が見つかりません: ${symbol}`
  // DBの例外はSQLやパラメータを含むため、利用者には返さずログにだけ残す
  return `登録失敗: ${symbol} - 予期しないエラーが発生しました`
}

/**
 * プレビューで確かめた取引を口座へ一括登録する
 * - 1行ずつSAVEPOINTで囲み、失敗した行だけを取り消して残りは登録する
 * - 同日売買で売却が先に処理されないよう、約定日時・買付優先の順で登録する
 */
export async function confirmCsvImport(
  tx: Tx,
  userId: number,
  accountId: number,
  items: Omit<TransactionInput, "account_id">[]
) {
  await ensureAccountExists(tx, userId, accountId)
  const ordered = items.toSorted(
    (a, b) =>
      epochMicros(a.transaction_date) - epochMicros(b.transaction_date) ||
      (a.transaction_type === "buy" ? 0 : 1) - (b.transaction_type === "buy" ? 0 : 1) ||
      compareText(a.symbol, b.symbol)
  )

  let createdCount = 0
  const errors: string[] = []
  for (const item of ordered) {
    try {
      await tx.transaction((savepoint) =>
        createTransaction(savepoint, userId, { ...item, account_id: accountId })
      )
      createdCount += 1
    } catch (error) {
      errors.push(importErrorMessage(item.symbol, error))
      logger.error("CSV取引登録失敗", {
        action: "csv_confirm",
        user_id: userId,
        account_id: accountId,
        symbol: item.symbol,
        error: errorMessage(error),
      })
    }
  }
  logger.info("CSV取引一括登録が完了しました", {
    action: "csv_confirm",
    user_id: userId,
    account_id: accountId,
    created_count: createdCount,
    failed_count: errors.length,
  })
  return { created_count: createdCount, failed_count: errors.length, errors }
}
