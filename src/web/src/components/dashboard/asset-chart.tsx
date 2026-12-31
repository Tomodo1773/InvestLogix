import { useMemo, useState } from "react"
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import type { PortfolioHistoryItem } from "@/lib/api/types"
import { formatCurrency, formatPercent, getJstDateParts } from "@/lib/format"

type TimeFrame = "daily" | "monthly" | "yearly"

interface AssetChartProps {
  history: PortfolioHistoryItem[] | undefined
  error?: unknown
  isLoading: boolean
  isAccountFiltered?: boolean
}

export function formatAssetAxisValue(value: number): string {
  const abs = Math.abs(value)
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (abs >= 10_000) {
    const man = value / 10_000
    return `${Number.isInteger(man) ? man : man.toFixed(1)}万`
  }
  return `${Math.round(value).toLocaleString()}`
}

export function filterDataByTimeFrame(
  data: PortfolioHistoryItem[],
  timeFrame: TimeFrame
): PortfolioHistoryItem[] {
  if (!data || data.length === 0) return []

  if (timeFrame === "daily") {
    return data
  }

  const grouped = new Map<string, PortfolioHistoryItem>()

  for (const item of data) {
    const parts = getJstDateParts(item.date)
    if (!parts) continue
    const key = timeFrame === "monthly" ? `${parts.year}-${parts.month}` : parts.year
    grouped.set(key, item)
  }

  return Array.from(grouped.values())
}

function formatAxisDate(dateString: string, timeFrame: TimeFrame): string {
  const parts = getJstDateParts(dateString)
  if (!parts) return dateString
  const shortYear = parts.year.slice(-2)
  const month = Number(parts.month)
  const day = Number(parts.day)
  if (timeFrame === "yearly") return `${parts.year}年`
  return timeFrame === "daily" ? `${shortYear}/${month}/${day}` : `${shortYear}/${month}`
}

function formatFullJstDate(dateString: string): string {
  const parts = getJstDateParts(dateString)
  return parts ? `${parts.year}/${parts.month}/${parts.day}` : dateString
}

export function AssetChart({ history, error, isLoading, isAccountFiltered = false }: AssetChartProps) {
  const [timeFrame, setTimeFrame] = useState<TimeFrame>("monthly")

  const filteredData = useMemo(() => {
    return filterDataByTimeFrame(history || [], timeFrame)
  }, [history, timeFrame])

  const chartData = useMemo(() => {
    return filteredData.map((item) => ({
      ...item,
      rawDate: item.date,
      date: formatAxisDate(item.date, timeFrame),
    }))
  }, [filteredData, timeFrame])

  if (isLoading) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Changes in Assets</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="h-80 animate-pulse rounded bg-muted" />
        </CardContent>
      </Card>
    )
  }

  if (error) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Changes in Assets</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="flex h-80 items-center justify-center text-sm text-destructive">
            資産推移の取得に失敗しました
          </div>
        </CardContent>
      </Card>
    )
  }

  if (!chartData.length) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Changes in Assets</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="flex h-80 items-center justify-center text-center text-sm text-muted-foreground">
            {isAccountFiltered
              ? "この口座の資産推移データはまだありません（記録開始前の可能性があります）"
              : "No data available"}
          </div>
        </CardContent>
      </Card>
    )
  }

  const firstDate = history?.[0]?.date

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between gap-2">
        <div className="space-y-0.5">
          <CardTitle>Changes in Assets</CardTitle>
          {isAccountFiltered && firstDate ? (
            <p className="text-xs text-muted-foreground">記録開始日 {formatFullJstDate(firstDate)} 以降</p>
          ) : null}
        </div>
        <div className="flex gap-1">
          {(["daily", "monthly", "yearly"] as const).map((tf) => (
            <Button
              key={tf}
              variant={timeFrame === tf ? "default" : "outline"}
              size="sm"
              onClick={() => setTimeFrame(tf)}
            >
              {tf === "daily" ? "Daily" : tf === "monthly" ? "Monthly" : "Yearly"}
            </Button>
          ))}
        </div>
      </CardHeader>
      <CardContent className="space-y-6">
        <div className="h-64">
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={chartData} margin={{ top: 5, right: 10, left: 10, bottom: 5 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#E0E0E0" />
              <XAxis dataKey="date" tick={{ fontSize: 12 }} />
              <YAxis yAxisId="left" width={60} tick={{ fontSize: 12 }} tickFormatter={formatAssetAxisValue} />
              <YAxis
                yAxisId="right"
                orientation="right"
                width={50}
                tick={{ fontSize: 12 }}
                tickFormatter={(v) => `${v}%`}
              />
              <Tooltip
                formatter={(value, name) => {
                  const numValue = typeof value === "number" ? value : undefined
                  const strName = typeof name === "string" ? name : undefined
                  if (numValue === undefined) return ["-", strName ?? ""]
                  if (strName === "total_pl_percentage") {
                    return [formatPercent(numValue), "Total P/L %"]
                  }
                  return [formatCurrency(numValue), strName === "total_cost" ? "Total Cost" : "Market Value"]
                }}
              />
              <Line
                yAxisId="left"
                type="monotone"
                dataKey="total_cost"
                stroke="#2196F3"
                strokeWidth={2}
                dot={false}
                name="total_cost"
              />
              <Line
                yAxisId="left"
                type="monotone"
                dataKey="total_market_value"
                stroke="#4CAF50"
                strokeWidth={2}
                dot={false}
                name="total_market_value"
              />
              <Line
                yAxisId="right"
                type="monotone"
                dataKey="total_pl_percentage"
                stroke="#F44336"
                strokeWidth={2}
                dot={false}
                name="total_pl_percentage"
              />
            </LineChart>
          </ResponsiveContainer>
        </div>

        <div className="h-40">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={chartData} margin={{ top: 5, right: 10, left: 10, bottom: 5 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#E0E0E0" />
              <XAxis dataKey="date" tick={{ fontSize: 12 }} />
              <YAxis width={60} tick={{ fontSize: 12 }} tickFormatter={formatAssetAxisValue} />
              <YAxis yAxisId="right" orientation="right" width={50} tick={false} axisLine={false} />
              <Tooltip
                formatter={(value) => {
                  if (typeof value !== "number") return ["-", "Total P/L"]
                  return [formatCurrency(value), "Total P/L"]
                }}
              />
              <ReferenceLine y={0} stroke="#666" />
              <Bar dataKey="total_pl" name="Total P/L">
                {chartData.map((entry) => (
                  <Cell key={entry.rawDate} fill={entry.total_pl >= 0 ? "#4CAF50" : "#F44336"} />
                ))}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </div>
      </CardContent>
    </Card>
  )
}
