/** 株価時系列（日足・週足・月足）の組み立て */
import { addDays } from "../utils/datetime.ts"
import { compareText } from "../utils/text.ts"
import type { PriceRow } from "./price-history-repo.ts"

export type PriceDataPoint = Omit<PriceRow, "volume"> & { volume: number }

/** 足の区切り（その日が属する期間のラベル日）を返す関数 */
type PeriodLabel = (date: string) => string

/**
 * 週足のラベル: その日以降で最初の月曜日（pandas の resample("W-MON") と同じ）
 * 火曜〜翌月曜を1本にまとめ、月曜の日付を付ける
 */
const weekEndingMonday: PeriodLabel = (date) => {
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay() // 0=日 1=月
  return addDays(date, (8 - weekday) % 7)
}

/** 月足のラベル: その月の1日（pandas の resample("MS") と同じ） */
const monthStart: PeriodLabel = (date) => `${date.slice(0, 7)}-01`

/** 日足を期間ごとに 始値=最初・高値=最大・安値=最小・終値=最後・出来高=合計 でまとめる */
function aggregate(data: PriceDataPoint[], label: PeriodLabel): PriceDataPoint[] {
  const bars = new Map<string, PriceDataPoint>()
  // 始値・終値を取り違えないよう、取得元の並びに頼らず日付順にしてからまとめる
  for (const row of data.toSorted((a, b) => compareText(a.date, b.date))) {
    const key = label(row.date)
    const bar = bars.get(key)
    if (!bar) {
      bars.set(key, { ...row, date: key })
      continue
    }
    bar.high = Math.max(bar.high, row.high)
    bar.low = Math.min(bar.low, row.low)
    bar.close = row.close
    bar.volume += row.volume
  }
  return [...bars.values()]
}

/** 日次データを週次データに集計 */
export function aggregateToWeekly(data: PriceDataPoint[]): PriceDataPoint[] {
  return aggregate(data, weekEndingMonday)
}

/** 日次データを月次データに集計 */
export function aggregateToMonthly(data: PriceDataPoint[]): PriceDataPoint[] {
  return aggregate(data, monthStart)
}
