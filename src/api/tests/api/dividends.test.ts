/** 配当APIの結合テスト（現行 test_dividend.py・test_dividend_csv_import.py のAPI・JST応答の配当を移植） */
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { accounts } from "../../src/db/schema.ts"
import { ownerDatabase, resetDatabase } from "../helpers.ts"
import {
  authUser,
  body,
  call,
  setupJapaneseStock,
  setupUsStock,
  uploadCsv,
  useExternalApis,
} from "./fixtures.ts"

const owner = ownerDatabase()
useExternalApis()
beforeEach(() => resetDatabase(owner))
afterAll(() => owner.client.end())

/** 配当を登録する（口座を省くとデフォルト口座）。数値は現行テストと同じく文字列で送る */
async function createDividend(accountId: number, data: Record<string, unknown>) {
  const res = await call("POST", "/api/v1/dividends/", { account_id: accountId, ...data })
  expect(res.status).toBe(200)
  return body(res)
}

const payment = (symbol: string, payment_date: string, total_amount: number, tax: number, shares = 100) => ({
  symbol,
  payment_date,
  shares_owned: String(shares),
  total_amount: String(total_amount),
  tax: String(tax),
  fee: "0.0",
})

describe("POST /api/v1/dividends", () => {
  it("配当を登録し、JSTで返し、保有の配当総額（税引後）に反映すること", async () => {
    const { accountId } = await authUser()
    await setupJapaneseStock(accountId)

    const res = await call("POST", "/api/v1/dividends/", {
      account_id: accountId,
      ...payment("8058", "2024-03-15T00:00:00Z", 25000, 2500),
    })

    expect(res.status).toBe(200)
    expect(await body(res)).toMatchObject({
      symbol: "8058",
      account_id: accountId,
      stock_name: "三菱商事",
      account_name: "自分",
      payment_date: "2024-03-15T09:00:00+09:00",
      total_amount: 25000,
      tax: 2500,
      fee: 0,
    })
    const [holding] = await body(await call("GET", "/api/v1/holdings/"))
    expect(holding).toMatchObject({ symbol: "8058", total_dividend: 22500 })
  })

  it("タイムゾーンの無い支払日をJSTとして扱うこと", async () => {
    const { accountId } = await authUser()
    await setupJapaneseStock(accountId)

    const data = await createDividend(accountId, payment("8058", "2024-03-15T00:00:00", 25000, 2500))

    expect(data.payment_date).toBe("2024-03-15T00:00:00+09:00")
  })

  it("存在しない銘柄は404を返すこと", async () => {
    const { accountId } = await authUser()

    const res = await call("POST", "/api/v1/dividends/", {
      account_id: accountId,
      ...payment("INVALID", "2024-03-15T00:00:00Z", 25000, 2500),
    })

    expect(res.status).toBe(404)
    expect(await body(res)).toEqual({ detail: "指定された銘柄は登録されていません" })
  })
})

describe("GET /api/v1/dividends", () => {
  it("支払日の新しい順に、銘柄名とJSTの支払日を添えて返すこと", async () => {
    const { accountId } = await authUser()
    await setupJapaneseStock(accountId)
    await createDividend(accountId, payment("8058", "2024-02-15T00:00:00Z", 25000, 2500))
    await createDividend(accountId, payment("8058", "2024-03-15T00:00:00Z", 25000, 2500))

    const data = await body(await call("GET", "/api/v1/dividends/"))

    expect(data.map((d: { payment_date: string }) => d.payment_date)).toEqual([
      "2024-03-15T09:00:00+09:00",
      "2024-02-15T09:00:00+09:00",
    ])
    for (const dividend of data) {
      expect(dividend).toMatchObject({
        symbol: "8058",
        total_amount: 25000,
        tax: 2500,
        fee: 0,
        stock_name: "三菱商事",
        account_name: "自分",
      })
    }
  })
})

