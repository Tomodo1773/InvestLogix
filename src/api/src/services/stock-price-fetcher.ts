/**
 * 株価取得共通モジュール
 * 価格は price_history テーブルから読む。日本株・米国株とも PriceRow（調整済の日足）で扱う。
 * - ダッシュボード経路: DB に無ければ失敗扱い（空配列を返す）
 * - 取引/配当登録経路: fallbackToExternal を指定すると外部APIで補填し price_history に upsert する
 */
import type { Executor } from "../db/index.ts"
import type { stocks } from "../db/schema.ts"
import { errorMessage, logger } from "../logger.ts"
import { getDateRangeForApi } from "../utils/datetime.ts"
import { parseFiniteNumber } from "../utils/number.ts"
import { getPrices } from "./jquants.ts"
import { getRecentPrices, type PriceRow, upsertPrices } from "./price-history-repo.ts"
import { fetchUsDailyPricesFromTiingo } from "./tiingo.ts"

type PricedStock = Pick<typeof stocks.$inferSelect, "symbol" | "currency">
type FetchOptions = { daysBack?: number; fallbackToExternal?: boolean }

/** 外部APIの取得元。日本株はJ-Quants、米国株はTiingo。それ以外の通貨は日足を取得しない */
function externalSource(currency: string) {
  if (currency === "JPY") return fetchFromJquants
  if (currency === "USD") return fetchUsDailyPricesFromTiingo
  return null
}

/** 株価を日付昇順で返す（DB引き、必要に応じて外部APIフォールバック）。取得できなければ空配列 */
export async function fetchStockPrices(
  db: Executor,
  stock: PricedStock,
  { daysBack = 7, fallbackToExternal = false }: FetchOptions = {}
): Promise<PriceRow[]> {
  const rows = await getRecentPrices(db, stock.symbol, daysBack)
  const source = externalSource(stock.currency)
  if (rows.length || !fallbackToExternal || !source) return rows

  // 新規銘柄向けに外部APIから補填する。失敗しても登録自体は止めない
  try {
    const [start, end] = getDateRangeForApi(daysBack)
    const fetched = await source(stock.symbol, start, end)
    if (fetched.length) await upsertPrices(db, stock.symbol, fetched)
    logger.info("株価をフォールバック取得しました", {
      action: "external_io",
      symbol: stock.symbol,
      count: fetched.length,
    })
    return fetched
  } catch (error) {
    logger.error("株価のフォールバック取得に失敗しました", {
      action: "external_io",
      symbol: stock.symbol,
      error: errorMessage(error),
    })
    return []
  }
}

/** 株価リストから最新終値（調整済）を取得 */
export function latestClose(prices: PriceRow[]): number | null {
  return prices.at(-1)?.close ?? null
}

/**
 * 指定銘柄の直近 daysBack 日分の価格を外部APIから取得し price_history に upsert する
 * 日次バッチ用。FUND（投資信託）は日次バーが無いためスキップする。
 * 戻り値は upsert した件数。FUND や対象外通貨は 0
 */
export async function refreshPriceHistory(
  db: Executor,
  stock: PricedStock & Pick<typeof stocks.$inferSelect, "security_type">,
  daysBack = 14
): Promise<number> {
  const source = externalSource(stock.currency)
  if (stock.security_type === "FUND" || !source) return 0

  const [start, end] = getDateRangeForApi(daysBack)
  const fetched = await source(stock.symbol, start, end)
  return upsertPrices(db, stock.symbol, fetched)
}

/** J-Quants 生レスポンス → PriceRow（調整済値を抽出）。値が欠けていれば例外（0として保存しない） */
export async function fetchFromJquants(symbol: string, start: string, end: string): Promise<PriceRow[]> {
  const rows = await getPrices(symbol, start, end)
  return rows.map((row) => ({
    date: String(row.Date).slice(0, 10),
    open: parseFiniteNumber(row.AdjO),
    high: parseFiniteNumber(row.AdjH),
    low: parseFiniteNumber(row.AdjL),
    close: parseFiniteNumber(row.AdjC),
    volume: Math.trunc(parseFiniteNumber(row.AdjVo)),
  }))
}
