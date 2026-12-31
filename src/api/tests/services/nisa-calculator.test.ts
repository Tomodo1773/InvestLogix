/** 新NISA年間枠・生涯非課税保有限度額（翌年枠復活・制度境界・不整合警告）の単体テスト */
import { describe, expect, it } from "vitest"
import {
  computeNisaSummaries,
  getNisaLimits,
  type NisaAccountLike,
  type NisaTransactionLike,
} from "../../src/services/nisa-calculator.ts"

const ADULT: NisaAccountLike = { account_id: 1, name: "自分", nisa_type: "adult" }
const MINOR: NisaAccountLike = { account_id: 2, name: "長男", nisa_type: "minor" }

function nisaTx(
  overrides: Partial<NisaTransactionLike> &
    Pick<NisaTransactionLike, "transaction_id" | "transaction_type" | "account_type" | "quantity" | "price">
): NisaTransactionLike {
  const date = overrides.transaction_date ?? "2026-01-10T00:00:00+09:00"
  return {
    account_id: ADULT.account_id,
    symbol: "JP90C000H1T1",
    adjusted_quantity: null,
    adjusted_price: null,
    transaction_date: date,
    effective_date: overrides.effective_date ?? date.slice(0, 10),
    ...overrides,
  }
}

describe("getNisaLimits", () => {
  it("成人NISAは2024年開始、こどもNISAは2027年開始として上限を返すこと", () => {
    expect(getNisaLimits("adult", 2023)).toMatchObject({ annualGrowth: 0, lifetime: 0 })
    expect(getNisaLimits("adult", 2024)).toMatchObject({
      annualGrowth: 2_400_000,
      annualAccumulation: 1_200_000,
      lifetime: 18_000_000,
      lifetimeGrowth: 12_000_000,
    })
    expect(getNisaLimits("minor", 2026)).toMatchObject({ annualAccumulation: 0, lifetime: 0 })
    expect(getNisaLimits("minor", 2027)).toMatchObject({
      annualGrowth: 0,
      annualAccumulation: 600_000,
      lifetime: 6_000_000,
      lifetimeGrowth: 0,
    })
  })
})

