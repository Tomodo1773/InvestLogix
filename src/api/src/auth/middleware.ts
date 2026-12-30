import { createMiddleware } from "hono/factory"
import { HTTPException } from "hono/http-exception"
import { config } from "../config.ts"
import { findUserByEmail, type User } from "./user-context.ts"

export type AppEnv = { Variables: { user: User } }

/**
 * 利用者を解決してコンテキストへ載せる。トランザクションは持たない（各サービスの withUserTransaction で閉じる）
 * TODO(Commit 2): DEV_AUTH_EMAIL が無いときは Cf-Access-Jwt-Assertion を検証してメールアドレスを得る
 */
export const requireUser = createMiddleware<AppEnv>(async (c, next) => {
  const email = config.DEV_AUTH_EMAIL
  if (!email) throw new HTTPException(401, { message: "認証が必要です" })

  const user = await findUserByEmail(email)
  if (!user) throw new HTTPException(403, { message: "このアカウントはInvestLogixに登録されていません" })

  c.set("user", user)
  await next()
})
