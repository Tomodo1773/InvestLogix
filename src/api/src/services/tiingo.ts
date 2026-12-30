import { config } from "../config.ts"
import { errorMessage, logger } from "../logger.ts"
import { parseFiniteNumber } from "../utils/number.ts"
import { ensureOk } from "./http.ts"
import type { PriceRow } from "./price-history-repo.ts"

const BASE_URL = "https://api.tiingo.com/tiingo/daily"
const TIMEOUT_MS = 10_000

export type DailyPrice = {
  date: string
  open: number
  high: number
  low: number
  close: number
  volume: number
}

/**
 * Tiingo から米国株の日足（調整後価格）を取得する。日付の昇順（Tiingo の仕様）
 * - startDate / endDate: YYYY-MM-DD
 */
export async function fetchUsDailyPricesFromTiingo(
  symbol: string,
  startDate: string,
  endDate: string
): Promise<PriceRow[]> {
  if (!config.TIINGO_API_KEY) throw new Error("TIINGO_API_KEY が未設定です")

  const ticker = symbol.trim().toLowerCase()
  const params = new URLSearchParams({ startDate, endDate, format: "json" })
  let rows: Record<string, string | number>[]
  try {
    const response = await fetch(`${BASE_URL}/${ticker}/prices?${params}`, {
      headers: { Authorization: `Token ${config.TIINGO_API_KEY}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    rows = (await ensureOk(response, "Tiingo").json()) as typeof rows
  } catch (error) {
    logger.error("Tiingoへのリクエストに失敗しました", {
      action: "external_io",
      symbol,
      error: errorMessage(error),
    })
    throw error
  }

  // 値が欠けた行は例外にする（0として保存すると正常な株価を上書きする）
  return rows.map((row) => ({
    date: String(row.date).slice(0, 10),
    open: parseFiniteNumber(row.adjOpen),
    high: parseFiniteNumber(row.adjHigh),
    low: parseFiniteNumber(row.adjLow),
    close: parseFiniteNumber(row.adjClose),
    volume: Math.trunc(parseFiniteNumber(row.adjVolume)),
  }))
}
