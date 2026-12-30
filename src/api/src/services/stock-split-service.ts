/** 株式分割（stock_splits）の登録・一覧・削除。変更のたびに該当銘柄の調整値と保有を作り直す */
import { and, desc, eq } from "drizzle-orm"
import type { Executor } from "../db/index.ts"
import { stockSplits, stocks } from "../db/schema.ts"
import { logger } from "../logger.ts"
import { DuplicateStockSplitError, StockNotFoundError } from "./errors.ts"
import { rebuildPosition } from "./holding-service.ts"

type SplitInput = { symbol: string; split_date: string; split_ratio: number }

/**
 * 株式分割を登録し、過去の取引の調整値を作り直す
 * - 分割は取引のある銘柄に登録するものなので、未登録の銘柄は外部APIで登録せず StockNotFoundError
 * - 同じ銘柄・同じ基準日の重複は、調整値に比率が二重に掛かるため DuplicateStockSplitError
 */
export async function createStockSplit(tx: Executor, userId: number, input: SplitInput) {
  const [stock] = await tx
    .select({ symbol: stocks.symbol })
    .from(stocks)
    .where(eq(stocks.symbol, input.symbol))
  if (!stock) throw new StockNotFoundError(`Stock not found: ${input.symbol}`)

  const [duplicate] = await tx
    .select({ split_id: stockSplits.split_id })
    .from(stockSplits)
    .where(
      and(
        eq(stockSplits.user_id, userId),
        eq(stockSplits.symbol, input.symbol),
        eq(stockSplits.split_date, input.split_date)
      )
    )
  if (duplicate) {
    throw new DuplicateStockSplitError(`Stock split already registered: ${input.symbol} ${input.split_date}`)
  }

  const [split] = await tx
    .insert(stockSplits)
    .values({ ...input, user_id: userId })
    .returning()
  await rebuildPosition(tx, userId, input.symbol)
  logger.info("StockSplitを登録しました", {
    action: "create",
    user_id: userId,
    symbol: input.symbol,
    split_id: split.split_id,
  })
  return split
}

/** 株式分割の履歴（基準日の新しい順）。銘柄名を添える */
export async function listStockSplits(tx: Executor, userId: number, symbol?: string) {
  const rows = await tx
    .select({ split: stockSplits, stock_name: stocks.name })
    .from(stockSplits)
    .leftJoin(stocks, eq(stockSplits.symbol, stocks.symbol))
    .where(and(eq(stockSplits.user_id, userId), symbol ? eq(stockSplits.symbol, symbol) : undefined))
    .orderBy(desc(stockSplits.split_date))
  return rows.map(({ split, stock_name }) => ({ ...split, stock_name }))
}

/** 株式分割を削除し、調整値を作り直す。見つからなければ false */
export async function deleteStockSplit(tx: Executor, userId: number, splitId: number): Promise<boolean> {
  const [deleted] = await tx
    .delete(stockSplits)
    .where(and(eq(stockSplits.split_id, splitId), eq(stockSplits.user_id, userId)))
    .returning({ symbol: stockSplits.symbol })
  if (!deleted) return false
  await rebuildPosition(tx, userId, deleted.symbol)
  logger.info("StockSplitを削除しました", {
    action: "delete",
    user_id: userId,
    symbol: deleted.symbol,
    split_id: splitId,
  })
  return true
}
