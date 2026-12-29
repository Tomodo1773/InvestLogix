import { ArrowLeft } from "lucide-react"
import { Link, useParams } from "react-router"
import useSWR from "swr"
import { HoldingDividendsSection } from "@/components/holding-detail/HoldingDividendsSection"
import { HoldingNoteSection } from "@/components/holding-detail/HoldingNoteSection"
import { HoldingStockSplitsSection } from "@/components/holding-detail/HoldingStockSplitsSection"
import { HoldingSummarySection } from "@/components/holding-detail/HoldingSummarySection"
import { PriceChart } from "@/components/stock/price-chart"
import { TransactionsTable } from "@/components/transactions/transactions-table"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import {
  getDividendsBySymbol,
  getHoldingBySymbol,
  getStockSplits,
  getTransactionsBySymbol,
} from "@/lib/api/client"
import { SWR_KEYS } from "@/lib/api/keys"
import { formatCurrency, formatCurrencyWithDecimals } from "@/lib/format"
import { useAccountStore } from "@/lib/stores/account-store"

export default function HoldingDetail() {
  const { symbol } = useParams<{ symbol: string }>()
  const selectedAccountId = useAccountStore((state) => state.selectedAccountId)

  const {
    data: holdings,
    isLoading: isLoadingHolding,
    mutate: mutateHolding,
  } = useSWR(symbol ? SWR_KEYS.holdingBySymbol(symbol, selectedAccountId) : null, () =>
    symbol ? getHoldingBySymbol(symbol, selectedAccountId) : null
  )

  const { data: transactions, isLoading: isLoadingTransactions } = useSWR(
    symbol ? SWR_KEYS.transactionsBySymbol(symbol, selectedAccountId) : null,
    () => (symbol ? getTransactionsBySymbol(symbol, selectedAccountId) : null)
  )

  const { data: dividends, isLoading: isLoadingDividends } = useSWR(
    symbol ? SWR_KEYS.dividendsBySymbol(symbol, selectedAccountId) : null,
    () => (symbol ? getDividendsBySymbol(symbol, selectedAccountId) : null)
  )

  const { data: stockSplits, isLoading: isLoadingStockSplits } = useSWR(
    symbol ? SWR_KEYS.stockSplitsBySymbol(symbol) : null,
    () => (symbol ? getStockSplits(symbol) : null)
  )

  const holding = holdings?.[0]

  if (!symbol) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <p className="text-muted-foreground">銘柄が指定されていません</p>
      </div>
    )
  }

  return (
    <div className="mx-auto max-w-7xl space-y-6 p-4 md:p-6">
      <div className="flex items-center gap-2">
        <Link to="/holdings">
          <Button variant="ghost" size="sm">
            <ArrowLeft className="h-4 w-4 mr-1" />
            戻る
          </Button>
        </Link>
      </div>

      {/* 銘柄情報ヘッダー */}
      <Card>
        <CardContent className="pt-6">
          {isLoadingHolding ? (
            <div className="space-y-2">
              <div className="h-8 w-48 animate-pulse rounded bg-muted" />
              <div className="h-6 w-32 animate-pulse rounded bg-muted" />
            </div>
          ) : holding ? (
            <div className="space-y-2">
              <h1 className="text-2xl font-bold">
                {holding.stock_name || symbol} ({symbol})
              </h1>
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-muted-foreground">
                <p className="text-xl">
                  現在価格: {holding.current_price ? formatCurrency(holding.current_price) : "取得中..."}
                </p>
                {holding.currency === "USD" ? (
                  <p className="text-base">
                    {holding.current_price_usd
                      ? formatCurrencyWithDecimals(holding.current_price_usd, "USD")
                      : "-"}
                  </p>
                ) : null}
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              <h1 className="text-2xl font-bold">{symbol}</h1>
              <p className="text-muted-foreground">保有情報が見つかりません</p>
            </div>
          )}
        </CardContent>
      </Card>

      {/* 保有状況サマリ */}
      <HoldingSummarySection holding={holding} isLoading={isLoadingHolding} />

      {/* メモ */}
      <HoldingNoteSection
        symbol={symbol}
        note={holding?.note ?? null}
        isLoading={isLoadingHolding}
        onSaved={() => mutateHolding()}
      />

      {/* 株価グラフ */}
      <PriceChart
        symbol={symbol}
        securityType={holding?.security_type}
        transactions={transactions ?? undefined}
      />

      {/* 取引履歴 */}
      <TransactionsTable
        transactions={transactions ?? undefined}
        isLoading={isLoadingTransactions}
        mode="holding"
      />

      {/* 配当金履歴 */}
      <HoldingDividendsSection dividends={dividends ?? undefined} isLoading={isLoadingDividends} />

      {/* 株式分割履歴 */}
      <HoldingStockSplitsSection stockSplits={stockSplits ?? undefined} isLoading={isLoadingStockSplits} />
    </div>
  )
}
