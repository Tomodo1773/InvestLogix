/** 取引APIのテスト（現行 test_transactions.py と test_datetime_jst_response.py の取引分の移植） */
import { eq } from "drizzle-orm"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { accounts, holdings, transactions } from "../../src/db/schema.ts"
import { ownerDatabase, resetDatabase } from "../helpers.ts"
import {
  authUser,
  body,
  call,
  external,
  setupJapaneseStock,
  trade,
  uploadCsv,
  useExternalApis,
} from "./fixtures.ts"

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
    // 現在値3000円 × 10株 - 取得原価30000円
    expect(buy).toMatchObject({ unrealized_pl: 0, unrealized_pl_percentage: 0 })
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

  it("年次集計はJSTの年で集計し、口座を指定できること", async () => {
    const { user, accountId } = await authUser()
    const [child] = await owner.db
      .insert(accounts)
      .values({ user_id: user.user_id, name: "長男", nisa_type: "minor" })
      .returning()
    await post(accountId, trade("8058", "buy", 10, 3000, "2024-01-01T00:00:00+09:00"))
    await post(
      child.account_id,
      trade("7203", "buy", 5, 2000, "2024-05-01T00:00:00+09:00", "NISA(つみたて投資枠)")
    )

    const all: { year: number }[] = await body(await call("GET", "/api/v1/transactions/yearly-summary"))
    expect(all.find((d) => d.year === 2024)).toMatchObject({
      total_purchase: { NISAGrowth: 30000, NISAAccumulation: 10000 },
    })
    expect(all.find((d) => d.year === 2023)).toBeUndefined()

    const childOnly: { year: number }[] = await body(
      await call("GET", `/api/v1/transactions/yearly-summary?account_id=${child.account_id}`)
    )
    expect(childOnly).toEqual([
      {
        year: 2024,
        total_purchase: { juniorNISA: 0, oldNISA: 0, NISAAccumulation: 10000, NISAGrowth: 0, specific: 0 },
      },
    ])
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

describe("CSV取込", () => {
  // 外貨決済の米国株。円建ての単価は約定日のドル円レートで補う
  const foreignCsv = `国内約定日,通貨,銘柄名,取引,預り区分,約定数量,約定単価,国内受渡日,受渡金額
"2024年01月30日",米国ドル,テスト株式 TEST / NASDAQ,買付,NISA,10,100,24/02/01,1000`
  const preview = (accountId: number) =>
    uploadCsv("/api/v1/transactions/import/preview", accountId, foreignCsv)
  const confirm = (accountId: number, items: unknown[]) =>
    call("POST", "/api/v1/transactions/import/confirm", { account_id: accountId, transactions: items })

  it("外貨決済の取引は、約定日のドル円レートで円建て単価を補うこと", async () => {
    const { accountId } = await authUser()

    const res = await preview(accountId)

    expect(res.status).toBe(200)
    expect(await body(res)).toMatchObject({
      new_transactions: [{ symbol: "TEST", transaction_type: "buy", price: 14750, usd_price: 100 }],
      csv_total_count: 1,
      skipped_count: 0,
    })
  })

  it("ドル円レートが取れず除いた行も、CSVの件数とスキップ件数に数えること", async () => {
    const { accountId } = await authUser()
    external.fxDaily = { Information: "rate limit" }

    const res = await preview(accountId)

    expect(res.status).toBe(200)
    expect(await body(res)).toEqual({
      new_transactions: [],
      existing_count: 0,
      csv_total_count: 1,
      skipped_count: 1,
      errors: ["スキップ: 為替レート不明 - テスト株式 TEST / NASDAQ (2024-01-30)"],
    })
  })

  it("失敗した行だけを取り消し、後に続く行は登録すること", async () => {
    const { accountId } = await authUser()

    const res = await confirm(accountId, [
      trade("8058", "sell", 999, 3000, "2024-01-01T00:00:00+09:00", "特定"),
      trade("8058", "buy", 10, 3000, "2024-01-02T00:00:00+09:00", "特定"),
      trade("7203", "buy", 5, 2000, "2024-01-03T00:00:00+09:00", "特定"),
    ])

    expect(res.status).toBe(200)
    expect(await body(res)).toEqual({
      created_count: 2,
      failed_count: 1,
      errors: ["登録失敗: 8058 - 保有なしの売却/数量不足などの理由で登録できませんでした"],
    })
    const rows = await owner.db.select().from(transactions)
    expect(rows.map((r) => [r.symbol, r.transaction_type])).toEqual([
      ["8058", "buy"],
      ["7203", "buy"],
    ])
  })

  it("DBの例外はSQLを利用者へ返さず、固定の文言にすること", async () => {
    const { accountId } = await authUser()
    // 銘柄名が列の長さを超え、登録時にDBが拒否する
    external.overview = { Name: "x".repeat(200), Exchange: "NASDAQ", Sector: "Technology" }

    const res = await confirm(accountId, [
      trade("AAPL", "buy", 1, 30000, "2024-01-02T00:00:00+09:00", "特定"),
    ])

    expect(res.status).toBe(200)
    expect(await body(res)).toEqual({
      created_count: 0,
      failed_count: 1,
      errors: ["登録失敗: AAPL - 予期しないエラーが発生しました"],
    })
  })
})
