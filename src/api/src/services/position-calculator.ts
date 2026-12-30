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
    const qty = tx.adjusted_quantity ?? tx.quantity
    const price = tx.adjusted_price ?? tx.price
    let state = states.get(tx.account_id)
    if (!state) {
      state = { quantity: 0, total_cost: 0, realized_pl: 0 }
      states.set(tx.account_id, state)
    }

    if (tx.transaction_type === "buy") {
      state.quantity += qty
      state.total_cost += qty * price
      realizedPlByTxId.set(tx.transaction_id, 0)
      continue
    }

    if (state.quantity + QUANTITY_EPSILON < qty) {
      throw new InsufficientHoldingQuantityError(
        `売却数量が保有数量を超えています: symbol=${symbol} ` +
          `account_id=${tx.account_id} available=${state.quantity} requested=${qty}`
      )
    }
    const averageCost = state.quantity > 0 ? state.total_cost / state.quantity : 0
    const realizedPl = (price - averageCost) * qty
    state.quantity -= qty
    state.total_cost -= averageCost * qty
    state.realized_pl += realizedPl
    if (Math.abs(state.quantity) < QUANTITY_EPSILON) {
      state.quantity = 0
      state.total_cost = 0
    }
    realizedPlByTxId.set(tx.transaction_id, realizedPl)
  }

  const byAccount = new Map([...states].map(([accountId, state]) => [accountId, toTotals([state])]))
  return {
    realized_pl_by_tx_id: realizedPlByTxId,
    by_account: byAccount,
    total: toTotals([...states.values()]),
  }
}
