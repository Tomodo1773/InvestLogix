import type { Holding } from "@/lib/api/types"

const JAPANESE_STOCK_UNIT = 100

export interface UnitLotGroup {
  accountId: number
  label: string
  quantity: number
}

export function isJapaneseStock(holding: Holding) {
  return holding.country === "JP" && holding.security_type === "STOCK"
}

export function getUnitLotGroups(holding: Holding): UnitLotGroup[] {
  const totalsByAccount = new Map<number, UnitLotGroup>()

  for (const item of holding.account_holdings) {
    const existing = totalsByAccount.get(item.account_id)
    if (existing) {
      existing.quantity += item.quantity
    } else {
      totalsByAccount.set(item.account_id, {
        accountId: item.account_id,
        label: item.account_name,
        quantity: item.quantity,
      })
    }
  }

  return Array.from(totalsByAccount.values()).filter((group) => group.quantity > 0)
}

export function hasUnitLot(holding: Holding) {
  return (
    isJapaneseStock(holding) &&
    getUnitLotGroups(holding).some((group) => group.quantity >= JAPANESE_STOCK_UNIT)
  )
}

export function getLotStatusSortValue(holding: Holding) {
  if (!isJapaneseStock(holding)) return 0
  if (hasUnitLot(holding)) return 2
  return 1
}
