/**
 * 新NISAの年間投資枠・生涯非課税保有限度額（簿価残高・翌年枠復活）を算出する純粋計算モジュール
 *
 * - 処理順は約定日時（transaction_date, 買付→売却, transaction_id）、枠の帰属年は受渡日（effective_date）
 * - 旧NISA・ジュニアNISAは別枠なので対象外。口座 × 銘柄 × 新NISA預り区分ごとに移動平均簿価を追う
 * - 成人NISAは2024年開始（年間 成長240万/つみたて120万、生涯1,800万/うち成長1,200万）
 * - こどもNISAは2027年開始（年間 つみたて60万、生涯600万/成長0）
 */
import { epochMicros } from "../utils/datetime.ts"
import {
  applyBuyToPool,
  applySellToPool,
  type CostPool,
  effectiveQuantityAndPrice,
} from "./position-calculator.ts"

export const NEW_NISA_TYPES = ["NISA(成長投資枠)", "NISA(つみたて投資枠)"] as const
type NewNisaType = (typeof NEW_NISA_TYPES)[number]
type NisaAccountType = "adult" | "minor"

export type NisaAccountLike = {
  account_id: number
  name: string
  nisa_type: NisaAccountType
}

export type NisaTransactionLike = {
  transaction_id: number
  account_id: number
  symbol: string
  transaction_type: "buy" | "sell"
  account_type: NewNisaType
  quantity: number
  price: number
  adjusted_quantity: number | null
  adjusted_price: number | null
  transaction_date: string
  /** 受渡日（未登録の過去取引はJST約定日）の YYYY-MM-DD */
  effective_date: string
}

export type NisaLimits = {
  startYear: number
  annualGrowth: number
  annualAccumulation: number
  lifetime: number
  lifetimeGrowth: number
}

export type NisaSummaryRow = {
  account_id: number
  account_name: string
  nisa_type: NisaAccountType
  year: number
  growth_used: number
  accumulation_used: number
  growth_limit: number
  accumulation_limit: number
  lifetime_used: number
  lifetime_limit: number
  lifetime_growth_used: number
  lifetime_growth_limit: number
  lifetime_pending_release: number
  lifetime_growth_pending_release: number
  warnings: string[]
}

const ZERO_LIMITS: Omit<NisaLimits, "startYear"> = {
  annualGrowth: 0,
  annualAccumulation: 0,
  lifetime: 0,
  lifetimeGrowth: 0,
}

const NISA_RULES: Record<NisaAccountType, NisaLimits> = {
  adult: {
    startYear: 2024,
    annualGrowth: 2_400_000,
    annualAccumulation: 1_200_000,
    lifetime: 18_000_000,
    lifetimeGrowth: 12_000_000,
  },
  minor: {
    startYear: 2027,
    annualGrowth: 0,
    annualAccumulation: 600_000,
    lifetime: 6_000_000,
    lifetimeGrowth: 0,
  },
}

/** 制度開始年を踏まえた対象年の上限を返す。開始年未満ならすべて0 */
export function getNisaLimits(nisaType: NisaAccountType, year: number): NisaLimits {
  const rule = NISA_RULES[nisaType]
  return year < rule.startYear ? { startYear: rule.startYear, ...ZERO_LIMITS } : rule
}

type Accumulator = {
  growth_used: number
  accumulation_used: number
  lifetime_used: number
  lifetime_growth_used: number
  lifetime_pending_release: number
  lifetime_growth_pending_release: number
  warnings: Set<string>
}

const createAccumulator = (): Accumulator => ({
  growth_used: 0,
  accumulation_used: 0,
  lifetime_used: 0,
  lifetime_growth_used: 0,
  lifetime_pending_release: 0,
  lifetime_growth_pending_release: 0,
  warnings: new Set<string>(),
})

const yearOf = (date: string) => Number(date.slice(0, 4))

