import { AlertCircle } from "lucide-react"
import { useMemo } from "react"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Progress } from "@/components/ui/progress"
import type { AccountNisaSummary } from "@/lib/api/types"
import { formatNisaType } from "@/lib/format"

interface NisaLimitGaugeProps {
  summaries: AccountNisaSummary[] | undefined
  selectedAccountId?: number | null
  isLoading: boolean
}

function LifetimeGauge({
  used,
  limit,
  pendingRelease,
  label,
  colorClass,
}: {
  used: number
  limit: number
  pendingRelease: number
  label: string
  colorClass: string
}) {
  return (
    <div className="space-y-1">
      <Progress value={Math.round(used)} max={Math.round(limit)} label={label} colorClass={colorClass} />
      {pendingRelease > 0 ? (
        <p className="text-xs text-muted-foreground">
          ※ うち ¥{Math.round(pendingRelease).toLocaleString()} は翌年枠復活予定
        </p>
      ) : null}
    </div>
  )
}

function availableToBuy(item: AccountNisaSummary) {
  const lifetimeRemaining = Math.max(0, item.lifetime_limit - item.lifetime_used)
  const annualRemaining = Math.max(
    0,
    item.growth_limit + item.accumulation_limit - (item.growth_used + item.accumulation_used)
  )
  const totalBuyable = Math.min(annualRemaining, lifetimeRemaining)
  if (item.growth_limit <= 0) {
    return { totalBuyable, growthBuyable: 0 }
  }
  const growthBuyable = Math.min(
    Math.max(0, item.growth_limit - item.growth_used),
    Math.max(0, item.lifetime_growth_limit - item.lifetime_growth_used),
    totalBuyable
  )
  return { totalBuyable, growthBuyable }
}

export function NisaLimitGauge({ summaries, selectedAccountId = null, isLoading }: NisaLimitGaugeProps) {
  const visibleSummaries = useMemo(() => {
    if (!summaries || summaries.length === 0) return []
    if (selectedAccountId !== null) {
      return summaries.filter((item) => item.account_id === selectedAccountId)
    }
    return summaries
  }, [summaries, selectedAccountId])

  if (isLoading) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>NISA投資枠</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="h-32 animate-pulse rounded bg-muted" />
        </CardContent>
      </Card>
    )
  }

  const displayYear = visibleSummaries[0]?.year

  return (
    <Card>
      <CardHeader className="space-y-1">
        <CardTitle>
          {displayYear ? `NISA投資枠（${displayYear}年・概算・受渡日基準）` : "NISA投資枠"}
        </CardTitle>
        <p className="text-xs text-muted-foreground">
          外貨建て決済は日次終値換算のため証券会社のTTS基準額と差が出る場合があります。各ゲージはそれぞれ独立した上限です。
        </p>
      </CardHeader>
      <CardContent>
        {visibleSummaries.length === 0 ? (
          <p className="text-sm text-muted-foreground">表示できる口座がありません</p>
        ) : (
          <div className="space-y-6">
            {visibleSummaries.map((item) => {
              const isBeforeStart =
                item.growth_limit <= 0 && item.accumulation_limit <= 0 && item.lifetime_limit <= 0
              const { totalBuyable, growthBuyable } = availableToBuy(item)
              return (
                <div key={item.account_id} className="space-y-4 border-b pb-5 last:border-b-0 last:pb-0">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <h3 className="text-sm font-semibold">{item.account_name}</h3>
                      <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                        {formatNisaType(item.nisa_type)}
                      </span>
                    </div>
                    {!isBeforeStart ? (
                      <p className="text-xs text-muted-foreground">
                        買付可能目安: ¥{Math.round(totalBuyable).toLocaleString()}
                        {item.growth_limit > 0
                          ? `（うち成長枠 ¥${Math.round(growthBuyable).toLocaleString()}）`
                          : ""}
                      </p>
                    ) : null}
                  </div>
                  {item.warnings.length > 0 ? (
                    <Alert variant="destructive">
                      <AlertCircle className="h-4 w-4" />
                      <AlertDescription>
                        <ul className="list-disc space-y-1 pl-4 text-xs">
                          {item.warnings.map((warning) => (
                            <li key={warning}>{warning}</li>
                          ))}
                        </ul>
                      </AlertDescription>
                    </Alert>
                  ) : null}
                  {isBeforeStart ? (
                    <p className="text-sm text-muted-foreground">
                      制度開始前（
                      {item.nisa_type === "minor" ? "こどもNISAは2027年1月開始" : "新NISAは2024年1月開始"}）
                    </p>
                  ) : (
                    <>
                      <div className="space-y-4">
                        {item.growth_limit > 0 ? (
                          <Progress
                            value={Math.round(item.growth_used)}
                            max={Math.round(item.growth_limit)}
                            label="成長投資枠"
                            colorClass="bg-green-600"
                          />
                        ) : null}
                        <Progress
                          value={Math.round(item.accumulation_used)}
                          max={Math.round(item.accumulation_limit)}
                          label={item.nisa_type === "minor" ? "こどもNISA つみたて投資枠" : "つみたて投資枠"}
                          colorClass="bg-teal-600"
                        />
                      </div>
                      <div className="space-y-3 border-t border-dashed pt-4">
                        <p className="text-xs font-medium text-muted-foreground">
                          非課税保有限度額（生涯・簿価残高）
                        </p>
                        <LifetimeGauge
                          used={item.lifetime_used}
                          limit={item.lifetime_limit}
                          pendingRelease={item.lifetime_pending_release}
                          label="生涯枠合計"
                          colorClass="bg-blue-600"
                        />
                        {item.lifetime_growth_limit > 0 ? (
                          <LifetimeGauge
                            used={item.lifetime_growth_used}
                            limit={item.lifetime_growth_limit}
                            pendingRelease={item.lifetime_growth_pending_release}
                            label="うち成長投資枠（生涯）"
                            colorClass="bg-emerald-600"
                          />
                        ) : null}
                      </div>
                    </>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </CardContent>
    </Card>
  )
}
