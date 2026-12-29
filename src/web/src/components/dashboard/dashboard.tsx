import { RefreshCw } from "lucide-react"
import { useMemo, useState } from "react"
import useSWR from "swr"
import { Button } from "@/components/ui/button"
import {
  getAccountsNisaSummary,
  getDividendsMonthly,
  getHoldings,
  getPortfolioHistory,
  getPortfolioSummary,
  getTransactionsMonthlySummary,
  getWeeklyPerformance,
} from "@/lib/api/client"
import { SWR_KEYS } from "@/lib/api/keys"
import { useAccountStore } from "@/lib/stores/account-store"
import { buildWeeklyChangeMap } from "@/lib/weekly-performance"
import { AssetChart } from "./asset-chart"
import { DividendAllocationChart } from "./dividend-allocation-chart"
import { DividendChart } from "./dividend-chart"
import { NisaLimitGauge } from "./nisa-limit-gauge"
import { SectorTreemap } from "./sector-treemap"
import { StatCards } from "./stat-cards"
import { TradeChart } from "./trade-chart"
import { WeeklyPerformanceCard } from "./weekly-performance-card"

export function Dashboard() {
  const [refreshCount, setRefreshCount] = useState(0)
  const selectedAccountId = useAccountStore((state) => state.selectedAccountId)
  const currentYear = new Date().getFullYear()

  const {
    data: summary,
    isLoading: summaryLoading,
    mutate: mutateSummary,
  } = useSWR(SWR_KEYS.portfolioSummary(selectedAccountId), () => getPortfolioSummary(selectedAccountId))

  const {
    data: nisaSummaries,
    isLoading: nisaLoading,
    mutate: mutateNisa,
  } = useSWR(SWR_KEYS.accountsNisaSummary(currentYear), () => getAccountsNisaSummary(currentYear))

  const {
    data: history,
    isLoading: historyLoading,
    mutate: mutateHistory,
  } = useSWR(SWR_KEYS.portfolioHistory, getPortfolioHistory)

  const {
    data: trades,
    isLoading: tradesLoading,
    mutate: mutateTrades,
  } = useSWR(SWR_KEYS.transactionsMonthly(selectedAccountId), () =>
    getTransactionsMonthlySummary(selectedAccountId)
  )

  const {
    data: dividends,
    isLoading: dividendsLoading,
    mutate: mutateDividends,
  } = useSWR(SWR_KEYS.dividendsMonthly(selectedAccountId), () => getDividendsMonthly(selectedAccountId))

  const {
    data: weeklyPerformance,
    isLoading: weeklyPerformanceLoading,
    mutate: mutateWeeklyPerformance,
  } = useSWR(SWR_KEYS.weeklyPerformance, getWeeklyPerformance)

  const {
    data: holdings,
    isLoading: holdingsLoading,
    mutate: mutateHoldings,
  } = useSWR(SWR_KEYS.holdings(selectedAccountId), () => getHoldings(selectedAccountId))

  const weeklyChangeMap = useMemo(() => buildWeeklyChangeMap(weeklyPerformance), [weeklyPerformance])

  const isRefreshing =
    summaryLoading ||
    nisaLoading ||
    historyLoading ||
    tradesLoading ||
    dividendsLoading ||
    weeklyPerformanceLoading ||
    holdingsLoading

  const handleRefresh = () => {
    mutateSummary()
    mutateNisa()
    mutateHistory()
    mutateTrades()
    mutateDividends()
    mutateWeeklyPerformance()
    mutateHoldings()
    setRefreshCount((c) => c + 1)
  }

  const isAccountFiltered = selectedAccountId !== null

  return (
    <div className="mx-auto max-w-7xl space-y-6 p-4 md:p-6">
      <div className="flex items-center justify-between">
        <h2 className="text-2xl font-bold">ダッシュボード</h2>
        <Button variant="outline" size="sm" onClick={handleRefresh} disabled={isRefreshing}>
          <RefreshCw className={`h-4 w-4 ${isRefreshing ? "animate-spin" : ""}`} />
          Refresh
        </Button>
      </div>
      <StatCards summary={summary} isLoading={summaryLoading} />
      <NisaLimitGauge
        summaries={nisaSummaries}
        selectedAccountId={selectedAccountId}
        isLoading={nisaLoading}
      />
      <AssetChart history={history} isLoading={historyLoading} showAllAccountsBadge={isAccountFiltered} />
      <div className="hidden md:block">
        <SectorTreemap data={holdings} isLoading={holdingsLoading} weeklyChangeMap={weeklyChangeMap} />
      </div>
      <div className="grid gap-6 lg:grid-cols-2">
        <WeeklyPerformanceCard
          performers={weeklyPerformance?.top_performers}
          direction="top"
          isLoading={weeklyPerformanceLoading}
          showAllAccountsBadge={isAccountFiltered}
        />
        <WeeklyPerformanceCard
          performers={weeklyPerformance?.bottom_performers}
          direction="bottom"
          isLoading={weeklyPerformanceLoading}
          showAllAccountsBadge={isAccountFiltered}
        />
      </div>
      <div className="grid gap-6 lg:grid-cols-2">
        <TradeChart data={trades} isLoading={tradesLoading} />
        <DividendChart data={dividends} isLoading={dividendsLoading} />
      </div>
      <DividendAllocationChart
        monthlyDividends={dividends}
        accountId={selectedAccountId}
        refreshSignal={refreshCount}
      />
    </div>
  )
}
