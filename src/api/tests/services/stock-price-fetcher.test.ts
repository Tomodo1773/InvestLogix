/** 株価取得のテスト。外部APIの欠けた値を0として保存しないこと */
import { afterAll, afterEach, beforeEach, expect, it } from "vitest"
import { config } from "../../src/config.ts"
import { stocks } from "../../src/db/schema.ts"
import { getRecentPrices, upsertPrices } from "../../src/services/price-history-repo.ts"
import { fetchStockPrices, latestClose, refreshPriceHistory } from "../../src/services/stock-price-fetcher.ts"
import { todayJst } from "../../src/utils/datetime.ts"
import { httpMock, ownerDatabase, resetDatabase } from "../helpers.ts"

const { db, client } = ownerDatabase()
const usStock = { symbol: "AAPL", currency: "USD", security_type: "STOCK" } as const
const jpStock = { symbol: "7203", currency: "JPY", security_type: "STOCK" } as const

beforeEach(async () => {
  await resetDatabase({ db, client })
  await db.insert(stocks).values([
    { ...usStock, name: "Apple", market: "NASDAQ" },
    { ...jpStock, name: "トヨタ自動車", market: "JPX" },
  ])
  config.TIINGO_API_KEY = "test"
  config.JQUANTS_API_KEY = "test"
})
afterEach(() => {
  config.TIINGO_API_KEY = ""
  config.JQUANTS_API_KEY = ""
})
afterAll(() => client.end())

const tiingoReplies = (body: object[]) =>
  httpMock()
    .get("https://api.tiingo.com")
    .intercept({ path: (path) => path.startsWith("/tiingo/daily/aapl/prices") })
    .reply(200, body)

const tiingoRow = (adjClose: number | null) => ({
  date: `${todayJst()}T00:00:00.000Z`,
  adjOpen: 100,
  adjHigh: 110,
  adjLow: 90,
  adjClose,
  adjVolume: 1000,
})

it("外部APIの値が欠けていたら、既存の株価を0で上書きしない（Tiingo）", async () => {
  const today = todayJst()
  await upsertPrices(db, "AAPL", [{ date: today, open: 1, high: 1, low: 1, close: 150, volume: 1 }])
  tiingoReplies([tiingoRow(null)])

  await expect(refreshPriceHistory(db, usStock)).rejects.toThrow("数値として解釈できません")

  expect((await getRecentPrices(db, "AAPL", 1)).map((r) => r.close)).toEqual([150])
})

it("外部APIの値が欠けていたら、既存の株価を0で上書きしない（J-Quants）", async () => {
  const today = todayJst()
  await upsertPrices(db, "7203", [{ date: today, open: 1, high: 1, low: 1, close: 3000, volume: 1 }])
  httpMock()
    .get("https://api.jquants.com")
    .intercept({ path: (path) => path.startsWith("/v2/equities/bars/daily") })
    .reply(200, { data: [{ Date: today, AdjO: 1, AdjH: 1, AdjL: 1, AdjC: null, AdjVo: 1 }] })

  await expect(refreshPriceHistory(db, jpStock)).rejects.toThrow("数値として解釈できません")

  expect((await getRecentPrices(db, "7203", 1)).map((r) => r.close)).toEqual([3000])
})

it("DBに無い新規銘柄は、外部APIから補填して保存し、最新終値を返す", async () => {
  tiingoReplies([tiingoRow(123.45)])

  const prices = await fetchStockPrices(db, usStock, { fallbackToExternal: true })

  expect(latestClose(prices)).toBe(123.45)
  expect(latestClose(await getRecentPrices(db, "AAPL", 7))).toBe(123.45)
})

it("補填で欠けた値を受け取ったら、保存せずに空を返す", async () => {
  tiingoReplies([tiingoRow(null)])

  expect(await fetchStockPrices(db, usStock, { fallbackToExternal: true })).toEqual([])
  expect(await getRecentPrices(db, "AAPL", 7)).toEqual([])
})
