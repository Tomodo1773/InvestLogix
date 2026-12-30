import { eq } from "drizzle-orm"
import { Hono } from "hono"
import { HTTPException } from "hono/http-exception"
import { z } from "zod"
import { type AppEnv, requireAdmin } from "../auth/middleware.ts"
import type { User } from "../auth/user-context.ts"
import { withUserTransaction } from "../db/index.ts"
import { users } from "../db/schema.ts"
import { createUser } from "../services/user-service.ts"
import { validate } from "../validation.ts"

function toUserResponse(user: User) {
  return {
    user_id: user.user_id,
    username: user.username,
    email: user.email,
    created_at: user.created_at,
    slack_user_id: user.slack_user_id,
    is_admin: user.is_admin ?? false,
  }
}

const userCreate = z.object({ username: z.string(), email: z.string() })
const slackUserIdUpdate = z.object({ slack_user_id: z.string().min(2).max(100) })

export const usersRoute = new Hono<AppEnv>({ strict: false })
  // 認証はCloudflare Accessが行い、ここではアプリ内ユーザーへの解決結果を返すだけ
  .get("/me", (c) => c.json(toUserResponse(c.get("user"))))
  .put("/me/slack-user-id", validate("json", slackUserIdUpdate), async (c) => {
    const { user_id } = c.get("user")
    const { slack_user_id } = c.req.valid("json")
    const [updated] = await withUserTransaction(user_id, (tx) =>
      tx.update(users).set({ slack_user_id }).where(eq(users.user_id, user_id)).returning()
    )
    if (!updated) throw new HTTPException(404, { message: "ユーザーが見つかりません" })
    return c.json(toUserResponse(updated))
  })
  // ここで登録したメールアドレスでAccessログインすると、その利用者として扱われる
  .post("/", requireAdmin, validate("json", userCreate), async (c) =>
    c.json(toUserResponse(await createUser(c.req.valid("json"))))
  )
