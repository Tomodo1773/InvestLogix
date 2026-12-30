/**
 * 画面で使う応答の型。すべて API のルート定義から導いた client.ts の戻り値に名前を付けただけで、手書きしない
 */
import type * as client from "./client"

type Data<F extends (...args: never[]) => Promise<unknown>> = Awaited<ReturnType<F>>
type Item<F extends (...args: never[]) => Promise<unknown[]>> = Data<F>[number]

export type { PriceHistoryInterval } from "./client"

export type Account = Item<typeof client.getAccounts>
export type AccountNisaSummary = Item<typeof client.getAccountsNisaSummary>
export type PortfolioSummary = Data<typeof client.getPortfolioSummary>
export type PortfolioHistoryItem = Item<typeof client.getPortfolioHistory>
export type WeeklyPerformanceResponse = Data<typeof client.getWeeklyPerformance>
export type StockWeeklyPerformance = WeeklyPerformanceResponse["all_performers"][number]
export type Holding = Item<typeof client.getHoldings>
export type Transaction = Item<typeof client.getTransactions>
/** 含み損益付きの一覧（含み損益の項目は include_unrealized_pl のときだけ付く） */
export type TransactionWithPL = Item<typeof client.getTransactionsBySymbol>
export type MonthlySummaryItem = Item<typeof client.getTransactionsMonthlySummary>
export type Dividend = Item<typeof client.getDividends>
export type MonthlyDividendItem = Item<typeof client.getDividendsMonthly>
export type DividendBySymbolItem = Item<typeof client.getDividendAllocation>
export type Stock = Item<typeof client.getStocks>
export type PriceHistoryResponse = Data<typeof client.getPriceHistory>
export type PriceDataPoint = PriceHistoryResponse["data"][number]
export type StockSplit = Item<typeof client.getStockSplits>
export type ImportPreviewResponse = Data<typeof client.uploadCsvForPreview>
export type CsvTransactionPreview = ImportPreviewResponse["new_transactions"][number]
export type DividendImportPreviewResponse = Data<typeof client.uploadDividendCsvForPreview>
export type CsvDividendPreview = DividendImportPreviewResponse["new_dividends"][number]
