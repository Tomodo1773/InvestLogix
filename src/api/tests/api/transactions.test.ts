/** 取引APIのテスト（現行 test_transactions.py と test_datetime_jst_response.py の取引分の移植） */
import { eq } from "drizzle-orm"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { holdings, transactions } from "../../src/db/schema.ts"
import { ownerDatabase, resetDatabase } from "../helpers.ts"
import { authUser, body, call, external, setupJapaneseStock, trade, useExternalApis } from "./fixtures.ts"

const owner = ownerDatabase()
useExternalApis()
beforeEach(() => resetDatabase(owner))
afterAll(() => owner.client.end())

const post = (accountId: number, data: Record<string, unknown>) =>
  call("POST", "/api/v1/transactions/", { account_id: accountId, ...data })

describe("POST /api/v1/transactions", () => {
  it("買付を登録すると、保有に数量と取得原価が入ること", async () => {
    const { accountId } = await authUser()

    const res = await post(accountId, trade("8058", "buy", 10, 3000, "2024-01-01T00:00:00"))

    expect(res.status).toBe(200)
    expect(await body(res)).toMatchObject({
      symbol: "8058",
      transaction_type: "buy",
      quantity: 10,
      price: 3000,
    })
    const [holding] = await body(await call("GET", "/api/v1/holdings/?symbol=8058"))
    expect(holding).toMatchObject({ symbol: "8058", quantity: 10, average_cost: 3000, total_cost: 30000 })
  })

  it("売却を登録すると、保有の実現損益が入ること", async () => {
    const { accountId } = await authUser()
    await post(accountId, trade("8058", "buy", 10, 3000, "2024-01-01T00:00:00"))

    const res = await post(accountId, trade("8058", "sell", 5, 3500, "2024-01-01T00:00:00"))

    expect(res.status).toBe(200)
    expect(await body(res)).toMatchObject({
      symbol: "8058",
      transaction_type: "sell",
      quantity: 5,
      price: 3500,
    })
    const [holding] = await body(await call("GET", "/api/v1/holdings/?symbol=8058"))
    expect(holding.realized_pl).toBe(2500)
  })

  it("保有数量を超える売却は400で拒否すること", async () => {
    const { accountId } = await authUser()

    const res = await post(accountId, trade("8058", "sell", 100, 3500, "2024-01-01T00:00:00"))

    expect(res.status).toBe(400)
    expect((await body(res)).detail).toBe("売却数量が保有数量を超えています")
  })

  it("売却を拒否したら、取引の追加も保有の更新も取り消されること", async () => {
    const { accountId } = await authUser()
    await post(accountId, trade("8058", "buy", 10, 3000, "2024-01-01T00:00:00"))

    const res = await post(accountId, trade("8058", "sell", 11, 3500, "2024-02-01T00:00:00"))

    expect(res.status).toBe(400)
    const rows = await owner.db.select().from(transactions).where(eq(transactions.symbol, "8058"))
    expect(rows.map((r) => r.transaction_type)).toEqual(["buy"])
    const [holding] = await owner.db.select().from(holdings).where(eq(holdings.symbol, "8058"))
    expect(holding).toMatchObject({ quantity: 10, realized_pl: 0 })
  })

  it("形式が不正な銘柄コードは404を返すこと", async () => {
    const { accountId } = await authUser()

    const res = await post(accountId, trade("INVALID", "buy", 10, 3000, "2024-01-01T00:00:00"))

    expect(res.status).toBe(404)
    expect((await body(res)).detail).toBe("指定された銘柄は登録されていません")
  })

  it("複数回の買付で移動平均の取得単価になること", async () => {
    const { accountId } = await authUser()
    await post(accountId, trade("8058", "buy", 10, 3000, "2024-01-01T00:00:00"))
    await post(accountId, trade("8058", "buy", 5, 4000, "2024-01-02T00:00:00"))

    const data: { symbol: string }[] = await body(await call("GET", "/api/v1/holdings/"))

    const holding = data.find((h) => h.symbol === "8058")
    expect(holding).toMatchObject({ quantity: 15 })
    expect(holding).toHaveProperty("average_cost", expect.closeTo(3333.33, 2))
    expect(holding).toHaveProperty("total_cost", expect.closeTo(50000, 2))
  })

  it("一部売却で数量・取得原価・実現損益が正しく計算されること", async () => {
    const { accountId } = await authUser()
    await post(accountId, trade("7203", "buy", 100, 1000, "2024-01-01T00:00:00"))
    await post(accountId, trade("7203", "sell", 60, 1500, "2024-01-02T00:00:00"))

    const data: { symbol: string }[] = await body(await call("GET", "/api/v1/holdings/"))

    expect(data.find((h) => h.symbol === "7203")).toMatchObject({
      quantity: 40,
      average_cost: 1000,
      total_cost: 40000,
      realized_pl: 30000,
    })
  })

  it("米国株はドル建て単価も保存し、銘柄はOVERVIEWで1回だけ登録すること", async () => {
    const { accountId } = await authUser()

    const res = await post(accountId, {
      ...trade("AAPL", "buy", 10, 20000, "2024-01-01T00:00:00"),
      usd_price: "135.67",
    })

    expect(res.status).toBe(200)
    expect(await body(res)).toMatchObject({ symbol: "AAPL", price: 20000, usd_price: 135.67 })
    expect(external.calls.overview).toEqual(["AAPL"])
  })

  it("数量が0以下の取引は422で拒否すること", async () => {
    const { accountId } = await authUser()

    const res = await call("POST", "/api/v1/transactions/", {
      symbol: "8058",
      account_id: accountId,
      transaction_type: "sell",
      quantity: -10.0,
      price: 1000.0,
      account_type: "特定",
      fee: 0.0,
      tax: 0.0,
      transaction_date: "2025-01-10T00:00:00+09:00",
    })

    expect(res.status).toBe(422)
    expect((await body(res)).detail).toEqual(expect.any(String))
  })

  it("タイムゾーンの無い約定日時はJSTとして受け取り、JSTで返すこと", async () => {
    const { accountId } = await authUser()

    const res = await post(accountId, trade("8058", "buy", 10, 3000, "2024-06-15T10:30:00"))

    expect(res.status).toBe(200)
    expect((await body(res)).transaction_date).toBe("2024-06-15T10:30:00+09:00")
  })
})