describe("computeNisaSummaries", () => {
  it("買付（受渡日あり）→売却（受渡日なし）が逆転せず売却が反映されること", () => {
    const txs = [
      nisaTx({
        transaction_id: 1,
        transaction_type: "buy",
        account_type: "NISA(成長投資枠)",
        symbol: "8058",
        quantity: 100,
        price: 1000,
        transaction_date: "2026-06-01T00:00:00+09:00",
        effective_date: "2026-06-03",
      }),
      nisaTx({
        transaction_id: 2,
        transaction_type: "sell",
        account_type: "NISA(成長投資枠)",
        symbol: "8058",
        quantity: 100,
        price: 1200,
        transaction_date: "2026-06-02T00:00:00+09:00",
        effective_date: "2026-06-02",
      }),
    ]

    const [y2026] = computeNisaSummaries([ADULT], txs, 2026)
    expect(y2026).toMatchObject({
      lifetime_used: 100_000,
      lifetime_pending_release: 100_000,
      warnings: [],
    })

    const [y2027] = computeNisaSummaries([ADULT], txs, 2027)
    expect(y2027).toMatchObject({ lifetime_used: 0, lifetime_pending_release: 0, warnings: [] })
  })

  it("12月売却・翌年1月受渡は翌年に復活予定、翌々年に復活済みとなること", () => {
    const txs = [
      nisaTx({
        transaction_id: 1,
        transaction_type: "buy",
        account_type: "NISA(成長投資枠)",
        symbol: "8058",
        quantity: 100,
        price: 2000,
        transaction_date: "2024-03-01T00:00:00+09:00",
        effective_date: "2024-03-05",
      }),
      nisaTx({
        transaction_id: 2,
        transaction_type: "sell",
        account_type: "NISA(成長投資枠)",
        symbol: "8058",
        quantity: 100,
        price: 2500,
        transaction_date: "2025-12-29T00:00:00+09:00",
        effective_date: "2026-01-05",
      }),
    ]

    expect(computeNisaSummaries([ADULT], txs, 2025)[0]).toMatchObject({
      lifetime_used: 200_000,
      lifetime_pending_release: 0,
    })
    expect(computeNisaSummaries([ADULT], txs, 2026)[0]).toMatchObject({
      lifetime_used: 200_000,
      lifetime_pending_release: 200_000,
    })
    expect(computeNisaSummaries([ADULT], txs, 2027)[0]).toMatchObject({
      lifetime_used: 0,
      lifetime_pending_release: 0,
    })
  })

  it("同一銘柄の成長投資枠とつみたて投資枠が互いに影響しないこと", () => {
    const txs = [
      nisaTx({
        transaction_id: 1,
        transaction_type: "buy",
        account_type: "NISA(成長投資枠)",
        quantity: 10,
        price: 1000,
        transaction_date: "2024-01-10T00:00:00+09:00",
      }),
      nisaTx({
        transaction_id: 2,
        transaction_type: "buy",
        account_type: "NISA(つみたて投資枠)",
        quantity: 10,
        price: 2000,
        transaction_date: "2024-01-11T00:00:00+09:00",
      }),
      nisaTx({
        transaction_id: 3,
        transaction_type: "sell",
        account_type: "NISA(成長投資枠)",
        quantity: 10,
        price: 1500,
        transaction_date: "2024-02-01T00:00:00+09:00",
      }),
    ]

    const [y2025] = computeNisaSummaries([ADULT], txs, 2025)
    expect(y2025).toMatchObject({
      lifetime_used: 20_000,
      lifetime_growth_used: 0,
      warnings: [],
    })
  })

  it("制度開始前の取引とこどもNISAの成長投資枠取引は集計せず警告を返すこと", () => {
    const txs = [
      nisaTx({
        transaction_id: 1,
        account_id: ADULT.account_id,
        transaction_type: "buy",
        account_type: "NISA(成長投資枠)",
        symbol: "8058",
        quantity: 10,
        price: 1000,
        transaction_date: "2023-05-01T00:00:00+09:00",
      }),
      nisaTx({
        transaction_id: 2,
        account_id: MINOR.account_id,
        transaction_type: "buy",
        account_type: "NISA(成長投資枠)",
        symbol: "8058",
        quantity: 10,
        price: 1000,
        transaction_date: "2027-01-10T00:00:00+09:00",
      }),
    ]

    const [adult, minor] = computeNisaSummaries([ADULT, MINOR], txs, 2027)
    expect(adult.lifetime_used).toBe(0)
    expect(adult.warnings).toHaveLength(1)
    expect(minor.lifetime_used).toBe(0)
    expect(minor.warnings).toHaveLength(1)
  })

  it("区分別の売却超過はクランプしつつ警告を返すこと", () => {
    const txs = [
      nisaTx({
        transaction_id: 1,
        transaction_type: "buy",
        account_type: "NISA(成長投資枠)",
        symbol: "8058",
        quantity: 5,
        price: 1000,
        transaction_date: "2025-01-10T00:00:00+09:00",
      }),
      nisaTx({
        transaction_id: 2,
        transaction_type: "sell",
        account_type: "NISA(成長投資枠)",
        symbol: "8058",
        quantity: 10,
        price: 1200,
        transaction_date: "2025-02-10T00:00:00+09:00",
      }),
    ]

    const [y2026] = computeNisaSummaries([ADULT], txs, 2026)
    expect(y2026.lifetime_used).toBe(0)
    expect(y2026.warnings).toHaveLength(1)
  })

  it("12月買付（翌年1月受渡）の後に12月売却（受渡日未設定）があっても翌年に誤って枠復活せず警告すること", () => {
    const txs = [
      nisaTx({
        transaction_id: 1,
        transaction_type: "buy",
        account_type: "NISA(成長投資枠)",
        symbol: "8058",
        quantity: 100,
        price: 1000,
        transaction_date: "2026-12-28T00:00:00+09:00",
        effective_date: "2027-01-04",
      }),
      nisaTx({
        transaction_id: 2,
        transaction_type: "sell",
        account_type: "NISA(成長投資枠)",
        symbol: "8058",
        quantity: 100,
        price: 1200,
        transaction_date: "2026-12-29T00:00:00+09:00",
        effective_date: "2026-12-29",
      }),
    ]

    const [y2027] = computeNisaSummaries([ADULT], txs, 2027)
    expect(y2027).toMatchObject({
      growth_used: 100_000,
      lifetime_used: 100_000,
      lifetime_pending_release: 100_000,
    })
    expect(y2027.warnings).toHaveLength(1)

    const [y2028] = computeNisaSummaries([ADULT], txs, 2028)
    expect(y2028).toMatchObject({ lifetime_used: 0, lifetime_pending_release: 0 })
  })

  it("生涯上限到達後に当年全売却しても当年枠は復活せず、翌年に年間上限の範囲で買い付けできること", () => {
    const txs = [
      nisaTx({
        transaction_id: 1,
        account_id: MINOR.account_id,
        transaction_type: "buy",
        account_type: "NISA(つみたて投資枠)",
        quantity: 1,
        price: 6_000_000,
        transaction_date: "2027-01-10T00:00:00+09:00",
      }),
      nisaTx({
        transaction_id: 2,
        account_id: MINOR.account_id,
        transaction_type: "sell",
        account_type: "NISA(つみたて投資枠)",
        quantity: 1,
        price: 6_500_000,
        transaction_date: "2027-06-01T00:00:00+09:00",
      }),
    ]

    expect(computeNisaSummaries([MINOR], txs, 2027)[0]).toMatchObject({
      lifetime_used: 6_000_000,
      lifetime_limit: 6_000_000,
      lifetime_pending_release: 6_000_000,
    })
    expect(computeNisaSummaries([MINOR], txs, 2028)[0]).toMatchObject({
      accumulation_used: 0,
      accumulation_limit: 600_000,
      lifetime_used: 0,
      lifetime_limit: 6_000_000,
      lifetime_pending_release: 0,
    })
  })
})
