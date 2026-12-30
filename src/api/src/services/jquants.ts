/**
 * J-Quants API（V2）クライアント
 * - 認証はAPIキーのみ（x-api-key ヘッダー）
 * - レスポンスはV2形式をそのまま返す
 */
import { config } from "../config.ts"
import { logger } from "../logger.ts"

const BASE_URL = "https://api.jquants.com/v2"
const TIMEOUT_MS = 30_000

type Row = Record<string, string | number | null>

async function get(path: string, params: Record<string, string>): Promise<Row[]> {
  if (!config.JQUANTS_API_KEY) throw new Error("JQUANTS_API_KEY is not configured")

  const response = await fetch(`${BASE_URL}${path}?${new URLSearchParams(params)}`, {
    headers: { "x-api-key": config.JQUANTS_API_KEY },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  if (response.status !== 200) {
    logger.error("J-Quants API error", {
      action: "external_io",
      status: response.status,
      params,
      error_body: await response.text(),
    })
    throw new Error(`API request failed: ${response.status}`)
  }
  const data = (await response.json()) as { data?: Row[] }
  return data.data ?? []
}

/**
 * 銘柄の日足（V2形式）
 * - symbol: 銘柄コード（例: 86970）
 * - startDate / endDate: YYYY-MM-DD。endDate を省くと当日まで
 */
export function getPrices(symbol: string, startDate: string, endDate?: string): Promise<Row[]> {
  return get("/equities/bars/daily", { code: symbol, from: startDate, ...(endDate ? { to: endDate } : {}) })
}

/** 銘柄の企業情報（V2形式）。見つからなければ null */
export async function getCompanyInfo(symbol: string): Promise<Row | null> {
  const [company] = await get("/equities/master", { code: symbol })
  return company ?? null
}
