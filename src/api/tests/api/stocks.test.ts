/** 銘柄マスターAPIのテスト（現行 test_stocks.py の移植） */
import { eq } from "drizzle-orm"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { stocks } from "../../src/db/schema.ts"
import { ownerDatabase, resetDatabase } from "../helpers.ts"
import {
  authUser,
  body,
  call,
  external,
  setupJapaneseStock,
  setupUsStock,
  useExternalApis,
} from "./fixtures.ts"

const owner = ownerDatabase()
useExternalApis()
beforeEach(() => resetDatabase(owner))
afterAll(() => owner.client.end())

describe("POST /api/v1/stocks", () => {
  it("日本株を登録できること", async () => {
    await authUser()

    const res = await call("POST", "/api/v1/stocks/", { symbol: "8058" })

    expect(res.status).toBe(200)
    expect(await body(res)).toMatchObject({
      symbol: "8058",
      name: "三菱商事",
      market: "JPX",
      security_type: "STOCK",
    })
  })

  it("米国株を登録できること（OVERVIEWだけを呼ぶ）", async () => {
    await authUser()

    const res = await call("POST", "/api/v1/stocks/", { symbol: "AAPL" })

    expect(res.status).toBe(200)
    expect(await body(res)).toMatchObject({
      symbol: "AAPL",
      name: "Apple Inc",
      market: "NASDAQ",
      security_type: "STOCK",
    })
    expect(external.calls).toMatchObject({ overview: ["AAPL"], search: [] })
  })

  it("OVERVIEWで取れない米国ETFは、銘柄検索で登録すること", async () => {
    await authUser()
    external.overview = {}

    const res = await call("POST", "/api/v1/stocks/", { symbol: "SPYD" })

    expect(res.status).toBe(200)
    expect(await body(res)).toMatchObject({
      symbol: "SPYD",
      name: "SPDR(R) PORTFOLIO S&P 500 HIGH DIVIDEND ETF",
      market: "United States",
      security_type: "ETF",
    })
    expect(external.calls).toMatchObject({ overview: ["SPYD"], search: ["SPYD"] })
  })

  it("投資信託を登録できること", async () => {
    await authUser()

    const res = await call("POST", "/api/v1/stocks/", { symbol: "JP90C000J569" })

    expect(res.status).toBe(200)
    expect(await body(res)).toMatchObject({
      symbol: "JP90C000J569",
      market: "JPX",
      security_type: "FUND",
      currency: "USD",
    })
  })

  it("登録済みの銘柄は外部APIを呼ばずにそのまま返すこと", async () => {
    await authUser()
    const first = await body(await call("POST", "/api/v1/stocks/", { symbol: "AAPL" }))
    expect(external.calls).toMatchObject({ overview: ["AAPL"], search: [] })
    external.calls.overview = []

    const res = await call("POST", "/api/v1/stocks/", { symbol: "AAPL" })

    expect(res.status).toBe(200)
    const second = await body(res)
    expect(second).toEqual(first)
    expect(second).toMatchObject({
      symbol: "AAPL",
      name: "Apple Inc",
      market: "NASDAQ",
      security_type: "STOCK",
      currency: "USD",
    })
    expect(external.calls).toMatchObject({ overview: [], search: [] })
  })
})

describe("GET /api/v1/stocks", () => {
  it("登録済みの銘柄一覧を返すこと", async () => {
    const { accountId } = await authUser()
    await setupJapaneseStock(accountId)
    await setupUsStock(accountId)

    const res = await call("GET", "/api/v1/stocks/")

    expect(res.status).toBe(200)
    const data: { symbol: string }[] = await body(res)
    expect(data.length).toBeGreaterThanOrEqual(2)
    const bySymbol = Object.fromEntries(data.map((s) => [s.symbol, s]))
    expect(bySymbol["8058"]).toMatchObject({
      name: "三菱商事",
      market: "JPX",
      security_type: "STOCK",
      currency: "JPY",
    })
    expect(bySymbol.AAPL).toMatchObject({
      name: "Apple Inc",
      market: "NASDAQ",
      security_type: "STOCK",
      currency: "USD",
    })
  })
})

describe("PUT /api/v1/stocks/:symbol", () => {
  it("登録済みの米国株を外部APIから取り直して更新すること", async () => {
    await authUser()
    await call("POST", "/api/v1/stocks/", { symbol: "AAPL" })
    external.overview = { Name: "Apple Inc (Updated)", Exchange: "NASDAQ", Sector: "Technology" }

    const res = await call("PUT", "/api/v1/stocks/AAPL")

    expect(res.status).toBe(200)
    expect(await body(res)).toMatchObject({ symbol: "AAPL", name: "Apple Inc (Updated)" })
  })

  it("未登録の投資信託は新規登録時にJPYになり、更新時は既存の通貨を維持すること", async () => {
    await authUser()
    const created = await call("POST", "/api/v1/stocks/", { symbol: "JP90C000XXXX" })
    expect(created.status).toBe(200)
    expect(await body(created)).toMatchObject({ symbol: "JP90C000XXXX", currency: "JPY" })
    await owner.db.update(stocks).set({ currency: "USD" }).where(eq(stocks.symbol, "JP90C000XXXX"))

    const res = await call("PUT", "/api/v1/stocks/JP90C000XXXX")

    expect(res.status).toBe(200)
    expect(await body(res)).toMatchObject({ symbol: "JP90C000XXXX", currency: "USD" })
  })

  it("未登録の銘柄は404を返すこと", async () => {
    await authUser()

    const res = await call("PUT", "/api/v1/stocks/ZZZZ")

    expect(res.status).toBe(404)
  })
})

describe("外部APIの異常とDBの障害の区別", () => {
  it("外部APIが値を返さなければ404にすること", async () => {
    await authUser()
    external.overview = { Information: "rate limit" }

    const res = await call("POST", "/api/v1/stocks/", { symbol: "AAPL" })

    expect(res.status).toBe(404)
  })

  it("DBへの保存に失敗したら、銘柄が無いことにせず500にすること", async () => {
    await authUser()
    // 銘柄名が列の長さを超え、DBが拒否する
    external.overview = { Name: "x".repeat(200), Exchange: "NASDAQ", Sector: "Technology" }

    const res = await call("POST", "/api/v1/stocks/", { symbol: "AAPL" })

    expect(res.status).toBe(500)
    expect(await body(res)).toEqual({ detail: "Internal Server Error" })
  })
})
