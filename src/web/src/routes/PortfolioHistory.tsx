import { RefreshCw } from "lucide-react"
import useSWR from "swr"
import { PortfolioHistoryTable } from "@/components/portfolio-history/portfolio-history-table"
import { Button } from "@/components/ui/button"
import { getPortfolioHistory } from "@/lib/api/client"
import { SWR_KEYS } from "@/lib/api/keys"
import { useAccountStore } from "@/lib/stores/account-store"

export default function PortfolioHistory() {
  const selectedAccountId = useAccountStore((state) => state.selectedAccountId)
  const {
    data: history,
    error,
    isLoading,
    mutate,
  } = useSWR(SWR_KEYS.portfolioHistory(selectedAccountId), () => getPortfolioHistory(selectedAccountId))

  const handleRefresh = () => {
    mutate()
  }

  return (
    <div className="mx-auto max-w-7xl space-y-6 p-4 md:p-6">
      <div className="flex items-center justify-between">
        <h2 className="text-2xl font-bold">資産推移</h2>
        <Button variant="outline" size="sm" onClick={handleRefresh} disabled={isLoading}>
          <RefreshCw className={`h-4 w-4 ${isLoading ? "animate-spin" : ""}`} />
          Refresh
        </Button>
      </div>
      {error ? (
        <p className="text-sm text-destructive">資産推移の取得に失敗しました</p>
      ) : selectedAccountId !== null && !isLoading && history?.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          この口座の資産推移データはまだありません（記録開始前の可能性があります）
        </p>
      ) : (
        <PortfolioHistoryTable history={history} isLoading={isLoading} />
      )}
    </div>
  )
}
