import { type AnyColumn, sql } from "drizzle-orm"

/**
 * JSTでの年と月を取り出す列
 * - timestamptzはUTCで比較されるため、JSTの月境界で集計するにはタイムゾーンを変えてから取り出す
 * - EXTRACTはnumericを返す（postgres.jsでは文字列）ため、intにして数値で受け取る
 */
export function jstYearMonth(column: AnyColumn) {
  const local = sql`(${column} AT TIME ZONE 'Asia/Tokyo')`
  return {
    year: sql<number>`EXTRACT(YEAR FROM ${local})::int`.as("year"),
    month: sql<number>`EXTRACT(MONTH FROM ${local})::int`.as("month"),
  }
}
