/** 時系列ポジション計算エンジン（position-calculator）のユニットテスト */
import { describe, expect, it } from "vitest"
import { InsufficientHoldingQuantityError } from "../../src/services/errors.ts"
import {
  applySellToPool,
  QUANTITY_EPSILON,
  replaySymbolTransactions,
  type TransactionLike,
} from "../../src/services/position-calculator.ts"

// 金額・数量は小数点以下9桁まで一致を求める（toBeCloseTo の既定は2桁で、数量の誤差を見逃す）
const DIGITS = 9

/** DBの取引行に近い形。預り区分は計算に使わないが、口座内で区分を跨ぐケースを読み取れるよう残す */
function fakeTx(
  transaction_id: number,
  account_id: number,
  account_type: string,
  transaction_type: "buy" | "sell",
  quantity: number,
  price: number,
  transaction_date: string
): TransactionLike & { account_type: string } {
  return {
    transaction_id,
    account_id,
    account_type,
    transaction_type,
    quantity,
    price,
    transaction_date: `${transaction_date}T00:00:00+09:00`,
    adjusted_quantity: null,
    adjusted_price: null,
  }
}

describe("replaySymbolTransactions", () => {
  it("部分売却 → 追加購入 → 再売却 で移動平均取得単価と実現損益が正確に計算されること", () => {
    const txs = [
      // 100株 @ 100円 (cost=10,000)
      fakeTx(1, 1, "特定", "buy", 100.0, 100.0, "2024-01-01"),
      // 50株 @ 150円で部分売却 → 実現損益=(150-100)*50=2,500, 残50株, cost=5,000
      fakeTx(2, 1, "特定", "sell", 50.0, 150.0, "2024-02-01"),
      // 50株 @ 200円で追加購入 → 残100株, cost=15,000, avg=150
      fakeTx(3, 1, "特定", "buy", 50.0, 200.0, "2024-03-01"),
      // 40株 @ 250円で再売却 → 実現損益=(250-150)*40=4,000, 残60株, cost=9,000, avg=150
      fakeTx(4, 1, "特定", "sell", 40.0, 250.0, "2024-04-01"),
    ]

    const result = replaySymbolTransactions(txs, "8058")

    expect(result.realized_pl_by_tx_id.get(2)).toBeCloseTo(2500.0, DIGITS)
    expect(result.realized_pl_by_tx_id.get(4)).toBeCloseTo(4000.0, DIGITS)
    expect(result.total.quantity).toBeCloseTo(60.0, DIGITS)
    expect(result.total.average_cost).toBeCloseTo(150.0, DIGITS)
    expect(result.total.total_cost).toBeCloseTo(9000.0, DIGITS)
    expect(result.total.realized_pl).toBeCloseTo(6500.0, DIGITS)
  })

  it("全売却後に異なる単価で再購入しても過去の取得単価が残らないこと", () => {
    const txs = [
      fakeTx(1, 1, "特定", "buy", 100.0, 1000.0, "2024-01-01"),
      fakeTx(2, 1, "特定", "sell", 100.0, 1200.0, "2024-02-01"),
      fakeTx(3, 1, "特定", "buy", 50.0, 2000.0, "2024-03-01"),
    ]

    const result = replaySymbolTransactions(txs, "8058")

    expect(result.total.quantity).toBeCloseTo(50.0, DIGITS)
    expect(result.total.average_cost).toBeCloseTo(2000.0, DIGITS)
    expect(result.total.total_cost).toBeCloseTo(100000.0, DIGITS)
    expect(result.total.realized_pl).toBeCloseTo(20000.0, DIGITS)
  })

  it("別口座間（親・子）では取得単価・売却可能数が独立していること", () => {
    const txs = [
      fakeTx(1, 1, "特定", "buy", 100.0, 1000.0, "2023-01-01"),
      fakeTx(2, 2, "ジュニアNISA", "buy", 100.0, 2000.0, "2023-06-01"),
      // 口座1の50株を1500円で売却 → 口座1の取得単価1000円基準で実現損益+25,000円
      fakeTx(3, 1, "特定", "sell", 50.0, 1500.0, "2024-06-01"),
    ]

    const result = replaySymbolTransactions(txs, "8058")

    expect(result.realized_pl_by_tx_id.get(3)).toBeCloseTo(25000.0, DIGITS)
    expect(result.by_account.get(1)?.quantity).toBeCloseTo(50.0, DIGITS)
    expect(result.by_account.get(1)?.total_cost).toBeCloseTo(50000.0, DIGITS)
    expect(result.by_account.get(2)?.quantity).toBeCloseTo(100.0, DIGITS)
    expect(result.by_account.get(2)?.total_cost).toBeCloseTo(200000.0, DIGITS)
    expect(result.total.quantity).toBeCloseTo(150.0, DIGITS)
    expect(result.total.total_cost).toBeCloseTo(250000.0, DIGITS)

    // 口座1の残50株に対し60株売却はエラー（口座2の100株と合算されない）
    const txsOver = [...txs, fakeTx(4, 1, "特定", "sell", 60.0, 1500.0, "2024-07-01")]
    expect(() => replaySymbolTransactions(txsOver, "8058")).toThrow(InsufficientHoldingQuantityError)
  })

  it("旧NISA購入→非課税期間満了の課税口座払出→特定口座売却が同一口座内で正常計算されること", () => {
    const txs = [
      fakeTx(1, 1, "旧NISA", "buy", 10.0, 10000.0, "2020-03-03"),
      fakeTx(2, 1, "特定", "sell", 9.5, 30000.0, "2025-01-29"),
    ]

    const result = replaySymbolTransactions(txs, "JP90C000J569")

    expect(result.realized_pl_by_tx_id.get(2)).toBeCloseTo(190000.0, DIGITS)
    expect(result.by_account.get(1)?.quantity).toBeCloseTo(0.5, DIGITS)
    expect(result.by_account.get(1)?.average_cost).toBeCloseTo(10000.0, DIGITS)
    expect(result.total.quantity).toBeCloseTo(0.5, DIGITS)
  })

  it("過去日付の買付を後から追加しても時系列順にリプレイされ実現損益が正しくなること", () => {
    const txs = [
      // IDは新しいが日付が古い買付（CSV等で後から投入されたケース）
      fakeTx(10, 1, "特定", "buy", 100.0, 1000.0, "2024-01-01"),
      fakeTx(2, 1, "特定", "buy", 100.0, 2000.0, "2024-02-01"),
      fakeTx(3, 1, "特定", "sell", 100.0, 2500.0, "2024-03-01"),
    ]

    const result = replaySymbolTransactions(txs, "8058")

    // 移動平均1500円に対し2500円で100株売却 → +100,000円
    expect(result.realized_pl_by_tx_id.get(3)).toBeCloseTo(100000.0, DIGITS)
    expect(result.total.quantity).toBeCloseTo(100.0, DIGITS)
    expect(result.total.average_cost).toBeCloseTo(1500.0, DIGITS)
  })

  it("同日売買で売却IDが買付IDより先でも、買付→売却の順でリプレイされること", () => {
    const txs = [
      // CSVプレビュー順等で売却が先に登録されて transaction_id が小さくても安全に処理される
      fakeTx(1, 1, "特定", "sell", 100.0, 1200.0, "2025-05-01"),
      fakeTx(2, 1, "特定", "buy", 100.0, 1000.0, "2025-05-01"),
    ]

    const result = replaySymbolTransactions(txs, "8058")

    expect(result.realized_pl_by_tx_id.get(1)).toBeCloseTo(20000.0, DIGITS)
    expect(result.total.quantity).toBe(0)
    expect(result.total.total_cost).toBe(0)
  })

  it("applySellToPoolは数量がちょうどEPSILON以下のときも残高を0にリセットすること", () => {
    const pool = { quantity: QUANTITY_EPSILON, total_cost: 1 }

    const result = applySellToPool(pool, QUANTITY_EPSILON)

    expect(result.exceeded).toBe(false)
    expect(pool).toEqual({ quantity: 0, total_cost: 0 })
  })
})
