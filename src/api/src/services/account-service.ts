/** 証券口座（名義）の取得と、口座ごとのNISA年間投資枠・生涯非課税保有限度額の集計 */
import { and, asc, eq, inArray, sql } from "drizzle-orm"
import type { Executor } from "../db/index.ts"
import { accounts, transactions } from "../db/schema.ts"
import { logger } from "../logger.ts"
import { AccountNotFoundError } from "./errors.ts"
import {
  computeNisaSummaries,
  NEW_NISA_TYPES,
  type NisaSummaryRow,
  type NisaTransactionLike,
} from "./nisa-calculator.ts"

type Account = typeof accounts.$inferSelect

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
 * 口座ごとの年間NISA投資枠・生涯非課税保有限度額の利用状況
 * - 受渡日の年で集計する。受渡日が無い過去の取引は、JSTの約定日で代える
 */
export async function getNisaSummary(tx: Executor, userId: number, year: number): Promise<NisaSummaryRow[]> {
  const accountList = await listAccounts(tx, userId)
  const effectiveDate = sql`COALESCE(${transactions.settlement_date}, (${transactions.transaction_date} AT TIME ZONE 'Asia/Tokyo')::date)`
  const rows = await tx
    .select({
      transaction_id: transactions.transaction_id,
      account_id: transactions.account_id,
      symbol: transactions.symbol,
      transaction_type: transactions.transaction_type,
      account_type: transactions.account_type,
      quantity: transactions.quantity,
      price: transactions.price,
      adjusted_quantity: transactions.adjusted_quantity,
      adjusted_price: transactions.adjusted_price,
      transaction_date: transactions.transaction_date,
      effective_date: sql<string>`${effectiveDate}::text`,
    })
    .from(transactions)
    .where(
      and(
        eq(transactions.user_id, userId),
        inArray(transactions.account_type, [...NEW_NISA_TYPES]),
        sql`EXTRACT(YEAR FROM ${effectiveDate}) <= ${year}`
      )
    )

  logger.info("口座別NISA枠を集計しました", { action: "aggregate", user_id: userId, year })
  return computeNisaSummaries(accountList, rows as NisaTransactionLike[], year)
}
