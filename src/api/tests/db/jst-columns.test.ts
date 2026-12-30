/** DBの日時列をJSTのISO文字列で読み出すことのテスト（APIの応答はこの値をそのまま返す） */
import { afterAll, beforeAll, expect, it } from "vitest"
import { accounts, dividends, stocks, transactions, users } from "../../src/db/schema.ts"
import { ownerDatabase, resetDatabase } from "../helpers.ts"

const { db, client } = ownerDatabase()
let ids: { user_id: number; account_id: number }

beforeAll(async () => {
  await resetDatabase({ db, client })
  const [user] = await db.insert(users).values({ username: "u", email: "u@example.com" }).returning()
  const [account] = await db.insert(accounts).values({ user_id: user.user_id, name: "自分" }).returning()
  await db
    .insert(stocks)
    .values({ symbol: "8058", name: "三菱商事", market: "JPX", security_type: "STOCK", currency: "JPY" })
  ids = { user_id: user.user_id, account_id: account.account_id }
})
afterAll(() => client.end())

it("取引日時をJST ISO形式で読み出すこと", async () => {
  const [row] = await db
    .insert(transactions)
    .values({
      ...ids,
      symbol: "8058",
      transaction_type: "buy",
      quantity: 100,
      price: 3000,
      account_type: "NISA(成長投資枠)",
      fee: 0,
      tax: 0,
      transaction_date: "2024-01-01T15:00:00+00:00",
    })
    .returning()

  // UTC 15:00 = JST 翌日 00:00
  expect(row.transaction_date).toBe("2024-01-02T00:00:00+09:00")
})

it("配当の支払日をJST ISO形式で読み出すこと", async () => {
  const [row] = await db
    .insert(dividends)
    .values({
      ...ids,
      symbol: "8058",
      payment_date: "2024-03-14T15:00:00+00:00",
      shares_owned: 100,
      total_amount: 25000,
      tax: 2500,
      fee: 0,
    })
    .returning()

  // UTC 15:00 = JST 翌日 00:00
  expect(row.payment_date).toBe("2024-03-15T00:00:00+09:00")
})
