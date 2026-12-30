import { config } from "../config.ts"
import { errorMessage, logger } from "../logger.ts"
import { timedCache } from "../utils/cache.ts"

const BASE_URL = "https://www.alphavantage.co/query"
const TIMEOUT_MS = 30_000

type Json = Record<string, unknown>

/** レート制限などで Alpha Vantage が値を返さなかった */
class AlphaVantageRateLimitError extends Error {
  constructor() {
    super("Alpha Vantage API rate limit exceeded")
  }
}

/** 文字列の数値を読む。空や数値でなければ例外（Python の float() と同じ） */
function parseRate(value: unknown): number {
  const rate = typeof value === "string" && value.trim() ? Number(value) : Number.NaN
  if (Number.isNaN(rate)) throw new Error(`レートとして解釈できません: ${String(value)}`)
  return rate
}

async function query(params: Record<string, string>): Promise<Json> {
  const url = `${BASE_URL}?${new URLSearchParams({ ...params, apikey: config.ALPHAVANTAGE_API_KEY })}`
  const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) })
  const data = (await response.json()) as Json
  // レート制限などのエラー応答は200のまま Information / Note を返す
  if (data && typeof data === "object" && ("Information" in data || "Note" in data)) {
    throw new AlphaVantageRateLimitError()
  }
  return data
}

export function fetchUsStockOverview(symbol: string): Promise<Json> {
  return query({ function: "OVERVIEW", symbol })
}

export function fetchUsStockSearch(symbol: string): Promise<Json> {
  return query({ function: "SYMBOL_SEARCH", keywords: symbol })
}

/**
 * 現在のドル円レート。レートリミット対策として1時間キャッシュする
 * - 応答が不正なら null。レート制限は例外
 */
export const fetchUsdjpyRate = timedCache(3600, async (): Promise<number | null> => {
  try {
    const data = await query({ function: "CURRENCY_EXCHANGE_RATE", from_currency: "USD", to_currency: "JPY" })
    return parseRate((data["Realtime Currency Exchange Rate"] as Json | undefined)?.["5. Exchange Rate"])
  } catch (error) {
    if (error instanceof AlphaVantageRateLimitError) throw error
    return null
  }
})

/**
 * USD/JPYの日次終値（日付 YYYY-MM-DD → 終値）。1日キャッシュする
 * - レート制限や応答不正で取得できなければ例外（失敗はキャッシュしない）
 */
export const fetchUsdjpyDailyRates = timedCache(86_400, async (): Promise<Map<string, number>> => {
  try {
    const data = await query({
      function: "FX_DAILY",
      from_symbol: "USD",
      to_symbol: "JPY",
      outputsize: "full",
    })
    const series = data["Time Series FX (Daily)"] as Record<string, Json> | undefined
    if (!series) throw new Error("Time Series FX (Daily) がありません")
    return new Map(Object.entries(series).map(([date, values]) => [date, parseRate(values["4. close"])]))
  } catch (error) {
    logger.warning("USD/JPY日次レート取得に失敗しました", {
      action: "fetch_usdjpy_daily_rates",
      error: errorMessage(error),
    })
    throw error
  }
})
