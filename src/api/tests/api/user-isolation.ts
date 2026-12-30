/**
 * 別の利用者のデータが混ざらないことを、利用者のデータを返すGETをまとめて確かめる
 * 所有者（RLSを迂回）で動かすとアプリ側の user_id の絞り込みを、investlogix_app で動かすとRLSの設定漏れを検出する
 */
import { expect, it } from "vitest"
import { authenticateAs } from "../helpers.ts"
import { authUser, body, call, createTransaction, trade } from "./fixtures.ts"

// 利用者のデータを返すGET。増やしたらここにも足す
const USER_ENDPOINTS = [
  "/api/v1/users/me",
  "/api/v1/accounts/",
  "/api/v1/accounts/nisa-summary?year=2024",
  "/api/v1/holdings/",
  "/api/v1/transactions/",
  "/api/v1/transactions/monthly-summary",
  "/api/v1/transactions/yearly-summary",
  "/api/v1/stock-splits/",
  "/api/v1/dividends/",
  "/api/v1/dividends/monthly",
  "/api/v1/dividends/by-symbol",
  "/api/v1/portfolio/summary",
  "/api/v1/portfolio/history",
  "/api/v1/portfolio/weekly-performance",
]

/** 同じ銘柄を両者に持たせ、混ざれば数量や金額に出るようにする */
async function registerAll(accountId: number, quantity: number, price: number) {
  await createTransaction(accountId, trade("8058", "buy", quantity, price, "2024-01-10T00:00:00+09:00"))
  const res = await call("POST", "/api/v1/stock-splits/", {
    symbol: "8058",
    split_date: "2023-01-01T00:00:00+09:00",
    split_ratio: 2,
  })
  expect(res.status).toBe(201)
  const dividend = await call("POST", "/api/v1/dividends/", {
    symbol: "8058",
    account_id: accountId,
    payment_date: "2024-03-15T00:00:00+09:00",
    shares_owned: quantity,
    // 利用者ごとに金額を変え、混ざれば配当の合計に出るようにする
    total_amount: quantity * 10,
    tax: 0,
    fee: 0,
  })
  expect(dividend.status).toBe(200)
  expect((await call("POST", "/api/v1/portfolio/summary")).status).toBe(200)
}

async function snapshot() {
  const result: Record<string, unknown> = {}
  for (const url of USER_ENDPOINTS) {
    const res = await call("GET", url)
    expect(res.status, url).toBe(200)
    // 応答時刻は呼ぶたびに変わるため比べない
    const data = await body(res)
    delete data.timestamp
    result[url] = data
  }
  return result
}

export function itKeepsUsersIsolated() {
  it("別の利用者が登録しても、自分に見える内容が変わらないこと", async () => {
    const alice = await authUser("alice", "alice@example.com")
    await registerAll(alice.accountId, 100, 3000)

    const before = await snapshot()
    expect(before["/api/v1/holdings/"]).toMatchObject([{ quantity: 100 }])
    expect(before["/api/v1/accounts/nisa-summary?year=2024"]).toMatchObject([{ growth_used: 300000 }])
    expect(before["/api/v1/users/me"]).toMatchObject({ username: "alice", email: "alice@example.com" })
    expect(before["/api/v1/holdings/"]).toMatchObject([{ total_dividend: 1000 }])
    expect(before["/api/v1/portfolio/summary"]).toMatchObject({ total_dividend: 1000 })
    expect(before["/api/v1/portfolio/weekly-performance"]).toMatchObject({
      all_performers: [{ symbol: "8058" }],
    })
    for (const url of USER_ENDPOINTS) expect(before[url], url).not.toEqual([])

    const bob = await authUser("bob", "bob@example.com")
    await registerAll(bob.accountId, 7, 1234)
    expect(await body(await call("GET", "/api/v1/holdings/"))).toMatchObject([{ quantity: 7 }])

    authenticateAs("alice@example.com")
    expect(await snapshot()).toEqual(before)
  })
}
