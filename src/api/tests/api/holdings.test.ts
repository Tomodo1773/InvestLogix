/** 保有銘柄APIのテスト（現行 test_holdings.py の移植） */
import { eq, sql } from "drizzle-orm"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { withUserTransaction } from "../../src/db/index.ts"
import { dividends, holdings, priceHistory } from "../../src/db/schema.ts"
import { prefetchQuotes, updateAllHoldingsPl } from "../../src/services/holding-service.ts"
import { ownerDatabase, resetDatabase } from "../helpers.ts"
import {
  authUser,
  body,
  call,
  createTransaction,
  external,
  setupJapaneseStock,
  setupUsStock,
  trade,
  USDJPY,
  useExternalApis,
} from "./fixtures.ts"

const owner = ownerDatabase()
useExternalApis()
beforeEach(() => resetDatabase(owner))
afterAll(() => owner.client.end())

describe("POST /api/v1/holdings/:symbol/recalculate", () => {
  it("日本株の損益を再計算し、口座別の内訳を返すこと", async () => {
    const { accountId } = await authUser()
    await setupJapaneseStock(accountId)

    const res = await call("POST", "/api/v1/holdings/8058/recalculate")

    expect(res.status).toBe(200)
    const data = await body(res)
    expect(data).toMatchObject({ symbol: "8058", quantity: 100 })
    // 取得単価と現在値がどちらも3000円
    expect(data).toMatchObject({
      current_price: 3000,
      market_value: 300000,
      unrealized_pl: 0,
      unrealized_pl_percentage: 0,
      total_pl: 0,
      total_pl_percentage: 0,
    })
    expect(data.account_holdings).toEqual([
      { account_id: accountId, account_name: "自分", account_type: "NISA(成長投資枠)", quantity: 100 },
    ])
  })

  it("米国株の損益を再計算すること（銘柄の登録は取引登録時の1回だけ）", async () => {
    const { accountId } = await authUser()
    await setupUsStock(accountId)

    const res = await call("POST", "/api/v1/holdings/AAPL/recalculate")

    expect(res.status).toBe(200)
    const data = await body(res)
    expect(data).toMatchObject({ symbol: "AAPL", quantity: 10 })
    // 240ドル × 150円 = 36000円。取得単価36054円との差 -54円 × 10株
    expect(data).toMatchObject({
      current_price: 36000,
      current_price_usd: 240,
      market_value: 360000,
      market_value_usd: 2400,
      unrealized_pl: -540,
      unrealized_pl_percentage: expect.closeTo((-540 / 360540) * 100, 9),
      total_pl: -540,
    })
    expect(external.calls.overview).toEqual(["AAPL"])
  })

  it("保存されている実現損益がずれていても、再計算で取引から作り直すこと", async () => {
    const { accountId } = await authUser()
    await createTransaction(accountId, trade("8058", "buy", 10, 3000, "2024-01-01T00:00:00"))
    await createTransaction(accountId, trade("8058", "sell", 5, 3500, "2024-02-01T00:00:00"))
    await owner.db.update(holdings).set({ realized_pl: 0 }).where(eq(holdings.symbol, "8058"))

    const res = await call("POST", "/api/v1/holdings/8058/recalculate")

    expect(res.status).toBe(200)
    expect((await body(res)).realized_pl).toBe(2500)
  })

  it("株価が取れない上場廃止銘柄でも、含み損益と全体損益を計算すること", async () => {
    const { user, accountId } = await authUser()
    external.jpPrices = []
    await createTransaction(accountId, trade("8058", "buy", 10, 3000, "2024-01-01T00:00:00"))
    await createTransaction(accountId, trade("8058", "sell", 5, 3500, "2024-02-01T00:00:00"))
    await owner.db.insert(dividends).values({
      user_id: user.user_id,
      account_id: accountId,
      symbol: "8058",
      payment_date: "2024-03-01T00:00:00+09:00",
      shares_owned: 5,
      total_amount: 1000,
      tax: 200,
      fee: 0,
    })

    const res = await call("POST", "/api/v1/holdings/8058/recalculate")

    expect(res.status).toBe(200)
    expect(await body(res)).toMatchObject({
      quantity: 5,
      current_price: 0,
      market_value: 0,
      realized_pl: 2500,
      total_dividend: 800,
      total_cost: 15000,
      // 評価額0 - 取得原価15000
      unrealized_pl: -15000,
      // 含み損益 -15000 + 実現損益 2500 + 配当 800
      total_pl: -11700,
    })
  })

  it("保有していない銘柄は404を返すこと", async () => {
    await authUser()

    const res = await call("POST", "/api/v1/holdings/8058/recalculate")

    expect(res.status).toBe(404)
    expect((await body(res)).detail).toBe("Symbol 8058 not found in user's holdings")
  })
})

describe("GET /api/v1/holdings", () => {
  it("銘柄名・証券種別・通貨・国・業種と、預り区分ごとの内訳を返すこと", async () => {
    const { accountId } = await authUser()
    await setupJapaneseStock(accountId)
    await createTransaction(accountId, trade("8058", "buy", 30, 3000, "2024-01-02T00:00:00", "特定"))
    await createTransaction(accountId, trade("8058", "sell", 10, 3200, "2024-01-03T00:00:00", "特定"))

    const res = await call("GET", "/api/v1/holdings/")

    expect(res.status).toBe(200)
    const data: { symbol: string }[] = await body(res)
    expect(data.find((h) => h.symbol === "8058")).toMatchObject({
      stock_name: "三菱商事",
      security_type: "STOCK",
      currency: "JPY",
      country: "JP",
      sector_name: "商社・卸売",
      account_holdings: [
        { account_id: accountId, account_name: "自分", account_type: "NISA(成長投資枠)", quantity: 100 },
        { account_id: accountId, account_name: "自分", account_type: "特定", quantity: 20 },
      ],
    })
  })

  it("米国株は国がUS、業種がGICSセクターになること", async () => {
    const { accountId } = await authUser()
    await setupUsStock(accountId)

    const data: { symbol: string }[] = await body(await call("GET", "/api/v1/holdings/"))

    expect(data.find((h) => h.symbol === "AAPL")).toMatchObject({ country: "US", sector_name: "Technology" })
  })
})

