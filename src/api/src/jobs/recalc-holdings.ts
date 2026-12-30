/**
 * 日次ジョブ: 全利用者の保有銘柄の損益を再計算する
 * Cloud Run Jobs から `node src/api/src/jobs/recalc-holdings.ts` で起動する
 *
 * 1. 保有中の銘柄の直近の日足と、ドル円・投資信託の基準価額を外部APIから取得する（DB接続を持たずに待つ）
 * 2. 利用者単位の1トランザクションで、price_history の upsert・21日より古い行の削除・全 holdings の損益の再計算を確定する
 */
import { and, eq, gt } from "drizzle-orm"
import type { User } from "../auth/user-context.ts"
import { withUserTransaction } from "../db/index.ts"
import { holdings, stocks } from "../db/schema.ts"
import { errorMessage, logger } from "../logger.ts"
import { prefetchQuotes, updateAllHoldingsPl } from "../services/holding-service.ts"
import { type PriceRow, pruneOldPrices, upsertPrices } from "../services/price-history-repo.ts"
import { fetchDailyPrices } from "../services/stock-price-fetcher.ts"
import { compareText } from "../utils/text.ts"
import { type JobActionResult, runJob } from "./runner.ts"

// price_history で保持する最大カレンダー日数（14営業日 + 余裕分）
const PRICE_HISTORY_KEEP_DAYS = 21
// 一度に取得する過去日数（営業日換算で10日強）
const PRICE_HISTORY_FETCH_DAYS = 14

type Stock = typeof stocks.$inferSelect

/** 1銘柄の日足を外部APIから取る。取れなければ null（投資信託は日足が無いため空配列で成功扱い） */
async function fetchOneSymbol(stock: Stock): Promise<PriceRow[] | null> {
  try {
    const rows = await fetchDailyPrices(stock, PRICE_HISTORY_FETCH_DAYS)
    if (rows === null) return []
    if (rows.length) return rows
    logger.warning("株価が0件でした", { action: "external_io", symbol: stock.symbol })
  } catch (error) {
    logger.error("株価の取得に失敗しました", {
      action: "external_io",
      symbol: stock.symbol,
      error: errorMessage(error),
    })
  }
  return null
}

export async function recalcHoldings(user: User): Promise<JobActionResult> {
  const active = await withUserTransaction(user.user_id, (tx) =>
    tx
      .selectDistinct({ stock: stocks })
      .from(holdings)
      .innerJoin(stocks, eq(holdings.symbol, stocks.symbol))
      .where(and(eq(holdings.user_id, user.user_id), gt(holdings.quantity, 0)))
  )

  const failed = new Set<string>()
  const fetched = new Map<string, PriceRow[]>()
  for (const { stock } of active) {
    const rows = await fetchOneSymbol(stock)
    if (rows === null) failed.add(stock.symbol)
    else fetched.set(stock.symbol, rows)
  }

  const quotes = await prefetchQuotes(user.user_id)

  // 株価の保存と損益の再計算を一緒に確定する（途中で落ちても古い株価と新しい損益が混ざらない）
  const { failedSymbols } = await withUserTransaction(user.user_id, async (tx) => {
    for (const [symbol, rows] of fetched) {
      await upsertPrices(tx, symbol, rows)
      await pruneOldPrices(tx, symbol, PRICE_HISTORY_KEEP_DAYS)
    }
    return updateAllHoldingsPl(tx, user.user_id, quotes)
  })
  for (const symbol of failedSymbols) failed.add(symbol)
  return { failedSymbols: [...failed].sort(compareText) }
}

if (import.meta.main) await runJob("recalc_holdings", recalcHoldings)
