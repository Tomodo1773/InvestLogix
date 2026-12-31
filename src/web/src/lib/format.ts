export function formatCurrency(value: number | string, currency: string = "JPY"): string {
  const numValue = typeof value === "string" ? parseFloat(value) : value
  if (Number.isNaN(numValue)) {
    return new Intl.NumberFormat("ja-JP", {
      style: "currency",
      currency,
      minimumFractionDigits: 0,
      maximumFractionDigits: 0,
    }).format(0)
  }
  return new Intl.NumberFormat("ja-JP", {
    style: "currency",
    currency,
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(numValue)
}

export function formatCurrencyWithDecimals(value: number | string, currency: string = "JPY"): string {
  const numValue = typeof value === "string" ? parseFloat(value) : value
  if (Number.isNaN(numValue)) {
    return new Intl.NumberFormat("ja-JP", {
      style: "currency",
      currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(0)
  }
  return new Intl.NumberFormat("ja-JP", {
    style: "currency",
    currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(numValue)
}

export function formatPercent(value: number | string | null | undefined): string {
  if (value === null || value === undefined) {
    return "0.0%"
  }
  const numValue = typeof value === "string" ? parseFloat(value) : value
  if (Number.isNaN(numValue)) {
    return "0.0%"
  }
  return `${numValue >= 0 ? "+" : ""}${numValue.toFixed(1)}%`
}

export function formatPercentOrDash(value: number | string | null | undefined): string {
  if (value === null || value === undefined) {
    return "-"
  }
  return formatPercent(value)
}

export function formatYearMonth(year: number, month: number): string {
  return `${year}/${month.toString().padStart(2, "0")}`
}

export function getPLColorClass(value: number | null | undefined): string {
  if (value === null || value === undefined) return ""
  return value >= 0 ? "text-success" : "text-destructive"
}

export function formatDate(dateString: string | null): string {
  if (dateString === null) return ""
  const date = new Date(dateString)
  if (Number.isNaN(date.getTime())) {
    return ""
  }
  return date.toLocaleDateString("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  })
}

export function formatNisaType(nisaType: "adult" | "minor"): string {
  return nisaType === "minor" ? "こどもNISA" : "成人NISA"
}

const jstDatePartsFormatter = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
})

/** 日時文字列を JST の { year, month, day } に分解する（ブラウザTZに依存させない） */
export function getJstDateParts(dateString: string): { year: string; month: string; day: string } | null {
  const date = new Date(dateString)
  if (Number.isNaN(date.getTime())) return null
  const parts = jstDatePartsFormatter.formatToParts(date)
  const pick = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? ""
  return { year: pick("year"), month: pick("month"), day: pick("day") }
}
