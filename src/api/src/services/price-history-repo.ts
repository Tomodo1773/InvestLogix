/**
 * 価格履歴テーブル(price_history)の薄いリポジトリ層
 * 外部APIは呼ばない。stock-price-fetcher.ts から DB 読み取り経路として利用される。
 */
import { and, asc, desc, eq, gte, inArray, lt, sql } from "drizzle-orm"
import type { Executor } from "../db/index.ts"
import { priceHistory } from "../db/schema.ts"
import { addDays, nowJst, todayJst } from "../utils/datetime.ts"

export type PriceRow = {
  date: string
  open: number
  high: number
  low: number
  close: number
  volume: number | null
}

/** 直近 N カレンダー日分の価格を日付昇順で返す。該当が無ければ空配列 */
export async function getRecentPrices(db: Executor, symbol: string, daysBack: number): Promise<PriceRow[]> {
  return (await getRecentPricesBySymbol(db, [symbol], daysBack)).get(symbol) ?? []
}

/** 複数銘柄の直近 N カレンダー日分の価格を1回のクエリで読み、銘柄ごとに日付昇順で返す */
export async function getRecentPricesBySymbol(
  db: Executor,
  symbols: string[],
  daysBack: number
): Promise<Map<string, PriceRow[]>> {
  const result = new Map<string, PriceRow[]>()
  if (!symbols.length) return result
  const rows = await db
    .select({
      symbol: priceHistory.symbol,
      date: priceHistory.date,
      open: priceHistory.open,
      high: priceHistory.high,
      low: priceHistory.low,
      close: priceHistory.close,
      volume: priceHistory.volume,
    })
    .from(priceHistory)
    .where(and(inArray(priceHistory.symbol, symbols), gte(priceHistory.date, addDays(todayJst(), -daysBack))))
    .orderBy(asc(priceHistory.symbol), asc(priceHistory.date))
  for (const { symbol, ...row } of rows) result.set(symbol, [...(result.get(symbol) ?? []), row])
  return result
}

/** 最新営業日の終値を返す。該当が無ければ null */
export async function getLatestClose(db: Executor, symbol: string): Promise<number | null> {
  const [row] = await db
    .select({ close: priceHistory.close })
    .from(priceHistory)
    .where(eq(priceHistory.symbol, symbol))
    .orderBy(desc(priceHistory.date))
    .limit(1)
  return row?.close ?? null
}

/** ON CONFLICT (symbol, date) DO UPDATE で複数件 upsert。書き込み件数を返す */
export async function upsertPrices(db: Executor, symbol: string, rows: PriceRow[]): Promise<number> {
  if (!rows.length) return 0
  const now = nowJst()
  const payload = rows.map((r) => ({ ...r, symbol, last_updated: now }))
  await db
    .insert(priceHistory)
    .values(payload)
    .onConflictDoUpdate({
      target: [priceHistory.symbol, priceHistory.date],
      set: {
        open: sql`excluded.open`,
        high: sql`excluded.high`,
        low: sql`excluded.low`,
        close: sql`excluded.close`,
        volume: sql`excluded.volume`,
        last_updated: sql`excluded.last_updated`,
      },
    })
  return payload.length
}

/** keepDays より古い行を削除。削除件数を返す */
export async function pruneOldPrices(db: Executor, symbol: string, keepDays = 21): Promise<number> {
  const threshold = addDays(todayJst(), -keepDays)
  const deleted = await db
    .delete(priceHistory)
    .where(and(eq(priceHistory.symbol, symbol), lt(priceHistory.date, threshold)))
    .returning({ date: priceHistory.date })
  return deleted.length
}
