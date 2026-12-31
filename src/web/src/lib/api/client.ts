import type { AppType } from "@investlogix/api/rpc"
import { type ClientResponse, hc, type InferRequestType } from "hono/client"
import type { ClientErrorStatusCode, ServerErrorStatusCode } from "hono/utils/http-status"
import { mutate } from "swr"
import { SWR_KEYS } from "./keys"

/** 応答の型のうち、エラーのステータス（検証失敗の422など）を除いた本文の型 */
type Ok<T> =
  T extends ClientResponse<infer Body, infer Status, "json">
    ? [Status] extends [ClientErrorStatusCode | ServerErrorStatusCode]
      ? never
      : Body
    : never

// 画面と同じオリジンの相対パスで呼ぶ（Workerが /api/* をCloud Runへ転送する）
// 型はAPIのルート定義（@investlogix/api/rpc）から導くため、手書きの型を持たない
const api = hc<AppType>("/").api.v1

/**
 * 応答を確かめて本文を返す
 * - 401ならログイン状態を消す。それ以外の失敗は { detail } の文言で例外にする
 */
async function call<T extends ClientResponse<unknown>>(request: Promise<T>) {
  const response = await request
  if (response.status === 401) {
    mutate(SWR_KEYS.me, undefined, { revalidate: false })
    throw new Error("セッションの有効期限が切れました")
  }
  if (!response.ok) {
    const error = (await response.json().catch(() => null)) as { detail?: unknown } | null
    throw new Error(typeof error?.detail === "string" ? error.detail : "An error occurred")
  }
  return response.json() as Promise<Ok<T>>
}

/** 口座の絞り込み。未指定なら全口座の合算 */
const accountQuery = (accountId?: number | null) =>
  accountId == null ? {} : { account_id: String(accountId) }

// Auth APIs
export const getCurrentUser = () => call(api.users.me.$get())

// Account APIs
export const getAccounts = () => call(api.accounts.$get())

export const getAccountsNisaSummary = (year?: number) =>
  call(api.accounts["nisa-summary"].$get({ query: year == null ? {} : { year: String(year) } }))

// Portfolio APIs
export const getPortfolioSummary = (accountId?: number | null) =>
  call(api.portfolio.summary.$get({ query: accountQuery(accountId) }))

export const getPortfolioHistory = (accountId?: number | null) =>
  call(api.portfolio.history.$get({ query: accountQuery(accountId) }))

export const getWeeklyPerformance = (accountId?: number | null) =>
  call(api.portfolio["weekly-performance"].$get({ query: accountQuery(accountId) }))

export const getHoldings = (accountId?: number | null) =>
  call(api.holdings.$get({ query: accountQuery(accountId) }))

export const recalculateAllHoldings = () => call(api.holdings["recalculate-all"].$post())

// Transaction APIs
export const getTransactions = (accountId?: number | null) =>
  call(api.transactions.$get({ query: accountQuery(accountId) }))

export const getTransactionsMonthlySummary = (accountId?: number | null) =>
  call(api.transactions["monthly-summary"].$get({ query: accountQuery(accountId) }))

// Dividend APIs
export const getDividends = (accountId?: number | null) =>
  call(api.dividends.$get({ query: accountQuery(accountId) }))

export const getDividendsMonthly = (accountId?: number | null) =>
  call(api.dividends.monthly.$get({ query: accountQuery(accountId) }))

export function getDividendAllocation(params?: { year?: number; month?: number; accountId?: number | null }) {
  const period =
    params?.year != null && params?.month != null
      ? { year: String(params.year), month: String(params.month) }
      : {}
  return call(api.dividends["by-symbol"].$get({ query: { ...period, ...accountQuery(params?.accountId) } }))
}

// Symbol-specific APIs
export const getHoldingBySymbol = (symbol: string, accountId?: number | null) =>
  call(api.holdings.$get({ query: { symbol, ...accountQuery(accountId) } }))

export const updateHoldingNote = (symbol: string, note: string | null) =>
  call(api.holdings[":symbol"].note.$put({ param: { symbol }, json: { note } }))

export const getTransactionsBySymbol = (symbol: string, accountId?: number | null) =>
  call(
    api.transactions.$get({
      query: { symbol, include_unrealized_pl: "true", ...accountQuery(accountId) },
    })
  )

export const getDividendsBySymbol = (symbol: string, accountId?: number | null) =>
  call(api.dividends.$get({ query: { symbol, ...accountQuery(accountId) } }))

// Stock APIs
export const getStocks = (market?: string) => call(api.stocks.$get({ query: market ? { market } : {} }))

// Price History API
type PriceHistoryQuery = InferRequestType<(typeof api.symbols)[":symbol"]["price-history"]["$get"]>["query"]
export type PriceHistoryInterval = NonNullable<PriceHistoryQuery["interval"]>

export const getPriceHistory = (symbol: string, interval: PriceHistoryInterval = "daily", limit = 80) =>
  call(
    api.symbols[":symbol"]["price-history"].$get({
      param: { symbol },
      query: { interval, limit: String(limit) },
    })
  )

// Stock Split APIs
export const getStockSplits = (symbol?: string) =>
  call(api["stock-splits"].$get({ query: symbol ? { symbol } : {} }))

export type StockSplitCreate = InferRequestType<(typeof api)["stock-splits"]["$post"]>["json"]

export const createStockSplit = (request: StockSplitCreate) =>
  call(api["stock-splits"].$post({ json: request }))

// CSV Import APIs
export const uploadCsvForPreview = (file: File, accountId: number) =>
  call(api.transactions.import.preview.$post({ form: { file, account_id: String(accountId) } }))

export type ImportConfirmRequest = InferRequestType<typeof api.transactions.import.confirm.$post>["json"]

export const confirmImport = (request: ImportConfirmRequest) =>
  call(api.transactions.import.confirm.$post({ json: request }))

// Dividend CSV Import APIs
export const uploadDividendCsvForPreview = (file: File, accountId: number) =>
  call(api.dividends.import.preview.$post({ form: { file, account_id: String(accountId) } }))

export type DividendImportConfirmRequest = InferRequestType<typeof api.dividends.import.confirm.$post>["json"]

export const confirmDividendImport = (request: DividendImportConfirmRequest) =>
  call(api.dividends.import.confirm.$post({ json: request }))
