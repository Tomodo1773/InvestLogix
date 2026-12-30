/** 証券口座（名義）の取得と、口座ごとのNISA年間投資枠の集計 */
import { and, asc, eq, inArray, sql } from "drizzle-orm"
import type { Executor } from "../db/index.ts"
import { accounts, transactions } from "../db/schema.ts"
import { logger } from "../logger.ts"
import { AccountNotFoundError } from "./errors.ts"

type Account = typeof accounts.$inferSelect

// [成長投資枠の上限, つみたて投資枠の上限]
const NISA_ANNUAL_LIMITS = {
  adult: [2_400_000, 1_200_000],
  minor: [0, 600_000],
} as const

/** 利用者の口座一覧（作成順） */
export function listAccounts(tx: Executor, userId: number): Promise<Account[]> {
  return tx.select().from(accounts).where(eq(accounts.user_id, userId)).orderBy(asc(accounts.account_id))
}

/** 利用者が持つ口座であることを確かめて返す。他人の口座や存在しない口座なら AccountNotFoundError */
export async function ensureAccountExists(tx: Executor, userId: number, accountId: number): Promise<Account> {
  const [account] = await tx
    .select()
    .from(accounts)
    .where(and(eq(accounts.user_id, userId), eq(accounts.account_id, accountId)))
  if (!account) {
    logger.info("Accountが見つかりませんでした", { action: "select", user_id: userId, account_id: accountId })
    throw new AccountNotFoundError(`Account not found: account_id=${accountId}`)
  }
  return account
}

/**
 * 口座ごとの年間NISA投資枠の利用状況
 * - 受渡日の年で集計する。受渡日が無い過去の取引は、JSTの約定日で代える
 */
export async function getNisaSummary(tx: Executor, userId: number, year: number) {
  const accountList = await listAccounts(tx, userId)
  const effectiveDate = sql`COALESCE(${transactions.settlement_date}, (${transactions.transaction_date} AT TIME ZONE 'Asia/Tokyo')::date)`
  const rows = await tx
    .select({
      account_id: transactions.account_id,
      account_type: transactions.account_type,
      total: sql<number>`SUM(${transactions.price} * ${transactions.quantity})`,
    })
    .from(transactions)
    .where(
      and(
        eq(transactions.user_id, userId),
        eq(transactions.transaction_type, "buy"),
        inArray(transactions.account_type, ["NISA(成長投資枠)", "NISA(つみたて投資枠)"]),
        sql`EXTRACT(YEAR FROM ${effectiveDate}) = ${year}`
      )
    )
    .groupBy(transactions.account_id, transactions.account_type)

  const used = (accountId: number, accountType: string) =>
    rows.find((r) => r.account_id === accountId && r.account_type === accountType)?.total ?? 0

  logger.info("口座別NISA枠を集計しました", { action: "aggregate", user_id: userId, year })
  return accountList.map((account) => {
    const [growthLimit, accumulationLimit] = NISA_ANNUAL_LIMITS[account.nisa_type]
    return {
      account_id: account.account_id,
      account_name: account.name,
      nisa_type: account.nisa_type,
      year,
      growth_used: used(account.account_id, "NISA(成長投資枠)"),
      accumulation_used: used(account.account_id, "NISA(つみたて投資枠)"),
      growth_limit: growthLimit,
      accumulation_limit: accumulationLimit,
    }
  })
}
