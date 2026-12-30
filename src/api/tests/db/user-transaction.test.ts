import { count, eq } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { withUserTransaction } from "../../src/db/index.ts"
import { accounts, users } from "../../src/db/schema.ts"
import { appDatabase, ownerDatabase } from "../helpers.ts"

const owner = ownerDatabase()
const app = appDatabase()
let alice: number
let bob: number

beforeAll(async () => {
  const inserted = await owner.db
    .insert(users)
    .values([
      { username: "alice", email: "alice@example.com" },
      { username: "bob", email: "bob@example.com" },
    ])
    .returning({ user_id: users.user_id })
  ;[alice, bob] = inserted.map((u) => u.user_id)
  await owner.db.insert(accounts).values([
    { user_id: alice, name: "本人" },
    { user_id: bob, name: "本人" },
  ])
})

afterAll(async () => {
  await owner.db.delete(accounts)
  await owner.db.delete(users)
  await Promise.all([owner.client.end(), app.client.end()])
})

describe("withUserTransaction", () => {
  it("アプリのロールでは、設定した利用者の行だけが見える", async () => {
    const rows = await withUserTransaction(alice, (tx) => tx.select().from(accounts), app.db)
    expect(rows.map((r) => r.user_id)).toEqual([alice])
  })

  it("トランザクションの外では利用者の行が見えない", async () => {
    expect(await app.db.select().from(accounts)).toEqual([])
  })

  it("業務例外が起きると、それまでの書き込みを取り消す", async () => {
    const insertThenFail = withUserTransaction(
      bob,
      async (tx) => {
        await tx.insert(accounts).values({ user_id: bob, name: "家族" })
        throw new Error("売却数量が保有数量を超えています")
      },
      app.db
    )
    await expect(insertThenFail).rejects.toThrow("売却数量")

    const [row] = await owner.db.select({ n: count() }).from(accounts).where(eq(accounts.user_id, bob))
    expect(row.n).toBe(1)
  })

  it("他人のuser_idでは書き込めない", async () => {
    const write = withUserTransaction(
      alice,
      (tx) => tx.insert(accounts).values({ user_id: bob, name: "なりすまし" }),
      app.db
    )
    await expect(write).rejects.toThrow()
  })
})