describe("POST /api/v1/holdings/recalculate-all", () => {
  it("全銘柄をDBの最新株価で再計算すること", async () => {
    const { accountId } = await authUser()
    await setupJapaneseStock(accountId)
    await setupUsStock(accountId)
    // 日次バッチで株価が更新された状態
    await owner.db
      .update(priceHistory)
      .set({ close: sql`CASE WHEN ${priceHistory.symbol} = '8058' THEN 3100 ELSE 250 END` })

    const res = await call("POST", "/api/v1/holdings/recalculate-all")

    expect(res.status).toBe(200)
    const data: { symbol: string }[] = await body(res)
    expect(data).toHaveLength(2)
    const bySymbol = Object.fromEntries(data.map((h) => [h.symbol, h]))
    expect(bySymbol["8058"]).toMatchObject({ current_price: 3100, market_value: 3100 * 100 })
    expect(bySymbol.AAPL).toMatchObject({ current_price: 250 * USDJPY, market_value: 250 * USDJPY * 10 })
    for (const holding of data) {
      expect(holding).toHaveProperty("unrealized_pl", expect.any(Number))
      expect(holding).toHaveProperty("unrealized_pl_percentage", expect.any(Number))
    }
  })
})

describe("updateAllHoldingsPl", () => {
  it("トランザクションの外で先に取った為替で、米国株の円建て現在値を出すこと", async () => {
    const { user, accountId } = await authUser()
    await setupUsStock(accountId)
    const quotes = { usdjpy: async () => 100, fundPrice: async () => 0 }

    await withUserTransaction(user.user_id, (tx) => updateAllHoldingsPl(tx, user.user_id, quotes))

    const [holding] = await owner.db.select().from(holdings).where(eq(holdings.symbol, "AAPL"))
    expect(holding.current_price).toBeCloseTo((holding.current_price_usd ?? 0) * 100)
  })

  it("株価が取れなかった銘柄を失敗として返すこと", async () => {
    const { user, accountId } = await authUser()
    await setupJapaneseStock(accountId)
    await setupUsStock(accountId)
    await owner.db.delete(priceHistory).where(eq(priceHistory.symbol, "AAPL"))

    const quotes = await prefetchQuotes(user.user_id)
    const result = await withUserTransaction(user.user_id, (tx) =>
      updateAllHoldingsPl(tx, user.user_id, quotes)
    )

    expect(result).toEqual({ updatedSymbols: ["8058", "AAPL"], failedSymbols: ["AAPL"] })
  })

  it("数量が0の銘柄は株価を取らず、失敗に含めないこと（売却済み銘柄で誤って通知しない）", async () => {
    const { user, accountId } = await authUser()
    await setupUsStock(accountId)
    await createTransaction(accountId, {
      ...trade("AAPL", "sell", 10, 37500, "2024-02-01T00:00:00"),
      usd_price: "250.0",
    })
    await owner.db.delete(priceHistory).where(eq(priceHistory.symbol, "AAPL"))

    const quotes = await prefetchQuotes(user.user_id)
    const result = await withUserTransaction(user.user_id, (tx) =>
      updateAllHoldingsPl(tx, user.user_id, quotes)
    )

    expect(result.failedSymbols).not.toContain("AAPL")
  })
})

describe("PUT /api/v1/holdings/:symbol/note", () => {
  it("メモを更新し、一覧でも取れること", async () => {
    const { accountId } = await authUser()
    await setupJapaneseStock(accountId)

    const res = await call("PUT", "/api/v1/holdings/8058/note", { note: "総合商社。資源価格と配当に期待。" })

    expect(res.status).toBe(200)
    expect(await body(res)).toMatchObject({
      symbol: "8058",
      note: "総合商社。資源価格と配当に期待。",
      stock_name: "三菱商事",
    })
    const [listed] = await body(await call("GET", "/api/v1/holdings/?symbol=8058"))
    expect(listed.note).toBe("総合商社。資源価格と配当に期待。")
  })

  it("null を送るとメモを消すこと", async () => {
    const { accountId } = await authUser()
    await setupJapaneseStock(accountId)
    await call("PUT", "/api/v1/holdings/8058/note", { note: "あとで消す" })

    const res = await call("PUT", "/api/v1/holdings/8058/note", { note: null })

    expect(res.status).toBe(200)
    expect((await body(res)).note).toBeNull()
  })

  it("保有していない銘柄は404を返すこと", async () => {
    await authUser()

    const res = await call("PUT", "/api/v1/holdings/UNKNOWN/note", { note: "test" })

    expect(res.status).toBe(404)
  })

  it("2000文字を超えるメモは422で拒否すること", async () => {
    const { accountId } = await authUser()
    await setupJapaneseStock(accountId)

    const res = await call("PUT", "/api/v1/holdings/8058/note", { note: "あ".repeat(2001) })

    expect(res.status).toBe(422)
  })
})
