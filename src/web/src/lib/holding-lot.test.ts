import { describe, expect, it } from "vitest"
import { createHolding } from "@/test/factories"
import { getLotStatusSortValue, getUnitLotGroups, hasUnitLot } from "./holding-lot"

describe("holding-lot", () => {
  it("同一口座内の異なる預かり区分を合算して単元判定する", () => {
    const holding = createHolding({
      country: "JP",
      security_type: "STOCK",
      account_holdings: [
        { account_id: 1, account_name: "自分", account_type: "NISA(成長投資枠)", quantity: 80 },
        { account_id: 1, account_name: "自分", account_type: "特定", quantity: 20 },
      ],
    })

    expect(getUnitLotGroups(holding)).toEqual([{ accountId: 1, label: "自分", quantity: 100 }])
    expect(hasUnitLot(holding)).toBe(true)
    expect(getLotStatusSortValue(holding)).toBe(2)
  })

  it("異なる口座（親と子）の株数は合算しない", () => {
    const holding = createHolding({
      country: "JP",
      security_type: "STOCK",
      account_holdings: [
        { account_id: 1, account_name: "自分", account_type: "特定", quantity: 50 },
        { account_id: 2, account_name: "長男", account_type: "ジュニアNISA", quantity: 50 },
      ],
    })

    expect(getUnitLotGroups(holding)).toEqual([
      { accountId: 1, label: "自分", quantity: 50 },
      { accountId: 2, label: "長男", quantity: 50 },
    ])
    expect(hasUnitLot(holding)).toBe(false)
    expect(getLotStatusSortValue(holding)).toBe(1)
  })

  it("複数口座のうち1口座でも100株以上なら単元ありと判定する", () => {
    const holding = createHolding({
      country: "JP",
      security_type: "STOCK",
      account_holdings: [
        { account_id: 1, account_name: "自分", account_type: "特定", quantity: 100 },
        { account_id: 2, account_name: "長男", account_type: "ジュニアNISA", quantity: 50 },
      ],
    })

    expect(hasUnitLot(holding)).toBe(true)
    expect(getLotStatusSortValue(holding)).toBe(2)
  })

  it("日本株以外は単元判定の対象外にする", () => {
    const holding = createHolding({
      country: "US",
      security_type: "STOCK",
      account_holdings: [{ account_id: 1, account_name: "自分", account_type: "特定", quantity: 100 }],
    })

    expect(hasUnitLot(holding)).toBe(false)
    expect(getLotStatusSortValue(holding)).toBe(0)
  })
})
