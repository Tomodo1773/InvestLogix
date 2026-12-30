/** 週足・月足の集計のテスト。期待値は現行実装（pandas の resample）の出力 */
import { expect, it } from "vitest"
import { aggregateToMonthly, aggregateToWeekly } from "../../src/services/price-history.ts"

// 金曜・月〜金・月火・翌月1日（間に値の無い週を挟む）
const days = [
  "2024-01-26",
  "2024-01-29",
  "2024-01-30",
  "2024-01-31",
  "2024-02-01",
  "2024-02-02",
  "2024-02-05",
  "2024-02-06",
  "2024-03-01",
]
const daily = days.map((date, i) => ({
  date,
  open: 100 + i,
  high: 110 + i * 2,
  low: 90 - i,
  close: 105 + i,
  volume: 1000 * (i + 1),
}))

it("週足は火曜〜月曜を1本にまとめ、月曜の日付を付ける（値の無い週は出さない）", () => {
  expect(aggregateToWeekly(daily)).toEqual([
    { date: "2024-01-29", open: 100, high: 112, low: 89, close: 106, volume: 3000 },
    { date: "2024-02-05", open: 102, high: 122, low: 84, close: 111, volume: 25000 },
    { date: "2024-02-12", open: 107, high: 124, low: 83, close: 112, volume: 8000 },
    { date: "2024-03-04", open: 108, high: 126, low: 82, close: 113, volume: 9000 },
  ])
})

it("月足は月ごとにまとめ、月初の日付を付ける", () => {
  expect(aggregateToMonthly(daily)).toEqual([
    { date: "2024-01-01", open: 100, high: 116, low: 87, close: 108, volume: 10000 },
    { date: "2024-02-01", open: 104, high: 124, low: 83, close: 112, volume: 26000 },
    { date: "2024-03-01", open: 108, high: 126, low: 82, close: 113, volume: 9000 },
  ])
})

it("データが無ければ空", () => {
  expect(aggregateToWeekly([])).toEqual([])
  expect(aggregateToMonthly([])).toEqual([])
})

it("入力の並びが日付順でなくても、日付順に並べてからまとめる", () => {
  const shuffled = [...daily].reverse()

  expect(aggregateToWeekly(shuffled)).toEqual(aggregateToWeekly(daily))
  expect(aggregateToMonthly(shuffled)).toEqual(aggregateToMonthly(daily))
})
