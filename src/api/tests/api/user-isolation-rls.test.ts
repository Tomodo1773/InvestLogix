/**
 * 利用者の分離（本番と同じ investlogix_app の接続）
 * RLSが効くため、どこかで利用者の設定を忘れると自分のデータも見えなくなり、ここで失敗する
 */
import { sql } from "drizzle-orm"
import { afterAll, beforeEach, expect, it, vi } from "vitest"
import { db } from "../../src/db/index.ts"
import { ownerDatabase, resetDatabase } from "../helpers.ts"
import { useExternalApis } from "./fixtures.ts"
import { itKeepsUsersIsolated } from "./user-isolation.ts"

// アプリ全体のDB接続をRLSを迂回できないロールへ差し替える（ADR 0006）
vi.mock("../../src/config.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/config.ts")>()
  return { ...actual, config: { ...actual.config, DB_USER: "investlogix_app", DB_PASSWORD: "app" } }
})

const owner = ownerDatabase()
useExternalApis()
beforeEach(() => resetDatabase(owner))
afterAll(() => owner.client.end())

it("アプリの接続がRLSを迂回できないロールであること", async () => {
  const [row] = await db.execute<{ role: string }>(sql`SELECT current_user AS role`)
  expect(row.role).toBe("investlogix_app")
})

itKeepsUsersIsolated()
