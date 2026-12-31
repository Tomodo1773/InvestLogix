/**
 * SWRのキャッシュキー
 *
 * 各画面が個別に文字列を書くと、同じリソースが別キーで二重にキャッシュされたり
 * （例: 資産推移がダッシュボードと専用ページで別キーだった）、
 * 更新系の処理から「どのキャッシュを落とすべきか」を表明できなくなる。
 * キーはここだけで定義する。
 */
const withAccountQuery = (base: string, accountId: number | null | undefined) => {
  if (accountId == null) return base
  const sep = base.includes("?") ? "&" : "?"
  return `${base}${sep}account_id=${encodeURIComponent(String(accountId))}`
}

export const SWR_KEYS = {
  me: "/api/v1/users/me",
  accounts: "/api/v1/accounts/",
  accountsNisaSummary: (year?: number) =>
    year === undefined ? "/api/v1/accounts/nisa-summary" : `/api/v1/accounts/nisa-summary?year=${year}`,
  portfolioSummary: (accountId: number | null = null) =>
    withAccountQuery("/api/v1/portfolio/summary", accountId),
  portfolioHistory: (accountId: number | null = null) =>
    withAccountQuery("/api/v1/portfolio/history", accountId),
  weeklyPerformance: (accountId: number | null = null) =>
    withAccountQuery("/api/v1/portfolio/weekly-performance", accountId),
  holdings: (accountId: number | null = null) => withAccountQuery("/api/v1/holdings/", accountId),
  transactions: (accountId: number | null = null) => withAccountQuery("/api/v1/transactions/", accountId),
  transactionsMonthly: (accountId: number | null = null) =>
    withAccountQuery("/api/v1/transactions/monthly-summary", accountId),
  dividends: (accountId: number | null = null) => withAccountQuery("/api/v1/dividends/", accountId),
  dividendsMonthly: (accountId: number | null = null) =>
    withAccountQuery("/api/v1/dividends/monthly", accountId),
  stocks: "/api/v1/stocks/",
  stockSplits: "/api/v1/stock-splits/",

  holdingBySymbol: (symbol: string, accountId: number | null = null) =>
    withAccountQuery(`/api/v1/holdings/?symbol=${symbol}`, accountId),
  transactionsBySymbol: (symbol: string, accountId: number | null = null) =>
    withAccountQuery(`/api/v1/transactions/?symbol=${symbol}`, accountId),
  dividendsBySymbol: (symbol: string, accountId: number | null = null) =>
    withAccountQuery(`/api/v1/dividends/?symbol=${symbol}`, accountId),
  stockSplitsBySymbol: (symbol: string) => `/api/v1/stock-splits/?symbol=${symbol}`,
  priceHistory: (symbol: string, interval: string, limit: number) =>
    `/api/v1/symbols/${symbol}/price-history?interval=${interval}&limit=${limit}`,
  /** 期間・口座で絞り込むため配列キーを使う。refreshSignalは明示的な再取得のトリガ */
  dividendAllocation: (period: string, accountId: number | null, refreshSignal: number) =>
    ["/api/v1/dividends/by-symbol", period, accountId ?? "all", refreshSignal] as const,
} as const
