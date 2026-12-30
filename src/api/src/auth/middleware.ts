import { createMiddleware } from "hono/factory"
import { HTTPException } from "hono/http-exception"
import { logger } from "../logger.ts"
import { ACCESS_JWT_HEADER, AccessTokenError, authenticateAccessRequest } from "./cloudflare-access.ts"
import { resolveUser, type User } from "./user-context.ts"

export type AppEnv = { Variables: { user: User } }

/**
 * Access JWTを検証し、アプリ内の利用者をコンテキストへ載せる
 * - 未認証は401。理由（ヘッダー欠落か署名不正か）は攻撃者に手掛かりを与えないため区別しない
 * - Access認証済みでもアプリ未登録なら403
 * - トランザクションは持たない（各サービスの withUserTransaction で閉じる）
 */
export const requireUser = createMiddleware<AppEnv>(async (c, next) => {
  let email: string
  try {
    ;({ email } = await authenticateAccessRequest(c.req.header(ACCESS_JWT_HEADER)))
  } catch (error) {
    if (!(error instanceof AccessTokenError)) throw error
    logger.warning("Access JWTの検証に失敗しました", { action: "verify", reason: error.message })
    throw new HTTPException(401, { message: "認証が必要です" })
  }

  const user = await resolveUser({ email })
  if (!user) {
    logger.warning("Access IDに対応するUserがいません", { action: "select", email })
    throw new HTTPException(403, { message: "このアカウントはInvestLogixに登録されていません" })
  }

  c.set("user", user)
  await next()
})

/** 管理者だけに許す操作の前に掛ける（requireUser の後） */
export const requireAdmin = createMiddleware<AppEnv>(async (c, next) => {
  if (!c.get("user").is_admin) throw new HTTPException(403, { message: "管理者権限が必要です" })
  await next()
})
