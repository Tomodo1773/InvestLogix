/**
 * 取引履歴から移動平均法でポジションと実現損益を算出する純粋計算モジュール
 *
 * DB に依存せず、1銘柄の取引リストを口座（account_id）ごとに時系列リプレイする。
 * 旧NISA・ジュニアNISA の非課税期間満了による特定口座への自動払出（課税口座払出）では
 * 取引履歴に移管行が出ないため、同一口座内は預かり区分を跨いで移動平均を計算し、
 * 別口座間（親・子供など）のポジションのみ独立管理する。
 * 通常登録・株式分割再計算・バッチ更新・口座付け替えジョブのすべてから共用する。
 */
import { epochMicros } from "../utils/datetime.ts"
import { InsufficientHoldingQuantityError } from "./errors.ts"

export const QUANTITY_EPSILON = 1e-9

/** リプレイ計算に必要な取引の最小インタフェース */
export type TransactionLike = {
  transaction_id: number
  account_id: number
  transaction_type: "buy" | "sell"
  quantity: number
  price: number
  adjusted_quantity: number | null
  adjusted_price: number | null
  transaction_date: string
}

/** 口座単位または全口座合算の集計結果 */
type PositionTotals = {
  quantity: number
  total_cost: number
  average_cost: number
  realized_pl: number
}

/** 1銘柄分の時系列リプレイ結果 */
export type PositionReplayResult = {
  realized_pl_by_tx_id: Map<number, number>
  by_account: Map<number, PositionTotals>
  total: PositionTotals
}

type AccountState = { quantity: number; total_cost: number; realized_pl: number }

/** 移動平均で数量と簿価原価を持つ最小のプール（ポジション計算とNISA枠計算で共用） */
export type CostPool = { quantity: number; total_cost: number }

/** 株式分割の調整値があれば優先した数量・単価 */
export function effectiveQuantityAndPrice(tx: {
  quantity: number
  price: number
  adjusted_quantity: number | null
  adjusted_price: number | null
}) {
  return {
    quantity: tx.adjusted_quantity ?? tx.quantity,
    price: tx.adjusted_price ?? tx.price,
  }
}

/** 買付をプールへ加算し、取得金額を返す */
export function applyBuyToPool(pool: CostPool, quantity: number, price: number): number {
  const amount = quantity * price
  pool.quantity += quantity
  pool.total_cost += amount
  return amount
}

/**
 * 売却を移動平均でプールから減算し、売却された簿価原価を返す
 * - 呼び出し元が数量不足を例外にする場合は、事前に quantity と pool.quantity を比べる
 */
export function applySellToPool(
  pool: CostPool,
  quantity: number
): { averageCost: number; soldQuantity: number; releasedCost: number; exceeded: boolean } {
  if (pool.quantity <= QUANTITY_EPSILON) {
    const exceeded = quantity > QUANTITY_EPSILON
    pool.quantity = 0
    pool.total_cost = 0
    return { averageCost: 0, soldQuantity: 0, releasedCost: 0, exceeded }
  }
  const exceeded = pool.quantity + QUANTITY_EPSILON < quantity
  const averageCost = pool.total_cost / pool.quantity
  const soldQuantity = Math.min(quantity, pool.quantity)
  const releasedCost = averageCost * soldQuantity
  pool.quantity -= soldQuantity
  pool.total_cost -= releasedCost
  if (Math.abs(pool.quantity) <= QUANTITY_EPSILON) {
    pool.quantity = 0
    pool.total_cost = 0
  }
  return { averageCost, soldQuantity, releasedCost, exceeded }
}

function toTotals(states: AccountState[]): PositionTotals {
  let quantity = states.reduce((sum, s) => sum + s.quantity, 0)
  let total_cost = states.reduce((sum, s) => sum + s.total_cost, 0)
  const realized_pl = states.reduce((sum, s) => sum + s.realized_pl, 0)
  if (Math.abs(quantity) < QUANTITY_EPSILON) {
    quantity = 0
    total_cost = 0
  }
  const average_cost = quantity > 0 ? total_cost / quantity : 0
  return { quantity, total_cost, average_cost, realized_pl }
}

/**
 * 1銘柄の全取引を時系列でリプレイし、口座単位の移動平均法でポジションと実現損益を計算する
 * - 取引の順序は内部で transaction_date, 買付→売却, transaction_id の昇順に整列する
 * - 同一口座内で売却数量が保有数量を超えたら InsufficientHoldingQuantityError
 */
export function replaySymbolTransactions(
  transactions: readonly TransactionLike[],
  symbol = ""
): PositionReplayResult {
  // SBI証券CSVは時刻を持たないため、同日売買は登録順によらず買付→売却の順でリプレイする
  const sorted = [...transactions].sort(
    (a, b) =>
      epochMicros(a.transaction_date) - epochMicros(b.transaction_date) ||
      (a.transaction_type === "buy" ? 0 : 1) - (b.transaction_type === "buy" ? 0 : 1) ||
      a.transaction_id - b.transaction_id
  )

  const states = new Map<number, AccountState>()
  const realizedPlByTxId = new Map<number, number>()

  for (const tx of sorted) {
    const { quantity: qty, price } = effectiveQuantityAndPrice(tx)
    let state = states.get(tx.account_id)
    if (!state) {
      state = { quantity: 0, total_cost: 0, realized_pl: 0 }
      states.set(tx.account_id, state)
    }

    if (tx.transaction_type === "buy") {
      applyBuyToPool(state, qty, price)
      realizedPlByTxId.set(tx.transaction_id, 0)
      continue
    }

    if (state.quantity + QUANTITY_EPSILON < qty) {
      throw new InsufficientHoldingQuantityError(
        `売却数量が保有数量を超えています: symbol=${symbol} ` +
          `account_id=${tx.account_id} available=${state.quantity} requested=${qty}`
      )
    }
    const { averageCost } = applySellToPool(state, qty)
    const realizedPl = (price - averageCost) * qty
    state.realized_pl += realizedPl
    realizedPlByTxId.set(tx.transaction_id, realizedPl)
  }

  const byAccount = new Map([...states].map(([accountId, state]) => [accountId, toTotals([state])]))
  return {
    realized_pl_by_tx_id: realizedPlByTxId,
    by_account: byAccount,
    total: toTotals([...states.values()]),
  }
}
