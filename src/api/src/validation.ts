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
