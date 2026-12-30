import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { users } from "../../src/db/schema.ts"
import { ownerDatabase } from "../helpers.ts"

const owner = ownerDatabase()
let app: typeof import("../../src/app.ts")["default"]

beforeAll(async () => {
  await owner.db.insert(users).values({
    username: "carol",
    email: "carol@example.com",
    created_at: "2026-12-30 00:00:00.5+00",
  })
  vi.stubEnv("DEV_AUTH_EMAIL", "carol@example.com")
  // config.ts は読み込み時に環境変数を固定するため、読み直させる
  vi.resetModules()
  app = (await import("../../src/app.ts")).default
})

afterAll(async () => {
  await owner.db.delete(users)
  await owner.client.end()
  vi.unstubAllEnvs()
})

describe("GET /api/v1/users/me", () => {
  it("ログイン中の利用者をJSTの日時で返す", async () => {
    const res = await app.request("/api/v1/users/me/")

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      user_id: expect.any(Number),
      username: "carol",
      email: "carol@example.com",
      created_at: "2026-12-30T09:00:00.500000+09:00",
      slack_user_id: null,
      is_admin: false,
    })
  })

  it("存在しないパスは { detail } で404を返す", async () => {
    const res = await app.request("/api/v1/nothing")

    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ detail: "Not Found" })
  })
})
