/**
 * 株価取得共通モジュール
 * 価格は price_history テーブルから読む。
 * - ダッシュボード経路: DB に無ければ失敗扱い（空配列を返す）
 * - 取引/配当登録経路: fallbackToExternal を指定すると外部APIで補填し price_history に upsert する
 */
import type { Executor } from "../db/index.ts"
import type { stocks } from "../db/schema.ts"
import { errorMessage, logger } from "../logger.ts"
import { getDateRangeForApi } from "../utils/datetime.ts"
import { getPrices } from "./jquants.ts"
import { getRecentPrices, type PriceRow, upsertPrices } from "./price-history-repo.ts"
import { fetchUsDailyPricesFromTiingo } from "./tiingo.ts"

/** 日本株向け（J-Quants 風）形式。C/O/H/L/Vo は調整済値 */
export type JapanPrice = { Date: string; O: number; H: number; L: number; C: number; Vo: number | null }
/** 米国株向け（Tiingo 風）形式。すべて調整済値 */
export type UsPrice = PriceRow

type FetchOptions = { daysBack?: number; fallbackToExternal?: boolean }

/** 日本株の株価データを日付昇順で返す（DB引き、必要に応じて外部APIフォールバック）。取得できなければ空配列 */
export async function fetchJapanStockPrices(
  db: Executor,
  symbol: string,
  { daysBack = 7, fallbackToExternal = false }: FetchOptions = {}
): Promise<JapanPrice[]> {
  const rows = await getRecentPrices(db, symbol, daysBack)
  if (rows.length) return rows.map(toJapanShape)
  if (!fallbackToExternal) return []
  return (await fallbackPrices(db, symbol, daysBack, "日本株", fetchFromJquants)).map(toJapanShape)
}

/** 米国株の株価データを日付昇順で返す（DB引き、必要に応じて外部APIフォールバック）。取得できなければ空配列 */
export async function fetchUsStockPrices(
  db: Executor,
  symbol: string,
  { daysBack = 7, fallbackToExternal = false }: FetchOptions = {}
): Promise<UsPrice[]> {
  const rows = await getRecentPrices(db, symbol, daysBack)
  if (rows.length) return rows
  if (!fallbackToExternal) return []
  return fallbackPrices(db, symbol, daysBack, "米国株", fetchFromTiingo)
}

/**
 * 指定銘柄の直近 daysBack 日分の価格を外部APIから取得し price_history に upsert する
 * 日次バッチ用。FUND（投資信託）は日次バーが無いためスキップする。
 * 戻り値は upsert した件数。FUND や対象外通貨は 0
 */
export async function refreshPriceHistory(
  db: Executor,
  stock: Pick<typeof stocks.$inferSelect, "symbol" | "security_type" | "currency">,
  daysBack = 14
): Promise<number> {
  if (stock.security_type === "FUND") return 0

  const [start, end] = getDateRangeForApi(daysBack)
  let normalized: PriceRow[]
  if (stock.currency === "JPY") normalized = await fetchFromJquants(stock.symbol, start, end)
  else if (stock.currency === "USD") normalized = await fetchFromTiingo(stock.symbol, start, end)
  else return 0

  if (!normalized.length) return 0
  return upsertPrices(db, stock.symbol, normalized)
}

/** 日本株の株価リストから最新終値（調整済）を取得 */
export function getLatestJapanPrice(prices: JapanPrice[]): number | null {
  return prices.at(-1)?.C ?? null
}

/** 米国株の株価リストから最新終値（調整済）を取得 */
export function getLatestUsPrice(prices: UsPrice[]): number | null {
  return prices.at(-1)?.close ?? null
}

/** 外部APIから取得して price_history に upsert する（新規銘柄向けフォールバック）。失敗時は空配列 */
async function fallbackPrices(
  db: Executor,
  symbol: string,
  daysBack: number,
  label: string,
  fetchExternal: (symbol: string, start: string, end: string) => Promise<PriceRow[]>
): Promise<PriceRow[]> {
  try {
    const [start, end] = getDateRangeForApi(daysBack)
    const normalized = await fetchExternal(symbol, start, end)
    if (normalized.length) await upsertPrices(db, symbol, normalized)
    logger.info(`${label}の株価をフォールバック取得しました`, {
      action: "external_io",
      symbol,
      count: normalized.length,
    })
    return normalized
  } catch (error) {
    logger.error(`${label}のフォールバック取得に失敗しました`, {
      action: "external_io",
      symbol,
      error: errorMessage(error),
    })
    return []
  }
}

/** J-Quants 生レスポンス → 内部形式（調整済値を抽出） */
async function fetchFromJquants(symbol: string, start: string, end: string): Promise<PriceRow[]> {
  const rows = await getPrices(symbol, start, end)
  return rows.map((row) => ({
    date: String(row.Date).slice(0, 10),
    open: Number(row.AdjO),
    high: Number(row.AdjH),
    low: Number(row.AdjL),
    close: Number(row.AdjC),
    volume: Math.trunc(Number(row.AdjVo)),
  }))
}

async function fetchFromTiingo(symbol: string, start: string, end: string): Promise<PriceRow[]> {
  return fetchUsDailyPricesFromTiingo(symbol, start, end)
}

function toJapanShape(row: PriceRow): JapanPrice {
  return { Date: row.date, O: row.open, H: row.high, L: row.low, C: row.close, Vo: row.volume }
}
