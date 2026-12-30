import type { AppType } from "@investlogix/api/rpc"
import { hc } from "hono/client"
import { mutate } from "swr"
import { SWR_KEYS, withAccountQuery } from "./keys"
import type {
  Account,
  AccountNisaSummary,
  Dividend,
  DividendBySymbolItem,
  DividendImportConfirmRequest,
  DividendImportConfirmResponse,
  DividendImportPreviewResponse,
  Holding,
  ImportConfirmRequest,
  ImportConfirmResponse,
  ImportPreviewResponse,
  MonthlyDividendItem,
  MonthlySummaryItem,
  PortfolioHistoryItem,
  PortfolioSummary,
  PriceHistoryInterval,
  PriceHistoryResponse,
  Stock,
  StockSplit,
  StockSplitCreate,
  Transaction,
  TransactionWithPL,
  WeeklyPerformanceResponse,
} from "./types"

// 画面と同じオリジンの相対パスで呼ぶ（Workerが /api/* をCloud Runへ転送する）
const rpc = hc<AppType>("/")

/** 401ならログイン状態を消し、それ以外の失敗は { detail } の文言で例外にする */
async function ensureOk<R extends Response>(response: R): Promise<R> {
  if (response.status === 401) {
    mutate(SWR_KEYS.me, undefined, { revalidate: false })
    throw new Error("セッションの有効期限が切れました")
  }

  if (!response.ok) {
    const error = await response.json().catch(() => ({ detail: "An error occurred" }))
    throw new Error(typeof error.detail === "string" ? error.detail : "An error occurred")
  }

  return response
}

async function fetchJson<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
  return (await ensureOk(await fetch(endpoint, options))).json()
}

