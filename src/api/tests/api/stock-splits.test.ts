/** 株式分割APIのテスト（現行 test_stock_splits.py の移植） */
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { ownerDatabase, resetDatabase } from "../helpers.ts"
import { authUser, body, call, createTransaction, trade, useExternalApis } from "./fixtures.ts"

const owner = ownerDatabase()
useExternalApis()
beforeEach(() => resetDatabase(owner))
afterAll(() => owner.client.end())

/** 8058を100株 @ 10000円（特定）で買った利用者 */
async function setupBuy() {
  const { accountId } = await authUser()
  await createTransaction(accountId, trade("8058", "buy", 100, 10000, "2024-01-01T00:00:00", "特定"))
  return accountId
}

const split = (symbol: string, split_date: string, split_ratio: string) =>
  call("POST", "/api/v1/stock-splits/", { symbol, split_date, split_ratio })

const firstTransaction = async (symbol = "8058") =>
  (await body(await call("GET", `/api/v1/transactions/?symbol=${symbol}`)))[0]

describe("POST /api/v1/stock-splits", () => {
  it("分割を登録すると、過去の取引に調整値が入ること（元の値は変えない）", async () => {
    await setupBuy()

    const res = await split("8058", "2024-06-01T00:00:00", "4.0")

    expect(res.status).toBe(201)
    expect(await body(res)).toMatchObject({ symbol: "8058", split_ratio: 4 })
    expect(await firstTransaction()).toMatchObject({
      quantity: 100,
      price: 10000,
      adjusted_quantity: 400,
      adjusted_price: 2500,
    })
  })

  it("分割後の保有は数量と取得単価が調整されること", async () => {
    await setupBuy()
    await split("8058", "2024-06-01T00:00:00", "4.0")

    expect((await call("POST", "/api/v1/holdings/8058/recalculate")).status).toBe(200)

    const [holding] = await body(await call("GET", "/api/v1/holdings/?symbol=8058"))
    expect(holding).toMatchObject({ quantity: 400, average_cost: 2500, total_cost: 1_000_000 })
  })

  it("分割後の売却は調整後の取得単価で実現損益を計算すること", async () => {
    const accountId = await setupBuy()
    await split("8058", "2024-06-01T00:00:00", "4.0")

    const res = await createTransaction(
      accountId,
      trade("8058", "sell", 200, 3000, "2024-07-01T00:00:00", "特定")
    )

    // (3000 - 2500) * 200
    expect(res.realized_pl).toBe(100000)
    const [holding] = await body(await call("GET", "/api/v1/holdings/?symbol=8058"))
    expect(holding).toMatchObject({ quantity: 200, realized_pl: 100000 })
  })

  it("複数の分割は比率を掛け合わせること", async () => {
    await setupBuy()
    await split("8058", "2024-06-01T00:00:00", "4.0")
    await split("8058", "2024-12-01T00:00:00", "2.0")

    expect(await firstTransaction()).toMatchObject({ adjusted_quantity: 800, adjusted_price: 1250 })
  })

  it("同じ銘柄・同じ基準日の重複は409で拒否し、比率を二重に掛けないこと", async () => {
    await setupBuy()
    expect((await split("8058", "2024-06-01T00:00:00", "4.0")).status).toBe(201)

    const res = await split("8058", "2024-06-01T00:00:00", "4.0")

    expect(res.status).toBe(409)
    expect(await body(await call("GET", "/api/v1/stock-splits/?symbol=8058"))).toHaveLength(1)
    expect(await firstTransaction()).toMatchObject({ adjusted_quantity: 400, adjusted_price: 2500 })
  })

  it("銘柄マスターに無い銘柄は404で拒否すること", async () => {
    await authUser()

    const res = await split("9999", "2024-06-01T00:00:00", "4.0")

    expect(res.status).toBe(404)
  })

  it.each(["0.0", "-2.0"])("0以下の分割比率 %s は422で拒否すること", async (ratio) => {
    await authUser()

    const res = await split("8058", "2024-06-01T00:00:00", ratio)

    expect(res.status).toBe(422)
  })
})

describe("POST /api/v1/stock-splits/:symbol/recalculate", () => {
  it("再計算を繰り返しても調整値が変わらないこと", async () => {
    await setupBuy()
    await split("8058", "2024-06-01T00:00:00", "4.0")
    const before = await firstTransaction()

    expect((await call("POST", "/api/v1/stock-splits/8058/recalculate")).status).toBe(204)

    const after = await firstTransaction()
    expect(after.adjusted_quantity).toBe(before.adjusted_quantity)
    expect(after.adjusted_price).toBe(before.adjusted_price)
  })
})

describe("GET /api/v1/stock-splits", () => {
  async function setupTwoSplits() {
    const { accountId } = await authUser()
    for (const symbol of ["8058", "7203"]) {
      await createTransaction(accountId, trade(symbol, "buy", 10, 1000, "2024-01-01T00:00:00", "特定"))
    }
    await split("8058", "2024-06-01T00:00:00", "4.0")
    await split("7203", "2024-07-01T00:00:00", "5.0")
  }

  it("全銘柄の分割履歴を銘柄名付きで返すこと", async () => {
    await setupTwoSplits()

    const res = await call("GET", "/api/v1/stock-splits/")

    expect(res.status).toBe(200)
    const data: { stock_name: string | null }[] = await body(res)
    expect(data).toHaveLength(2)
    for (const item of data) expect(item.stock_name).toBe("三菱商事")
  })

  it("銘柄を指定すると、その銘柄の分割だけを返すこと", async () => {
    await setupTwoSplits()

    const res = await call("GET", "/api/v1/stock-splits/?symbol=8058")

    expect(res.status).toBe(200)
    const data = await body(res)
    expect(data).toHaveLength(1)
    expect(data[0]).toMatchObject({ symbol: "8058", split_ratio: 4 })
    expect(data[0].stock_name).toBe("三菱商事")
  })
})

describe("DELETE /api/v1/stock-splits/:split_id", () => {
  it("分割を削除すると、調整値が null に戻ること", async () => {
    await setupBuy()
    const { split_id } = await body(await split("8058", "2024-06-01T00:00:00", "4.0"))
    const before = await firstTransaction()
    expect(before).toMatchObject({ adjusted_quantity: 400, adjusted_price: 2500 })

    const res = await call("DELETE", `/api/v1/stock-splits/${split_id}`)

    expect(res.status).toBe(204)
    expect(await firstTransaction()).toMatchObject({ adjusted_quantity: null, adjusted_price: null })
  })

  it("存在しない分割は404を返すこと", async () => {
    await authUser()

    const res = await call("DELETE", "/api/v1/stock-splits/999")

    expect(res.status).toBe(404)
    expect((await body(res)).detail).toBe("指定された株式分割情報が見つかりません")
  })
})

describe("同時登録", () => {
  it("同じ分割が同時に送られても、1件だけ登録して片方は409にすること", async () => {
    await setupBuy()

    const responses = await Promise.all([
      split("8058", "2024-06-01T00:00:00", "4.0"),
      split("8058", "2024-06-01T00:00:00", "4.0"),
    ])

    expect(responses.map((r) => r.status).sort()).toEqual([201, 409])
    expect(await body(await call("GET", "/api/v1/stock-splits/?symbol=8058"))).toHaveLength(1)
    expect(await firstTransaction()).toMatchObject({ adjusted_quantity: 400, adjusted_price: 2500 })
  })
})
