/**
 * J-Quants API（V2）クライアント
 * - 認証はAPIキーのみ（x-api-key ヘッダー）
 * - レスポンスはV2形式をそのまま返す
 */
import { config } from "../config.ts"
import { logger } from "../logger.ts"

const BASE_URL = "https://api.jquants.com/v2"
const TIMEOUT_MS = 30_000
// J-Quants V2 のレート制限は1分単位。15s → 30s → 60s（合計最大105s）でウィンドウの回復を待つ
const RETRY_DELAYS_MS = [15_000, 30_000, 60_000]

type Row = Record<string, string | number | null>

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function get(path: string, params: Record<string, string>): Promise<Row[]> {
  if (!config.JQUANTS_API_KEY) throw new Error("JQUANTS_API_KEY is not configured")

  const url = `${BASE_URL}${path}?${new URLSearchParams(params)}`
  const headers = { "x-api-key": config.JQUANTS_API_KEY }

  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) })
    if (response.status === 200) {
      const data = (await response.json()) as { data?: Row[] }
      return data.data ?? []
    }
    if (response.status === 429 && attempt < RETRY_DELAYS_MS.length) {
      const waitMs = RETRY_DELAYS_MS[attempt]
      await response.body?.cancel()
      logger.warning("J-Quants API rate limited, retrying", {
        action: "external_io",
        attempt: attempt + 1,
        wait_ms: waitMs,
        params,
      })
      await sleep(waitMs)
      continue
    }
    logger.error("J-Quants API error", {
      action: "external_io",
      status: response.status,
      params,
      error_body: await response.text(),
    })
    throw new Error(`API request failed: ${response.status}`)
  }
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