describe("配当の集計", () => {
  /** 現行 setup_dividend_data: 日本株 2000（税400）と米国株 3000（税600）を2024年1月1日に受け取る */
  async function setupDividendData() {
    const { accountId } = await authUser()
    await createDividend(accountId, payment("8058", "2024-01-01T00:00:00", 2000, 400))
    await createDividend(accountId, payment("AAPL", "2024-01-01T00:00:00", 3000, 600, 10))
    return accountId
  }

  it("月次の受取額（税引後）を返すこと", async () => {
    await setupDividendData()

    const data = await body(await call("GET", "/api/v1/dividends/monthly"))

    expect(data).toEqual([{ year: 2024, month: 1, total_dividend: 4000 }])
  })

  it("銘柄ごとの受取額を金額の多い順に返すこと", async () => {
    await setupDividendData()

    const data = await body(await call("GET", "/api/v1/dividends/by-symbol"))

    expect(data).toEqual([
      { symbol: "AAPL", stock_name: "Apple Inc", total_dividend: 2400 },
      { symbol: "8058", stock_name: "三菱商事", total_dividend: 1600 },
    ])
  })

  it("同じ銘柄の複数回の配当を1件に合算すること", async () => {
    const { accountId } = await authUser()
    await createDividend(accountId, payment("8058", "2024-01-15T00:00:00+09:00", 1000, 100))
    await createDividend(accountId, payment("8058", "2024-06-15T00:00:00+09:00", 2000, 200))

    const data = await body(await call("GET", "/api/v1/dividends/by-symbol"))

    expect(data).toEqual([{ symbol: "8058", stock_name: "三菱商事", total_dividend: 2700 }])
  })

  it("JSTの月初0時の配当を当月に集計すること", async () => {
    const { accountId } = await authUser()
    // JSTの12/1 0:00はUTCでは11/30 15:00
    await createDividend(accountId, payment("8058", "2024-12-01T00:00:00+09:00", 3000, 300, 50))

    expect(await body(await call("GET", "/api/v1/dividends/monthly"))).toEqual([
      { year: 2024, month: 12, total_dividend: 2700 },
    ])
    expect(await body(await call("GET", "/api/v1/dividends/by-symbol?year=2024&month=12"))).toEqual([
      { symbol: "8058", stock_name: "三菱商事", total_dividend: 2700 },
    ])
    expect(await body(await call("GET", "/api/v1/dividends/by-symbol?year=2024&month=11"))).toEqual([])
  })

  it("配当の無い月を0で埋めること", async () => {
    const { accountId } = await authUser()
    await createDividend(accountId, payment("8058", "2024-01-15T00:00:00+09:00", 1000, 100))
    await createDividend(accountId, payment("8058", "2024-03-15T00:00:00+09:00", 2000, 200))

    const data = await body(await call("GET", "/api/v1/dividends/monthly"))

    expect(data).toEqual([
      { year: 2024, month: 1, total_dividend: 900 },
      { year: 2024, month: 2, total_dividend: 0 },
      { year: 2024, month: 3, total_dividend: 1800 },
    ])
  })

  it("年月を指定すると、その月の銘柄別の受取額だけを返すこと", async () => {
    const { accountId } = await authUser()
    await setupJapaneseStock(accountId)
    await createDividend(accountId, payment("8058", "2024-01-15T00:00:00+09:00", 1000, 100))
    await createDividend(accountId, payment("8058", "2024-06-15T00:00:00+09:00", 2000, 200))

    expect(await body(await call("GET", "/api/v1/dividends/by-symbol?year=2024&month=1"))).toEqual([
      { symbol: "8058", stock_name: "三菱商事", total_dividend: 900 },
    ])
    expect(await body(await call("GET", "/api/v1/dividends/by-symbol?year=2024&month=7"))).toEqual([])
  })

  it("年と月の片方だけの指定は422を返すこと", async () => {
    await authUser()

    for (const query of ["year=2024", "month=1"]) {
      const res = await call("GET", `/api/v1/dividends/by-symbol?${query}`)
      expect(res.status).toBe(422)
      expect(await body(res)).toEqual({ detail: "year and month must be specified together" })
    }
  })

  it("配当が無ければ月次は空配列を返すこと", async () => {
    await authUser()

    expect(await body(await call("GET", "/api/v1/dividends/monthly"))).toEqual([])
  })
})

