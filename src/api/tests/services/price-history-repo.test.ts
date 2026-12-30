/** price-history-repo のテスト */
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest"
import { stocks } from "../../src/db/schema.ts"
import {
  getLatestClose,
  getRecentPrices,
  type PriceRow,
  pruneOldPrices,
  upsertPrices,
} from "../../src/services/price-history-repo.ts"
import { addDays, todayJst } from "../../src/utils/datetime.ts"
import { ownerDatabase, resetDatabase } from "../helpers.ts"

const { db, client } = ownerDatabase()

beforeEach(async () => {
  await resetDatabase({ db, client })
  await db.insert(stocks).values({
    symbol: "8058",
    name: "テスト銘柄",
    market: "JPX",
    security_type: "STOCK",
    currency: "JPY",
  })
})
afterEach(() => vi.useRealTimers())
afterAll(() => client.end())

function makeRow(date: string, close = 100.0): PriceRow {
  return { date, open: close, high: close + 5, low: close - 5, close, volume: 10000 }
}

/** JSTの時刻に固定する。DBドライバのタイマーは動かしたまま、日時だけを差し替える */
function freezeTime(iso: string) {
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(new Date(iso))
}

it("upsert した行が getRecentPrices で日付昇順で返ること", async () => {
  const today = todayJst()
  const rows = [0, 1, 2].map((i) => makeRow(addDays(today, -i), 100.0 + i))

  expect(await upsertPrices(db, "8058", rows)).toBe(3)

  const fetched = await getRecentPrices(db, "8058", 5)
  expect(fetched).toHaveLength(3)
  expect(fetched[0].date < fetched[2].date).toBe(true)
})

it("同じ (symbol, date) を再 upsert すると値が上書きされること", async () => {
  const today = todayJst()
  await upsertPrices(db, "8058", [makeRow(today, 100.0)])
  await upsertPrices(db, "8058", [makeRow(today, 200.0)])

  const fetched = await getRecentPrices(db, "8058", 1)
  expect(fetched).toHaveLength(1)
  expect(fetched[0].close).toBe(200.0)
})

it("getLatestClose は最新営業日の close を返すこと", async () => {
  const today = todayJst()
  await upsertPrices(db, "8058", [
    makeRow(addDays(today, -2), 100.0),
    makeRow(addDays(today, -1), 110.0),
    makeRow(today, 120.0),
  ])

  expect(await getLatestClose(db, "8058")).toBe(120.0)
})

it("データが無い銘柄では null を返すこと", async () => {
  expect(await getLatestClose(db, "8058")).toBeNull()
})

it("keepDays を超える行のみ削除されること", async () => {
  const today = todayJst()
  await upsertPrices(db, "8058", [
    makeRow(addDays(today, -30), 100.0),
    makeRow(addDays(today, -10), 110.0),
    makeRow(today, 120.0),
  ])

  expect(await pruneOldPrices(db, "8058", 21)).toBe(1)
  expect(await getRecentPrices(db, "8058", 60)).toHaveLength(2)
})

// JST 2024-12-01 00:30 は UTC では 2024-11-30 15:30。
// UTCで日付を取ると1日前になり、境界が1日ずれる。
const JST_BOUNDARY_NOW = "2024-12-01T00:30:00+09:00"
const BOUNDARY_ROWS = ["2024-11-29", "2024-11-30", "2024-12-01"].map((d) => makeRow(d))

it("JST 0時台でも下限日が JST の日付基準で決まること", async () => {
  // UTC 基準だと threshold が 2024-11-29 になり、11/29 の行まで拾ってしまう
  expect(new Date(JST_BOUNDARY_NOW).toISOString().slice(0, 10)).toBe("2024-11-30")
  freezeTime(JST_BOUNDARY_NOW)
  await upsertPrices(db, "8058", BOUNDARY_ROWS)

  const fetched = await getRecentPrices(db, "8058", 1)
  expect(fetched.map((r) => r.date)).toEqual(["2024-11-30", "2024-12-01"])
})

it("JST 0時台でも削除境界が JST の日付基準で決まること", async () => {
  // UTC 基準だと threshold が 2024-11-29 になり、11/29 の行が削除されずに残る
  freezeTime(JST_BOUNDARY_NOW)
  await upsertPrices(db, "8058", BOUNDARY_ROWS)

  expect(await pruneOldPrices(db, "8058", 1)).toBe(1)

  const remaining = await getRecentPrices(db, "8058", 30)
  expect(remaining.map((r) => r.date)).toEqual(["2024-11-30", "2024-12-01"])
})