/** 口座ごとの年間投資枠・生涯非課税保有限度額（簿価残高）と不整合警告を計算する */
export function computeNisaSummaries(
  accountList: readonly NisaAccountLike[],
  nisaTransactions: readonly NisaTransactionLike[],
  year: number
): NisaSummaryRow[] {
  const accountById = new Map(accountList.map((a) => [a.account_id, a]))
  const totals = new Map(accountList.map((a) => [a.account_id, createAccumulator()]))
  const pools = new Map<string, CostPool & { lastBuyEffectiveYear: number }>()

  // 順序は約定日時で揃え、受渡日未指定との混在による買付・売却の逆転を防ぐ
  const ordered = nisaTransactions
    .filter((tx) => yearOf(tx.effective_date) <= year)
    .toSorted(
      (a, b) =>
        epochMicros(a.transaction_date) - epochMicros(b.transaction_date) ||
        (a.transaction_type === "buy" ? 0 : 1) - (b.transaction_type === "buy" ? 0 : 1) ||
        a.transaction_id - b.transaction_id
    )

  for (const tx of ordered) {
    const account = accountById.get(tx.account_id)
    const total = totals.get(tx.account_id)
    if (!account || !total) continue

    const rule = NISA_RULES[account.nisa_type]
    const effectiveYear = yearOf(tx.effective_date)
    const isGrowth = tx.account_type === "NISA(成長投資枠)"

    if (effectiveYear < rule.startYear) {
      total.warnings.add(
        `制度開始年（${rule.startYear}年）より前の新NISA区分取引があるため集計から除外しました`
      )
      continue
    }
    if (account.nisa_type === "minor" && isGrowth) {
      total.warnings.add(
        "こどもNISA口座に成長投資枠の取引があるため集計から除外しました（CSV表記を確認してください）"
      )
      continue
    }

    const { quantity, price } = effectiveQuantityAndPrice(tx)
    const poolKey = `${tx.account_id}:${tx.symbol}:${tx.account_type}`
    let pool = pools.get(poolKey)
    if (!pool) {
      pool = { quantity: 0, total_cost: 0, lastBuyEffectiveYear: 0 }
      pools.set(poolKey, pool)
    }

    if (tx.transaction_type === "buy") {
      const amount = applyBuyToPool(pool, quantity, price)
      pool.lastBuyEffectiveYear = Math.max(pool.lastBuyEffectiveYear, effectiveYear)
      total.lifetime_used += amount
      if (isGrowth) total.lifetime_growth_used += amount
      if (effectiveYear === year) {
        if (isGrowth) total.growth_used += amount
        else total.accumulation_used += amount
      }
      continue
    }

    const { releasedCost, exceeded } = applySellToPool(pool, quantity)
    if (exceeded) {
      total.warnings.add(
        `売却数量が買付数量を上回る新NISA取引があります（${tx.symbol}）。簿価計算に不整合の可能性があります`
      )
    }
    let releaseYear = effectiveYear
    if (effectiveYear < pool.lastBuyEffectiveYear) {
      total.warnings.add(
        `受渡日が未設定または買付より前の売却取引があります（${tx.symbol}）。枠復活年を買付の受渡年基準で扱いました`
      )
      releaseYear = pool.lastBuyEffectiveYear
    }
    if (releaseYear < year) {
      total.lifetime_used -= releasedCost
      if (isGrowth) total.lifetime_growth_used -= releasedCost
    } else {
      total.lifetime_pending_release += releasedCost
      if (isGrowth) total.lifetime_growth_pending_release += releasedCost
    }
  }

  return accountList.map((account) => {
    const limits = getNisaLimits(account.nisa_type, year)
    const total = totals.get(account.account_id)!
    return {
      account_id: account.account_id,
      account_name: account.name,
      nisa_type: account.nisa_type,
      year,
      growth_used: total.growth_used,
      accumulation_used: total.accumulation_used,
      growth_limit: limits.annualGrowth,
      accumulation_limit: limits.annualAccumulation,
      lifetime_used: Math.max(0, total.lifetime_used),
      lifetime_limit: limits.lifetime,
      lifetime_growth_used: Math.max(0, total.lifetime_growth_used),
      lifetime_growth_limit: limits.lifetimeGrowth,
      lifetime_pending_release: Math.max(0, total.lifetime_pending_release),
      lifetime_growth_pending_release: Math.max(0, total.lifetime_growth_pending_release),
      warnings: [...total.warnings],
    }
  })
}
