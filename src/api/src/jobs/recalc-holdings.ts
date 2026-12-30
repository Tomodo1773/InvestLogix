/**
 * 日次ジョブ: 全利用者の保有銘柄の損益を再計算する
 * Cloud Run Jobs から `node src/jobs/recalc-holdings.ts` で起動する
 *
 * 1. 保有中の銘柄について外部APIから直近の価格を取得し price_history に upsert
 * 2. 21日より古い price_history を削除
 * 3. 全 holdings の損益を再計算（価格は price_history から読まれる）
 */
import { and, eq, gt } from "drizzle-orm"
import type { User } from "../auth/user-context.ts"
import { db, withUserTransaction } from "../db/index.ts"
import { holdings, stocks } from "../db/schema.ts"
import { errorMessage, logger } from "../logger.ts"
import { updateAllHoldingsPl } from "../services/holding-service.ts"
import { pruneOldPrices } from "../services/price-history-repo.ts"
import { refreshPriceHistory } from "../services/stock-price-fetcher.ts"
import { compareText } from "../utils/text.ts"
import { isEntryPoint, type JobActionResult, runJob } from "./runner.ts"

// price_history で保持する最大カレンダー日数（14営業日 + 余裕分）
const PRICE_HISTORY_KEEP_DAYS = 21
// 一度に取得する過去日数（営業日換算で10日強）
const PRICE_HISTORY_FETCH_DAYS = 14

type Stock = typeof stocks.$inferSelect

/** 1銘柄の price_history を更新する。取れなければ false（投資信託は日足が無いため0件でも成功） */
async function refreshOneSymbol(stock: Stock) {
  try {
    // price_history は利用者に属さないため、利用者のトランザクションの外で書く
    const upserted = await refreshPriceHistory(db, stock, PRICE_HISTORY_FETCH_DAYS)
    await pruneOldPrices(db, stock.symbol, PRICE_HISTORY_KEEP_DAYS)
    if (upserted > 0 || stock.security_type === "FUND") return true
    logger.warning("price_historyのupsertが0件でした", { action: "upsert", symbol: stock.symbol })
  } catch (error) {
    logger.error("price_historyの更新に失敗しました", {
      action: "upsert",
      symbol: stock.symbol,
      error: errorMessage(error),
    })
  }
  return false
}

export async function recalcHoldings(user: User): Promise<JobActionResult> {
  const active = await withUserTransaction(user.user_id, (tx) =>
    tx
      .selectDistinct({ stock: stocks })
      .from(holdings)
      .innerJoin(stocks, eq(holdings.symbol, stocks.symbol))
      .where(and(eq(holdings.user_id, user.user_id), gt(holdings.quantity, 0)))
  )

  // 外部APIを待つ間はDB接続を占有しない
  const failed = new Set<string>()
  for (const { stock } of active) {
    if (!(await refreshOneSymbol(stock))) failed.add(stock.symbol)
  }

  const { failedSymbols } = await withUserTransaction(user.user_id, (tx) =>
    updateAllHoldingsPl(tx, user.user_id)
  )
  for (const symbol of failedSymbols) failed.add(symbol)
  return { failedSymbols: [...failed].sort(compareText) }
}

if (isEntryPoint(import.meta.url)) await runJob("recalc_holdings", recalcHoldings)
