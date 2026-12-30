import { Hono } from "hono"
import { HTTPException } from "hono/http-exception"
import { type AppEnv, requireUser } from "./auth/middleware.ts"
import { usersRoute } from "./routes/users.ts"

const app = new Hono<AppEnv>({ strict: false })

// ルート単位で書き忘れても素通りしないよう、APIの入口でまとめて掛ける
app.use("/api/*", requireUser)

// 画面側は { detail: string } を表示する（現行FastAPIと同じ形）
app.notFound((c) => c.json({ detail: "Not Found" }, 404))
app.onError((err, c) => {
  if (err instanceof HTTPException) return c.json({ detail: err.message }, err.status)
  console.error(err)
  return c.json({ detail: "Internal Server Error" }, 500)
})

const routes = app.route("/api/v1/users", usersRoute)

export type AppType = typeof routes
export default app