describe("配当金CSVの取込", () => {
  // 同日・同額の2件は、別々の入金として両方残す
  const CSV =
    '"受渡日","口座","商品","銘柄名","数量","受取額(税引後・円)"\n' +
    '"2024/03/15","特定","株式","三菱商事 8058","100","2500"\n' +
    '"2024/03/15","特定","株式","三菱商事 8058","100","2500"'

  async function preview(accountId: number) {
    const res = await uploadCsv("/api/v1/dividends/import/preview", accountId, CSV)
    expect(res.status).toBe(200)
    return body(res)
  }

  it("選んだ口座にだけ登録され、同じCSVを取り込み直しても増えないこと", async () => {
    const { user, accountId } = await authUser()
    const [child] = await owner.db
      .insert(accounts)
      .values({ user_id: user.user_id, name: "長男", nisa_type: "minor" })
      .returning()

    const first = await preview(child.account_id)
    expect(first).toMatchObject({ existing_count: 0, csv_total_count: 2, skipped_count: 0, errors: [] })
    expect(first.new_dividends).toHaveLength(2)
    expect(first.new_dividends[0]).toEqual({
      symbol: "8058",
      name: "三菱商事 8058",
      payment_date: "2024-03-15T00:00:00+09:00",
      shares_owned: 100,
      total_amount: 2500,
    })

    const confirmed = await call("POST", "/api/v1/dividends/import/confirm", {
      account_id: child.account_id,
      dividends: first.new_dividends.map(({ name: _, ...item }: Record<string, unknown>) => item),
    })
    expect(await body(confirmed)).toEqual({ created_count: 2, failed_count: 0, errors: [] })

    const registered = await body(await call("GET", "/api/v1/dividends/"))
    expect(
      registered.map((d: { account_id: number; total_amount: number }) => [d.account_id, d.total_amount])
    ).toEqual([
      [child.account_id, 2500],
      [child.account_id, 2500],
    ])
    expect((await preview(child.account_id)).new_dividends).toEqual([])
    expect((await preview(accountId)).new_dividends).toHaveLength(2)
  })

  it("税と手数料の明示的な null を受け付け、そのまま保存すること", async () => {
    const { accountId } = await authUser()

    const res = await call("POST", "/api/v1/dividends/import/confirm", {
      account_id: accountId,
      dividends: [
        {
          symbol: "8058",
          payment_date: "2024-03-15",
          shares_owned: 100,
          total_amount: 2500,
          tax: null,
          fee: null,
        },
      ],
    })

    expect(res.status).toBe(200)
    expect(await body(res)).toEqual({ created_count: 1, failed_count: 0, errors: [] })
    const [dividend] = await body(await call("GET", "/api/v1/dividends/"))
    expect(dividend).toMatchObject({ total_amount: 2500, tax: null, fee: null })
    expect(await body(await call("GET", "/api/v1/dividends/monthly"))).toEqual([
      { year: 2024, month: 3, total_dividend: 2500 },
    ])
  })

  it("見つからない銘柄の行だけを失敗にし、残りは登録すること", async () => {
    const { accountId } = await authUser()
    await setupUsStock(accountId)

    const res = await call("POST", "/api/v1/dividends/import/confirm", {
      account_id: accountId,
      dividends: [
        { symbol: "UNKNOWN", payment_date: "2024-03-15", shares_owned: 1, total_amount: 100 },
        { symbol: "AAPL", payment_date: "2024-03-15", shares_owned: 10, total_amount: 300 },
      ],
    })

    expect(await body(res)).toEqual({
      created_count: 1,
      failed_count: 1,
      errors: ["銘柄が見つかりません: UNKNOWN"],
    })
    const [dividend] = await body(await call("GET", "/api/v1/dividends/"))
    expect(dividend).toMatchObject({ symbol: "AAPL", tax: 0, fee: 0 })
  })

  it("他の利用者の口座へのプレビューは404を返すこと", async () => {
    const { accountId: otherAccount } = await authUser("other", "other@example.com")
    await authUser()

    const res = await uploadCsv("/api/v1/dividends/import/preview", otherAccount, CSV)

    expect(res.status).toBe(404)
  })
})
