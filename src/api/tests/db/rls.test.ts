/**
 * 本番と同じ、RLSを迂回できないアプリ用ロールでの実DB動作検証
 *
 * 通常のAPIテストはRLSを迂回する所有者で動くため、新規ユーザー作成時のデフォルト口座INSERTが
 * RLS下で実際に通ること、設定漏れのテーブルが無いことをここで検証する。
 */
import { sql } from "drizzle-orm"
import { afterAll, beforeEach, expect, it } from "vitest"
import { setRlsUserId } from "../../src/db/index.ts"
import { accounts, stocks, transactions, users } from "../../src/db/schema.ts"
import { createUser } from "../../src/services/user-service.ts"
import { appDatabase, ownerDatabase, resetDatabase } from "../helpers.ts"

const owner = ownerDatabase()
const app = appDatabase()
const APP_ROLE = "investlogix_app"

beforeEach(() => resetDatabase(owner))
afterAll(() => Promise.all([owner.client.end(), app.client.end()]))

const selectAccountUserIds = async (executor: Pick<typeof app.db, "select">) =>
  (await executor.select({ user_id: accounts.user_id }).from(accounts)).map((r) => r.user_id)

it("RLS下でも、管理者の操作から新規ユーザーとデフォルト口座を作れ、口座は利用者ごとに隔離されること", async () => {
  // 既存の管理者(user_id=1)と、その口座・取引
  const [admin] = await owner.db
    .insert(users)
    .values({ username: "owner", email: "owner@example.com", is_admin: true })
    .returning()
  const [adminAccount] = await owner.db
    .insert(accounts)
    .values({ user_id: admin.user_id, name: "自分" })
    .returning()
  await owner.db
    .insert(stocks)
    .values({ symbol: "8058", name: "三菱商事", market: "JPX", security_type: "STOCK", currency: "JPY" })

  // POST /users/ と同じ、RLS未設定の接続から作成する
  const newUser = await createUser({ username: "newuser", email: "new@example.com" }, false, app.db)

  await app.db.transaction(async (tx) => {
    // 管理者のコンテキストからは、新ユーザーの口座は見えない
    await setRlsUserId(tx, admin.user_id)
    expect(await selectAccountUserIds(tx)).toEqual([admin.user_id])

    // 新ユーザーのコンテキストへ切り替えれば、新ユーザーのデフォルト口座が見える
    await setRlsUserId(tx, newUser.user_id)
    const [newAccount] = await tx.select().from(accounts)
    expect(newAccount).toMatchObject({ user_id: newUser.user_id, name: "自分" })
    expect(newAccount.account_id).not.toBe(adminAccount.account_id)

    // 複合FKにより、新ユーザーが他ユーザーの口座IDへ取引をINSERTできない
    const crossInsert = tx.transaction((sp) =>
      sp.insert(transactions).values({
        user_id: newUser.user_id,
        account_id: adminAccount.account_id,
        symbol: "8058",
        transaction_type: "buy",
        quantity: 1,
        price: 1000,
        account_type: "特定",
        fee: 0,
        tax: 0,
      })
    )
    await expect(crossInsert).rejects.toMatchObject({ cause: { code: "23503" } })
  })
})

it("テーブルを足したとき、RLSとアプリ用ロールの設定漏れに気づけること", async () => {
  const misconfiguredTables = await owner.client`
    SELECT relname FROM pg_class c
    WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace AND relname <> 'schema_migrations'
      AND NOT (
          relrowsecurity
          AND has_table_privilege(${APP_ROLE}, oid, 'SELECT')
          AND has_table_privilege(${APP_ROLE}, oid, 'INSERT')
          AND EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = c.oid)
      )`
  const unusableSequences = await owner.client`
    SELECT sequencename FROM pg_sequences
    WHERE NOT has_sequence_privilege(${APP_ROLE}, format('%I.%I', schemaname, sequencename), 'USAGE')`
  const openPolicies = await owner.client`
    SELECT DISTINCT tablename, roles::text[] AS roles FROM pg_policies
    WHERE coalesce(qual, '') NOT LIKE '%app.current_user_id%'
    ORDER BY tablename`
  // マイグレーションの管理表は、ポリシーなしのRLSで所有者以外から隠す
  const [migrationsTable] = await owner.client`
    SELECT relrowsecurity, has_table_privilege(${APP_ROLE}, oid, 'SELECT') AS app_can_select
    FROM pg_class WHERE oid = 'public.schema_migrations'::regclass`

  expect(misconfiguredTables).toEqual([])
  expect(unusableSequences).toEqual([])
  // 利用者で絞らないポリシーは、共有テーブルとusersだけ。アプリ用ロールに限らないと、SupabaseのData APIに公開される
  const shared = ["price_history", "stock_jpx_details", "stock_us_details", "stocks", "users"]
  expect(openPolicies.map((r) => ({ ...r }))).toEqual(
    shared.map((tablename) => ({ tablename, roles: [APP_ROLE] }))
  )
  expect({ ...migrationsTable }).toEqual({ relrowsecurity: true, app_can_select: false })
})

it("アプリの接続では、user_id で絞り忘れても他人の行に届かず、確定後は誰の行も見えないこと", async () => {
  for (const name of ["alice", "bob"]) {
    await createUser({ username: name, email: `${name}@example.com` }, false, app.db)
  }

  await app.db.transaction(async (tx) => {
    await setRlsUserId(tx, 1)
    expect((await tx.execute(sql`UPDATE accounts SET name = 'x'`)).count).toBe(1)
    expect((await tx.execute(sql`UPDATE users SET slack_user_id = 'x'`)).count).toBe(1)
    const escalate = tx.transaction((sp) => sp.execute(sql`UPDATE users SET is_admin = true`))
    await expect(escalate).rejects.toMatchObject({
      cause: { message: expect.stringMatching(/permission denied/) },
    })
    // CSV取込は失敗した行だけをSAVEPOINTで戻す。そのあとも利用者の設定が残ること
    expect(await selectAccountUserIds(tx)).toEqual([1])
  })

  expect(await selectAccountUserIds(app.db)).toEqual([])
})