describe("GET /api/v1/transactions", () => {
  it("取引履歴に銘柄名を添え、日時をJSTで返すこと", async () => {
    const { accountId } = await authUser()
    await post(accountId, trade("8058", "buy", 10, 3000, "2024-06-15T10:30:00"))

    const res = await call("GET", "/api/v1/transactions/")

    expect(res.status).toBe(200)
    const data = await body(res)
    expect(data.length).toBeGreaterThan(0)
    expect(data[0].stock_name).toBe("三菱商事")
    for (const tx of data) expect(tx.transaction_date).toContain("+09:00")
  })

  it("含み損益を求めると、買付にだけ含み損益を添えること", async () => {
    const { accountId } = await authUser()
    await post(accountId, trade("8058", "buy", 10, 3000, "2024-01-01T00:00:00"))
    await post(accountId, trade("8058", "sell", 5, 3500, "2024-01-02T00:00:00"))

    const res = await call("GET", "/api/v1/transactions/?symbol=8058&include_unrealized_pl=true")

    expect(res.status).toBe(200)
    const [sell, buy] = await body(res)
    expect(sell).toMatchObject({
      transaction_type: "sell",
      unrealized_pl: null,
      unrealized_pl_percentage: null,
    })
    expect(buy.transaction_type).toBe("buy")
    expect(buy.unrealized_pl).not.toBeNull()
    expect(buy.unrealized_pl_percentage).not.toBeNull()
  })

  it("含み損益を求めなければ、含み損益の項目を返さないこと", async () => {
    const { accountId } = await authUser()
    await post(accountId, trade("8058", "buy", 10, 3000, "2024-01-01T00:00:00"))

    const res = await call("GET", "/api/v1/transactions/?symbol=8058")

    expect(res.status).toBe(200)
    const [first] = await body(res)
    expect(first).not.toHaveProperty("unrealized_pl")
    expect(first).not.toHaveProperty("unrealized_pl_percentage")
  })

  it("真偽値でない include_unrealized_pl は422で拒否すること", async () => {
    await authUser()

    const res = await call("GET", "/api/v1/transactions/?symbol=8058&include_unrealized_pl=maybe")

    expect(res.status).toBe(422)
  })
})

describe("集計", () => {
  it("月次集計はJSTの月で集計すること（UTCなら前月になる取引）", async () => {
    const { accountId } = await authUser()
    await post(accountId, trade("8058", "buy", 10, 3000, "2024-12-01T00:00:00+09:00"))

    const data: { year: number; month: number }[] = await body(
      await call("GET", "/api/v1/transactions/monthly-summary")
    )

    expect(data.find((d) => d.year === 2024 && d.month === 12)).toMatchObject({
      total_purchase: { juniorNISA: 0, oldNISA: 0, NISAAccumulation: 0, NISAGrowth: 30000, specific: 0 },
    })
    expect(data.find((d) => d.year === 2024 && d.month === 11)).toBeUndefined()
  })

  it("年次集計はJSTの年で集計すること（UTCなら前年になる取引）", async () => {
    const { accountId } = await authUser()
    await post(accountId, trade("8058", "buy", 10, 3000, "2024-01-01T00:00:00+09:00"))

    const data: { year: number }[] = await body(await call("GET", "/api/v1/transactions/yearly-summary"))

    expect(data.find((d) => d.year === 2024)).toBeDefined()
    expect(data.find((d) => d.year === 2023)).toBeUndefined()
  })
})

describe("GET /api/v1/holdings の日時", () => {
  it("保有の last_updated をJSTで返すこと", async () => {
    const { accountId } = await authUser()
    await setupJapaneseStock(accountId)

    const data: { last_updated: string }[] = await body(await call("GET", "/api/v1/holdings/"))

    expect(data.length).toBeGreaterThan(0)
    for (const holding of data) expect(holding.last_updated).toContain("+09:00")
  })
})