async function sendJson<T>(endpoint: string, method: "POST" | "PUT", body: unknown): Promise<T> {
  return fetchJson<T>(endpoint, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
}

// Auth APIs
export async function getCurrentUser() {
  return (await ensureOk(await rpc.api.v1.users.me.$get())).json()
}

// Account APIs
export async function getAccounts(): Promise<Account[]> {
  return fetchJson<Account[]>("/api/v1/accounts/")
}

export async function getAccountsNisaSummary(year?: number): Promise<AccountNisaSummary[]> {
  const query = year != null ? `?year=${year}` : ""
  return fetchJson<AccountNisaSummary[]>(`/api/v1/accounts/nisa-summary${query}`)
}

// Portfolio APIs
export async function getPortfolioSummary(accountId?: number | null): Promise<PortfolioSummary> {
  return fetchJson<PortfolioSummary>(withAccountQuery("/api/v1/portfolio/summary", accountId))
}

export async function getPortfolioHistory(): Promise<PortfolioHistoryItem[]> {
  return fetchJson<PortfolioHistoryItem[]>("/api/v1/portfolio/history")
}

export async function getWeeklyPerformance(): Promise<WeeklyPerformanceResponse> {
  return fetchJson<WeeklyPerformanceResponse>("/api/v1/portfolio/weekly-performance")
}

export async function getHoldings(accountId?: number | null): Promise<Holding[]> {
  return fetchJson<Holding[]>(withAccountQuery("/api/v1/holdings/", accountId))
}

export async function recalculateAllHoldings(): Promise<Holding[]> {
  return fetchJson<Holding[]>("/api/v1/holdings/recalculate-all", {
    method: "POST",
  })
}

// Transaction APIs
export async function getTransactions(accountId?: number | null): Promise<Transaction[]> {
  return fetchJson<Transaction[]>(withAccountQuery("/api/v1/transactions/", accountId))
}

export async function getTransactionsMonthlySummary(
  accountId?: number | null
): Promise<MonthlySummaryItem[]> {
  return fetchJson<MonthlySummaryItem[]>(withAccountQuery("/api/v1/transactions/monthly-summary", accountId))
}

// Dividend APIs
export async function getDividends(accountId?: number | null): Promise<Dividend[]> {
  return fetchJson<Dividend[]>(withAccountQuery("/api/v1/dividends/", accountId))
}

export async function getDividendsMonthly(accountId?: number | null): Promise<MonthlyDividendItem[]> {
  return fetchJson<MonthlyDividendItem[]>(withAccountQuery("/api/v1/dividends/monthly", accountId))
}

export async function getDividendAllocation(params?: {
  year?: number
  month?: number
  accountId?: number | null
}): Promise<DividendBySymbolItem[]> {
  const search = new URLSearchParams()
  if (params?.year != null && params?.month != null) {
    search.set("year", String(params.year))
    search.set("month", String(params.month))
  }
  if (params?.accountId != null) {
    search.set("account_id", String(params.accountId))
  }
  const query = search.toString() ? `?${search.toString()}` : ""
  return fetchJson<DividendBySymbolItem[]>(`/api/v1/dividends/by-symbol${query}`)
}

// Symbol-specific APIs
export async function getHoldingBySymbol(symbol: string, accountId?: number | null): Promise<Holding[]> {
  return fetchJson<Holding[]>(
    withAccountQuery(`/api/v1/holdings/?symbol=${encodeURIComponent(symbol)}`, accountId)
  )
}

export async function updateHoldingNote(symbol: string, note: string | null): Promise<Holding> {
  return sendJson<Holding>(`/api/v1/holdings/${encodeURIComponent(symbol)}/note`, "PUT", { note })
}

export async function getTransactionsBySymbol(
  symbol: string,
  accountId?: number | null
): Promise<TransactionWithPL[]> {
  return fetchJson<TransactionWithPL[]>(
    withAccountQuery(
      `/api/v1/transactions/?symbol=${encodeURIComponent(symbol)}&include_unrealized_pl=true`,
      accountId
    )
  )
}

export async function getDividendsBySymbol(symbol: string, accountId?: number | null): Promise<Dividend[]> {
  return fetchJson<Dividend[]>(
    withAccountQuery(`/api/v1/dividends/?symbol=${encodeURIComponent(symbol)}`, accountId)
  )
}

// Stock APIs
export async function getStocks(market?: string): Promise<Stock[]> {
  const params = market ? `?market=${encodeURIComponent(market)}` : ""
  return fetchJson<Stock[]>(`/api/v1/stocks/${params}`)
}

// Price History API
export async function getPriceHistory(
  symbol: string,
  interval: PriceHistoryInterval = "daily",
  limit: number = 80
): Promise<PriceHistoryResponse> {
  const params = new URLSearchParams({
    interval,
    limit: limit.toString(),
  })
  return fetchJson<PriceHistoryResponse>(
    `/api/v1/symbols/${encodeURIComponent(symbol)}/price-history?${params.toString()}`
  )
}

// Stock Split APIs
export async function getStockSplits(symbol?: string): Promise<StockSplit[]> {
  const params = symbol ? `?symbol=${encodeURIComponent(symbol)}` : ""
  return fetchJson<StockSplit[]>(`/api/v1/stock-splits/${params}`)
}

export async function createStockSplit(request: StockSplitCreate): Promise<StockSplit> {
  return sendJson<StockSplit>("/api/v1/stock-splits/", "POST", request)
}

// CSV Import APIs
export async function uploadCsvForPreview(file: File, accountId: number): Promise<ImportPreviewResponse> {
  const formData = new FormData()
  formData.append("file", file)
  formData.append("account_id", String(accountId))

  return fetchJson<ImportPreviewResponse>("/api/v1/transactions/import/preview", {
    method: "POST",
    body: formData,
  })
}

export async function confirmImport(request: ImportConfirmRequest): Promise<ImportConfirmResponse> {
  return sendJson<ImportConfirmResponse>("/api/v1/transactions/import/confirm", "POST", request)
}

// Dividend CSV Import APIs
export async function uploadDividendCsvForPreview(
  file: File,
  accountId: number
): Promise<DividendImportPreviewResponse> {
  const formData = new FormData()
  formData.append("file", file)
  formData.append("account_id", String(accountId))

  return fetchJson<DividendImportPreviewResponse>("/api/v1/dividends/import/preview", {
    method: "POST",
    body: formData,
  })
}

export async function confirmDividendImport(
  request: DividendImportConfirmRequest
): Promise<DividendImportConfirmResponse> {
  return sendJson<DividendImportConfirmResponse>("/api/v1/dividends/import/confirm", "POST", request)
}
