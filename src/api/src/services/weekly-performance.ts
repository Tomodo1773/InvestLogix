/** 保有銘柄の週間騰落率（最新の終値と5営業日前の終値の比較）と、上位・下位の抽出 */
import { and, eq, gt } from "drizzle-orm"
import type { Executor } from "../db/index.ts"
import { holdings, stocks } from "../db/schema.ts"
import { logger } from "../logger.ts"
import type { StockWeeklyPerformance } from "../types.ts"
import { roundHalfEven } from "../utils/number.ts"
import { getRecentPricesBySymbol } from "./price-history-repo.ts"

type Stock = typeof stocks.$inferSelect

/** 騰落率を求める銘柄か。日本の株式・ETF・REITと米国の株式・ETF（投資信託は日足が無い） */
function hasDailyPrices({ currency, security_type }: Stock) {
  if (currency === "JPY") return ["STOCK", "ETF", "REIT"].includes(security_type)
  if (currency === "USD") return ["STOCK", "ETF"].includes(security_type)
  return false
}

/** 保有中（数量 > 0）の銘柄の週間騰落率。株価が足りない銘柄は除く */
export async function calculateWeeklyPerformance(
  db: Executor,
  userId: number
): Promise<StockWeeklyPerformance[]> {
  const rows = await db
    .select({ stock: stocks })
    .from(holdings)
    .innerJoin(stocks, eq(holdings.symbol, stocks.symbol))
    .where(and(eq(holdings.user_id, userId), gt(holdings.quantity, 0)))

  const targets = rows.map((r) => r.stock).filter(hasDailyPrices)
  // 対象銘柄の2週間分をまとめて読む（営業日を確実に6日分取るため余裕を持たせる）
  const pricesBySymbol = await getRecentPricesBySymbol(
    db,
    targets.map((s) => s.symbol),
    14
  )

  const performances: StockWeeklyPerformance[] = []
  for (const stock of targets) {
    // 最新の終値と5営業日前の終値。米国株はドル建てのまま比べる
    const prices = pricesBySymbol.get(stock.symbol) ?? []
    if (prices.length < 6) continue
    const latest_price = prices.at(-1)!.close
    const old_price = prices.at(-6)!.close
    if (latest_price <= 0 || old_price <= 0) continue
    performances.push({
      symbol: stock.symbol,
      name: stock.name,
      latest_price,
      old_price,
      change_rate: roundHalfEven(((latest_price - old_price) / old_price) * 100, 2),
    })
  }
  logger.info("週間騰落率を取得しました", {
    action: "aggregate",
    user_id: userId,
    count: performances.length,
  })
  return performances
}

/** 騰落率の上位n件（高い順）と下位n件（低い順） */
export function getTopBottomPerformers(performances: StockWeeklyPerformance[], n = 5) {
  const sorted = performances.toSorted((a, b) => b.change_rate - a.change_rate)
  return { top: sorted.slice(0, n), bottom: sorted.slice(-n).reverse() }
}
