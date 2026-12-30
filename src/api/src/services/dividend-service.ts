/** 配当（dividend）の登録・一覧・集計と、SBI証券の配当金CSVからの取込 */
import { and, desc, eq, sql } from "drizzle-orm"
import type { Executor, Tx } from "../db/index.ts"
import { accounts, dividends, holdings, stocks } from "../db/schema.ts"
import { errorMessage, logger } from "../logger.ts"
import { jstYearMonth } from "../utils/query.ts"
import { ensureAccountExists } from "./account-service.ts"
import { detectNewDividends, parseDividendCsvContent } from "./dividend-csv-import.ts"
import { StockNotFoundError } from "./errors.ts"
import { dividendAfterTax, rebuildPosition } from "./holding-service.ts"
import { getOrCreateStock } from "./stock-service.ts"

/** 登録する配当。口座IDは利用者の口座であることをサービスで確かめる */
export type DividendInput = Pick<
  typeof dividends.$inferInsert,
  "account_id" | "symbol" | "shares_owned" | "total_amount" | "tax" | "fee"
> & { payment_date: string }

/**
 * 配当を登録する
 * - 保有中の銘柄なら配当総額と損益を作り直す。取引の無い銘柄には保有を作らない
 */
export async function createDividend(tx: Tx, userId: number, input: DividendInput) {
  const account = await ensureAccountExists(tx, userId, input.account_id)
  const stock = await getOrCreateStock(tx, input.symbol)

  const [created] = await tx
    .insert(dividends)
    .values({ ...input, user_id: userId })
    .returning()
  const [holding] = await tx
    .select({ symbol: holdings.symbol })
    .from(holdings)
    .where(and(eq(holdings.user_id, userId), eq(holdings.symbol, input.symbol)))
  if (holding) await rebuildPosition(tx, userId, input.symbol, { fallbackToExternal: true })

  logger.info("Dividendに登録しました", {
    action: "create",
    user_id: userId,
    account_id: input.account_id,
    symbol: input.symbol,
    dividend_id: created.dividend_id,
  })
  return { ...created, stock_name: stock.name, account_name: account.name }
}

/** 配当履歴（支払日の新しい順）。銘柄名と口座名を添える */
export async function listDividends(
  tx: Executor,
  userId: number,
  { symbol, accountId, limit }: { symbol?: string; accountId?: number; limit?: number } = {}
) {
  if (accountId !== undefined) await ensureAccountExists(tx, userId, accountId)
  const query = tx
    .select({ dividend: dividends, stock_name: stocks.name, account_name: accounts.name })
    .from(dividends)
    .innerJoin(stocks, eq(dividends.symbol, stocks.symbol))
    .innerJoin(accounts, eq(dividends.account_id, accounts.account_id))
    .where(
      and(
        eq(dividends.user_id, userId),
        symbol ? eq(dividends.symbol, symbol) : undefined,
        accountId === undefined ? undefined : eq(dividends.account_id, accountId)
      )
    )
    .orderBy(desc(dividends.payment_date), desc(dividends.dividend_id))
    .$dynamic()
  if (limit !== undefined) query.limit(limit)
  const rows = await query
  return rows.map(({ dividend, ...names }) => ({ ...dividend, ...names }))
}

/** 月ごと（JST）の受取額。最初の月から最後の月まで、配当の無い月も0で埋める */
export async function getMonthlyDividends(tx: Executor, userId: number, accountId?: number) {
  if (accountId !== undefined) await ensureAccountExists(tx, userId, accountId)
  const rows = await tx
    .select({ ...jstYearMonth(dividends.payment_date), total_dividend: dividendAfterTax })
    .from(dividends)
    .where(
      and(
        eq(dividends.user_id, userId),
        accountId === undefined ? undefined : eq(dividends.account_id, accountId)
      )
    )
    .groupBy((f) => [f.year, f.month])
    .orderBy((f) => [f.year, f.month])
  if (!rows.length) return []

  const totals = new Map(rows.map((r) => [r.year * 12 + r.month - 1, r.total_dividend]))
  const first = rows[0].year * 12 + rows[0].month - 1
  const last = rows.at(-1)!.year * 12 + rows.at(-1)!.month - 1
  return Array.from({ length: last - first + 1 }, (_, i) => ({
    year: Math.floor((first + i) / 12),
    month: ((first + i) % 12) + 1,
    total_dividend: totals.get(first + i) ?? 0,
  }))
}

