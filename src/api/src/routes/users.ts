import { Hono } from "hono"
import type { AppEnv } from "../auth/middleware.ts"
import type { User } from "../auth/user-context.ts"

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

export const usersRoute = new Hono<AppEnv>({ strict: false }).get("/me", (c) =>
  c.json(toUserResponse(c.get("user")))
)
