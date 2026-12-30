import { afterAll, describe, expect, it } from "vitest"
import { migrate } from "../../src/db/migrate.ts"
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