/** 銘柄ごとの受取額（金額の多い順）。年月を指定するとその月（JST）だけを集計する */
export async function getDividendsBySymbol(
  tx: Executor,
  userId: number,
  { year, month, accountId }: { year?: number; month?: number; accountId?: number } = {}
) {
  if (accountId !== undefined) await ensureAccountExists(tx, userId, accountId)
  const local = sql`(${dividends.payment_date} AT TIME ZONE 'Asia/Tokyo')`
  return tx
    .select({ symbol: dividends.symbol, stock_name: stocks.name, total_dividend: dividendAfterTax })
    .from(dividends)
    .innerJoin(stocks, eq(dividends.symbol, stocks.symbol))
    .where(
      and(
        eq(dividends.user_id, userId),
        accountId === undefined ? undefined : eq(dividends.account_id, accountId),
        year === undefined || month === undefined
          ? undefined
          : sql`EXTRACT(YEAR FROM ${local}) = ${year} AND EXTRACT(MONTH FROM ${local}) = ${month}`
      )
    )
    .groupBy(dividends.symbol, stocks.name)
    .orderBy(desc(dividendAfterTax))
}

/** 配当金CSVの差分プレビュー。指定口座の既存配当と突き合わせ、新しい配当だけを返す */
export async function previewDividendCsvImport(
  tx: Executor,
  userId: number,
  accountId: number,
  content: Uint8Array
) {
  const { dividends: parsed, errors } = parseDividendCsvContent(content)
  const existing = await listDividends(tx, userId, { accountId })
  const newDividends = detectNewDividends(parsed, existing)
  logger.info("配当CSV差分を検出しました", {
    action: "csv_preview",
    user_id: userId,
    account_id: accountId,
    new_count: newDividends.length,
    existing_count: existing.length,
    csv_total_count: parsed.length,
  })
  return {
    new_dividends: newDividends,
    existing_count: existing.length,
    csv_total_count: parsed.length,
    skipped_count: errors.length,
    errors,
  }
}

/**
 * プレビューで確かめた配当を口座へ一括登録する
 * - 1行ずつSAVEPOINTで囲み、失敗した行だけを取り消して残りは登録する
 */
export async function confirmDividendCsvImport(
  tx: Tx,
  userId: number,
  accountId: number,
  items: Omit<DividendInput, "account_id">[]
) {
  await ensureAccountExists(tx, userId, accountId)
  let createdCount = 0
  const errors: string[] = []
  for (const item of items) {
    try {
      await tx.transaction((savepoint) =>
        createDividend(savepoint, userId, { ...item, account_id: accountId })
      )
      createdCount += 1
    } catch (error) {
      // DBの例外はSQLやパラメータを含むため、利用者には返さずログにだけ残す
      errors.push(
        error instanceof StockNotFoundError
          ? `銘柄が見つかりません: ${item.symbol}`
          : `登録失敗: ${item.symbol} - 予期しないエラーが発生しました`
      )
      logger.error("配当CSV登録失敗", {
        action: "csv_confirm",
        user_id: userId,
        account_id: accountId,
        symbol: item.symbol,
        error: errorMessage(error),
      })
    }
  }
  logger.info("配当CSV一括登録が完了しました", {
    action: "csv_confirm",
    user_id: userId,
    account_id: accountId,
    created_count: createdCount,
    failed_count: errors.length,
  })
  return { created_count: createdCount, failed_count: errors.length, errors }
}
