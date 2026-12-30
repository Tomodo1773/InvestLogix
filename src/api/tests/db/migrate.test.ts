import { readFile } from "node:fs/promises"
import { afterAll, describe, expect, it } from "vitest"
import { createDatabase } from "../../src/db/index.ts"
import { migrate, registerBaseline } from "../../src/db/migrate.ts"
import { accounts, stocks, transactions, users } from "../../src/db/schema.ts"
import { ownerDatabase } from "../helpers.ts"

const { client: sql } = ownerDatabase()
afterAll(() => sql.end())

const USER_TABLES = ["accounts", "dividend", "holdings", "portfolio_history", "stock_splits", "transactions"]

describe("migrate", () => {
  it("ベースラインを適用済みとして記録し、2回目は何も流さない", async () => {
    const rows = await sql`SELECT filename FROM public.schema_migrations`
    expect(rows.map((r) => r.filename)).toEqual(["0000_baseline.sql"])
    expect(await migrate(sql)).toEqual([])
  })

  it("利用者のデータを持つ全テーブルでRLSを強制する", async () => {
    const rows = await sql`
      SELECT relname FROM pg_class
      WHERE relnamespace = 'public'::regnamespace AND relrowsecurity AND relforcerowsecurity
    `
    expect(rows.map((r) => r.relname)).toEqual(expect.arrayContaining(USER_TABLES))
  })
})

describe("registerBaseline", () => {
  it.each([
    ["alembic_version が無い", []],
    ["旧Alembicが最新版まで適用されていない", ["a1b2c3d4e5f6"]],
  ])("%sDBには記録せず失敗する", async (_, versions) => {
    await withProdlike(async (prod) => {
      if (versions.length) {
        await prod.client.unsafe("CREATE TABLE alembic_version (version_num varchar(32) PRIMARY KEY)")
        await prod.client`INSERT INTO alembic_version ${prod.client(versions.map((version_num) => ({ version_num })))}`
      }
      await expect(registerBaseline(prod.client)).rejects.toThrow(/c7d8e9f0a1b2/)
      const [{ exists }] =
        await prod.client`SELECT to_regclass('public.schema_migrations') IS NOT NULL AS exists`
      expect(exists).toBe(false)
    })
  })

  it("旧Alembicで作った本番相当のDBに登録しても、データを変えずに以後のマイグレーションを空にする", async () => {
    await withProdlike(async (prod) => {
      await prod.client.unsafe("CREATE TABLE alembic_version (version_num varchar(32) PRIMARY KEY)")
      await prod.client`INSERT INTO alembic_version VALUES ('c7d8e9f0a1b2')`
      const [user] = await prod.db.insert(users).values({ username: "u", email: "u@example.com" }).returning()
      const [account] = await prod.db
        .insert(accounts)
        .values({ user_id: user.user_id, name: "自分", nisa_type: "adult" })
        .returning()
      await prod.db
        .insert(stocks)
        .values({ symbol: "8058", name: "三菱商事", market: "JPX", security_type: "STOCK", currency: "JPY" })
      await prod.db.insert(transactions).values({
        user_id: user.user_id,
        account_id: account.account_id,
        symbol: "8058",
        transaction_type: "buy",
        quantity: 100,
        price: 2000,
        account_type: "特定",
        fee: 0,
        tax: 0,
      })
      const snapshot = () => prod.client`SELECT * FROM transactions JOIN accounts USING (account_id, user_id)`
      const before = await snapshot()

      await registerBaseline(prod.client)
      await registerBaseline(prod.client)

      expect(await migrate(prod.client)).toEqual([])
      const rows = await prod.client`SELECT filename FROM public.schema_migrations`
      expect(rows.map((r) => r.filename)).toEqual(["0000_baseline.sql"])
      expect(await snapshot()).toEqual(before)
    })
  })
})

/** 本番と同じく、旧Alembicの最新版（＝ベースライン）のスキーマを持ち、schema_migrations が無いDBで試す */
async function withProdlike(fn: (prod: ReturnType<typeof createDatabase>) => Promise<void>) {
  await sql.unsafe("DROP DATABASE IF EXISTS prodlike")
  await sql.unsafe("CREATE DATABASE prodlike")
  const prod = createDatabase({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: "prodlike",
  })
  try {
    const baseline = await readFile(new URL("../../migrations/0000_baseline.sql", import.meta.url), "utf8")
    await prod.client.unsafe(baseline).simple()
    await fn(prod)
  } finally {
    await prod.client.end()
    await sql.unsafe("DROP DATABASE prodlike")
  }
}
