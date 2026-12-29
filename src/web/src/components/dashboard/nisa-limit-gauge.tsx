import { useMemo } from "react"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Progress } from "@/components/ui/progress"
import type { AccountNisaSummary } from "@/lib/api/types"
import { formatNisaType } from "@/lib/format"

interface NisaLimitGaugeProps {
  summaries: AccountNisaSummary[] | undefined
  selectedAccountId?: number | null
  isLoading: boolean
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

  const displayYear = visibleSummaries[0]?.year ?? new Date().getFullYear()

  return (
    <Card>
      <CardHeader>
        <CardTitle>NISA投資枠（{displayYear}年・受渡日基準）</CardTitle>
      </CardHeader>
      <CardContent>
        {visibleSummaries.length === 0 ? (
          <p className="text-sm text-muted-foreground">表示できる口座がありません</p>
        ) : (
          <div className="space-y-6">
            {visibleSummaries.map((item) => (
              <div key={item.account_id} className="space-y-4 border-b pb-5 last:border-b-0 last:pb-0">
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-semibold">{item.account_name}</h3>
                  <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                    {formatNisaType(item.nisa_type)}
                  </span>
                </div>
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
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  )
}
