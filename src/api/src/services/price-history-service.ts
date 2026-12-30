/**
 * 株価時系列（日足・週足・月足）の取得
 * チャートは期間が長く price_history（直近21日）では足りないため、外部APIから直接取る
 */
import { eq } from "drizzle-orm"
import type { Executor } from "../db/index.ts"
import { stocks } from "../db/schema.ts"
import { timedCache } from "../utils/cache.ts"
import { addDays, todayJst } from "../utils/datetime.ts"
import { InvalidRequestError } from "./errors.ts"
import { aggregateToMonthly, aggregateToWeekly, type PriceDataPoint } from "./price-history.ts"
import type { PriceRow } from "./price-history-repo.ts"
import { fetchFromJquants } from "./stock-price-fetcher.ts"
import { fetchUsDailyPricesFromTiingo } from "./tiingo.ts"

export const PRICE_INTERVALS = ["daily", "weekly", "monthly"] as const
type PriceInterval = (typeof PRICE_INTERVALS)[number]

const JP_MARKETS = ["JPX", "東証", "東証グロース", "東証スタンダード"]
// 月足はJ-Quantsの5年制限に合わせる
const MAX_MONTHLY_LIMIT = 60

/** 件数を満たすのに十分な日数だけ遡った開始日 */
function startDate(interval: PriceInterval, limit: number) {
  const daysBack = {
    // 土日と連休をまたいでも足りるよう余裕を持たせる
    daily: Math.trunc(limit * 1.5) + 10,
    weekly: limit * 7,
    monthly: Math.min(limit * 31, 1825),
  }[interval]
  return addDays(todayJst(), -daysBack)
}

/** 出来高の欠けた足は0として扱う（チャートの出来高は必須） */
const toDataPoints = (rows: PriceRow[]): PriceDataPoint[] =>
  rows.map((row) => ({ ...row, volume: row.volume ?? 0 }))

// 米国株は無料枠の呼び出し回数が少ないため1時間使い回す
const fetchUsPrices = timedCache(3600, fetchUsDailyPricesFromTiingo)

/**
 * 銘柄の株価時系列（日付の古い順、最大 limit 件）
 * - 月足で60件を超える指定・未登録の銘柄・投資信託は InvalidRequestError
 */
export async function getPriceHistory(
  db: Executor,
  symbol: string,
  interval: PriceInterval = "daily",
  limit = 80
) {
  if (interval === "monthly" && limit > MAX_MONTHLY_LIMIT) {
    throw new InvalidRequestError(
      "For monthly interval, limit should not exceed 60 (approximately 5 years of data)"
    )
  }
  const [stock] = await db.select().from(stocks).where(eq(stocks.symbol, symbol))
  if (!stock) throw new InvalidRequestError(`Stock ${symbol} not found`)
  if (stock.security_type === "FUND") {
    throw new InvalidRequestError("Price history is not available for investment funds")
  }

  const start = startDate(interval, limit)
  const end = todayJst()
  const fetchDaily = JP_MARKETS.includes(stock.market) ? fetchFromJquants : fetchUsPrices
  const daily = toDataPoints(await fetchDaily(symbol, start, end))
  const aggregate = {
    daily: (rows: PriceDataPoint[]) => rows,
    weekly: aggregateToWeekly,
    monthly: aggregateToMonthly,
  }
  const data = aggregate[interval](daily)
  return { symbol, interval, data: data.slice(-limit) }
}
