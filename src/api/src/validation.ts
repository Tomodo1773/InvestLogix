import { zValidator } from "@hono/zod-validator"
import type { ValidationTargets } from "hono"
import { type ZodType, z } from "zod"
import { fromJstInput } from "./utils/datetime.ts"

/**
 * 入力検証。失敗したら422で { detail: string } を返す（画面は detail の文字列をそのまま表示する）
 */
export function validate<Target extends keyof ValidationTargets, Schema extends ZodType>(
  target: Target,
  schema: Schema
) {
  return zValidator(target, schema, (result, c) => {
    if (result.success) return
    const issue = result.error.issues[0]
    const where = issue.path.length ? `${issue.path.join(".")}: ` : ""
    return c.json({ detail: `${where}${issue.message}` }, 422)
  })
}

/** 日時の入力。タイムゾーンが無いものはJSTとして解釈し、JSTのISO文字列にそろえる */
export const jstDateTime = z.string().transform((value, ctx) => {
  try {
    return fromJstInput(value)
  } catch {
    ctx.addIssue({ code: "custom", message: "日時の形式が正しくありません" })
    return z.NEVER
  }
})

const DECIMAL = /^\s*[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?\s*$/
const INTEGER = /^[+-]?\d+$/
const POSITIVE_INT_MAX = 2_147_483_647

/**
 * 数値の入力。"100.0" のような数値の文字列も受け付ける
 * - NaN・Infinityは z.number() が拒否する
 */
export const numeric = <Schema extends ZodType<number, number>>(schema: Schema) =>
  z.union([z.number(), z.string().regex(DECIMAL, "数値で指定してください").transform(Number)]).pipe(schema)

/** クエリ・パス・フォームの整数。空文字を0にしないよう z.coerce は使わない */
export const intText = z.string().regex(INTEGER, "整数で指定してください").transform(Number)

/** DBの integer 列に入る正の整数ID */
export const positiveIntId = z.number().int().min(1).max(POSITIVE_INT_MAX)

/** クエリの口座ID（省略可） */
export const accountIdQuery = z.object({ account_id: intText.pipe(positiveIntId).optional() })
