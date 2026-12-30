/** 認証済みユーザーの解決とユーザー管理APIのテスト */
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest"
import app from "../../src/app.ts"
import { users } from "../../src/db/schema.ts"
import { createUser } from "../../src/services/user-service.ts"
import { authenticateAs, ownerDatabase, resetDatabase } from "../helpers.ts"

const owner = ownerDatabase()

// 応答の型はテストで検査するので、ここでは任意のJSONとして扱う
// biome-ignore lint/suspicious/noExplicitAny: テストの応答本文
const body = async (res: Response): Promise<any> => res.json()

const json = (body: unknown) => ({
  body: JSON.stringify(body),
  headers: { "Content-Type": "application/json" },
})

beforeEach(() => resetDatabase(owner))
afterEach(() => authenticateAs(""))
afterAll(() => owner.client.end())

async function authUser() {
  await createUser({ username: "testuser", email: "test@example.com" })
  authenticateAs("test@example.com")
}

async function authAdminUser() {
  await createUser({ username: "adminuser", email: "admin@example.com" }, true)
  authenticateAs("admin@example.com")
}

describe("GET /api/v1/users/me", () => {
  it("認証済みユーザーの情報を返すこと", async () => {
    await authUser()

    const res = await app.request("/api/v1/users/me")

    expect(res.status).toBe(200)
    const data = await body(res)
    expect(data.username).toBe("testuser")
    expect(data.email).toBe("test@example.com")
  })

  it("末尾スラッシュ付きでも、日時をJSTで返すこと", async () => {
    await owner.db.insert(users).values({
      username: "carol",
      email: "carol@example.com",
      created_at: "2026-12-30 00:00:00.5+00",
    })
    authenticateAs("carol@example.com")

    const res = await app.request("/api/v1/users/me/")

    expect(res.status).toBe(200)
    expect(await body(res)).toEqual({
      user_id: expect.any(Number),
      username: "carol",
      email: "carol@example.com",
      created_at: "2026-12-30T09:00:00.500000+09:00",
      slack_user_id: null,
      is_admin: false,
    })
  })

  it("Access JWTが無いリクエストを拒否すること（Cloud Runへの直アクセス対策）", async () => {
    const res = await app.request("/api/v1/users/me")

    expect(res.status).toBe(401)
  })

  it("Access認証は通ってもアプリに未登録の利用者を拒否すること", async () => {
    authenticateAs("stranger@example.com")

    const res = await app.request("/api/v1/users/me")

    expect(res.status).toBe(403)
  })

  it("存在しないパスは { detail } で404を返す", async () => {
    await authUser()

    const res = await app.request("/api/v1/nothing")

    expect(res.status).toBe(404)
    expect(await body(res)).toEqual({ detail: "Not Found" })
  })
})

describe("POST /api/v1/users", () => {
  it("管理者が新規ユーザーを登録できること", async () => {
    await authAdminUser()
    const userData = { username: "testuser2", email: "test2@example.com" }

    const res = await app.request("/api/v1/users/", { method: "POST", ...json(userData) })

    expect(res.status).toBe(200)
    const data = await body(res)
    expect(data.username).toBe(userData.username)
    expect(data.email).toBe(userData.email)
  })

  it("重複するユーザー名/メールアドレスの登録を拒否すること", async () => {
    await authAdminUser()
    const userData = { username: "testuser3", email: "test3@example.com" }

    await app.request("/api/v1/users/", { method: "POST", ...json(userData) })
    const res = await app.request("/api/v1/users/", { method: "POST", ...json(userData) })

    expect(res.status).toBe(400)
    expect((await body(res)).detail).toBe("Username or email already registered")
  })

  it("管理者権限のないユーザーからのユーザー登録を拒否すること", async () => {
    await authUser()
    const userData = { username: "newuser", email: "newuser@example.com" }

    const res = await app.request("/api/v1/users/", { method: "POST", ...json(userData) })

    expect(res.status).toBe(403)
    expect((await body(res)).detail).toBe("管理者権限が必要です")
  })
})

describe("PUT /api/v1/users/me/slack-user-id", () => {
  it("Slack User IDを更新できること", async () => {
    await authUser()

    const res = await app.request("/api/v1/users/me/slack-user-id", {
      method: "PUT",
      ...json({ slack_user_id: "U1234567890" }),
    })

    expect(res.status).toBe(200)
    expect((await body(res)).slack_user_id).toBe("U1234567890")
  })

  it("空の値を拒否すること", async () => {
    await authUser()

    const res = await app.request("/api/v1/users/me/slack-user-id", {
      method: "PUT",
      ...json({ slack_user_id: "" }),
    })

    expect(res.status).toBe(422)
  })
})
