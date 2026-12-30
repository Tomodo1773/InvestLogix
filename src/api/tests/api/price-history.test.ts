/** 株価時系列APIの結合テスト（現行 test_price_history.py の移植） */
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { addDays } from "../../src/utils/datetime.ts"
import { authenticateAs, ownerDatabase, resetDatabase } from "../helpers.ts"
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

/** J-Quantsの日足（V2形式） */
const jquantsBar = (date: string, open: number, close: number, volume = 1_000_000) => ({
  Date: date,
  AdjO: open,
  AdjH: Math.max(open, close) + 30,
  AdjL: Math.min(open, close) - 20,
  AdjC: close,
  AdjVo: volume,
})

const priceHistory = (symbol: string, query: string) =>
  call("GET", `/api/v1/symbols/${symbol}/price-history?${query}`)

describe("GET /api/v1/symbols/:symbol/price-history", () => {
  it("日本株の日足をJ-Quantsから返すこと", async () => {
    const { accountId } = await authUser()
    await setupJapaneseStock(accountId)
    external.jpPrices = [
      jquantsBar("2025-01-20", 3000, 3020),
      jquantsBar("2025-01-21", 3020, 3060, 1_200_000),
    ]

    const res = await priceHistory("8058", "interval=daily&limit=80")

    expect(res.status).toBe(200)
    expect(await body(res)).toEqual({
      symbol: "8058",
      interval: "daily",
      data: [
        { date: "2025-01-20", open: 3000, high: 3050, low: 2980, close: 3020, volume: 1_000_000 },
        { date: "2025-01-21", open: 3020, high: 3090, low: 3000, close: 3060, volume: 1_200_000 },
      ],
    })
  })

  it("米国株の日足をTiingoから返すこと", async () => {
    const { accountId } = await authUser()
    await setupUsStock(accountId)
    external.usPrices = [
      {
        date: "2025-01-20T00:00:00.000Z",
        adjOpen: 240,
        adjHigh: 245,
        adjLow: 238,
        adjClose: 242,
        adjVolume: 50_000_000,
      },
    ]

    const res = await priceHistory("AAPL", "interval=daily&limit=80")

    expect(res.status).toBe(200)
    expect(await body(res)).toEqual({
      symbol: "AAPL",
      interval: "daily",
      data: [{ date: "2025-01-20", open: 240, high: 245, low: 238, close: 242, volume: 50_000_000 }],
    })
  })

  it("週足は火曜〜翌月曜を1本にまとめること", async () => {
    const { accountId } = await authUser()
    await setupJapaneseStock(accountId)
    // 2025-01-20は月曜
    external.jpPrices = [
      jquantsBar("2025-01-20", 3000, 3020),
      jquantsBar("2025-01-21", 3020, 3060),
      jquantsBar("2025-01-22", 3060, 3080),
    ]

    const data = await body(await priceHistory("8058", "interval=weekly"))

    expect(data.interval).toBe("weekly")
    expect(
      data.data.map((bar: { date: string; open: number; close: number }) => [bar.date, bar.open, bar.close])
    ).toEqual([
      ["2025-01-20", 3000, 3020],
      ["2025-01-27", 3020, 3080],
    ])
  })

  it("月足は月ごとに1本にまとめること", async () => {
    const { accountId } = await authUser()
    await setupJapaneseStock(accountId)
    external.jpPrices = [
      jquantsBar("2024-12-20", 2900, 2950),
      jquantsBar("2024-12-27", 2950, 3000),
      jquantsBar("2025-01-06", 3000, 3050),
    ]

    const data = await body(await priceHistory("8058", "interval=monthly&limit=12"))

    expect(data.interval).toBe("monthly")
    expect(
      data.data.map((bar: { date: string; open: number; close: number }) => [bar.date, bar.open, bar.close])
    ).toEqual([
      ["2024-12-01", 2900, 3000],
      ["2025-01-01", 3000, 3050],
    ])
  })

  it("limit件より多ければ新しい方からlimit件を返すこと", async () => {
    const { accountId } = await authUser()
    await setupJapaneseStock(accountId)
    external.jpPrices = Array.from({ length: 100 }, (_, i) =>
      jquantsBar(addDays("2024-01-01", i), 3000, 3000 + i)
    )

    const data = await body(await priceHistory("8058", "limit=10"))

    expect(data.data).toHaveLength(10)
    expect(data.data.at(-1).close).toBe(3099)
  })

  it("月足でlimitが60を超えると400を返すこと", async () => {
    const { accountId } = await authUser()
    await setupJapaneseStock(accountId)

    const res = await priceHistory("8058", "interval=monthly&limit=61")

    expect(res.status).toBe(400)
    expect((await body(res)).detail).toContain("60")
  })

  it("登録されていない銘柄は400を返すこと", async () => {
    await authUser()

    const res = await priceHistory("INVALID", "interval=daily")

    expect(res.status).toBe(400)
    expect((await body(res)).detail).toContain("not found")
  })

  it("未認証は401を返すこと", async () => {
    authenticateAs("")

    expect((await priceHistory("8058", "interval=daily")).status).toBe(401)
  })
})
