import { sql } from "drizzle-orm"
import { afterAll, beforeAll, expect, it } from "vitest"
import { setRlsUserId } from "../../src/db/index.ts"
import { accounts, transactions, users } from "../../src/db/schema.ts"
import { jstYearMonth } from "../../src/utils/query.ts"
import { ownerDatabase, resetDatabase } from "../helpers.ts"

const { db, client } = ownerDatabase()

beforeAll(() => resetDatabase({ db, client }))
afterAll(() => client.end())

it("setRlsUserId が current_setting に user_id を設定できること", async () => {
  const setting = await db.transaction(async (tx) => {
    await setRlsUserId(tx, 123)
    const [row] = await tx.execute<{ value: string }>(
      sql`SELECT current_setting('app.current_user_id', true) AS value`
    )
    return row.value
  })

  expect(setting).toBe("123")
})

it("jstYearMonth が年と月のラベル付きカラムを、JSTの暦で返すこと", async () => {
  const [user] = await db.insert(users).values({ username: "u", email: "u@example.com" }).returning()
  const [account] = await db.insert(accounts).values({ user_id: user.user_id, name: "自分" }).returning()
  await db.execute(sql`INSERT INTO stocks (symbol, name, market, security_type, currency)
    VALUES ('7203', 'トヨタ自動車', 'JPX', 'STOCK', 'JPY')`)
  // UTCでは12月だが、JSTでは翌年1月
  await db.insert(transactions).values({
    user_id: user.user_id,
    account_id: account.account_id,
    symbol: "7203",
    transaction_type: "buy",
    quantity: 1,
    price: 1,
    account_type: "特定",
    fee: 0,
    tax: 0,
    transaction_date: "2025-12-31T15:30:00+00:00",
  })

  const [row] = await db.select({ ...jstYearMonth(transactions.transaction_date) }).from(transactions)

  expect(row).toEqual({ year: 2026, month: 1 })
})
