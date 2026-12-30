/**
 * 定時ジョブを本番と同じ investlogix_app の接続で動かし、保存と通知の結果を確かめる（現行 tests/integration/test_jobs.py の移植）
 * RLSが効く接続で、利用者2人ぶんを動かす。外部APIは tests/api/fixtures.ts の代替応答を使う
 */
import { sql } from "drizzle-orm"
import { afterAll, beforeEach, expect, it, vi } from "vitest"
import { db } from "../../src/db/index.ts"
import { recalcHoldings } from "../../src/jobs/recalc-holdings.ts"
import { runForEachUser } from "../../src/jobs/runner.ts"
import { updateAndNotifyUser } from "../../src/jobs/update-and-notify.ts"
import { createUser } from "../../src/services/user-service.ts"
import { addDays, todayJst } from "../../src/utils/datetime.ts"
import { authUser, call, createTransaction, external, trade, useExternalApis } from "../api/fixtures.ts"
import { authenticateAs, ownerDatabase, resetDatabase } from "../helpers.ts"

vi.mock("../../src/config.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/config.ts")>()
  return { ...actual, config: { ...actual.config, DB_USER: "investlogix_app", DB_PASSWORD: "app" } }
})

const QUANTITY = 10
const owner = ownerDatabase()
useExternalApis()
afterAll(() => owner.client.end())

// 日次ジョブが取ってくる直近7日の終値（登録時の株価と違う値）
const closes = [6, 5, 4, 3, 2, 1, 0].map((days, i) => [addDays(todayJst(), -days), 1100 + i * 10] as const)
const latest = closes.at(-1)![1]

beforeEach(async () => {
  await resetDatabase(owner)
  for (const name of ["alice", "bob"]) {
    const { accountId } = await authUser(name, `${name}@example.com`)
    await call("PUT", "/api/v1/users/me/slack-user-id", { slack_user_id: `U_${name}` })
    await createTransaction(
      accountId,
      trade("8058", "buy", QUANTITY, 1000, "2024-01-10T00:00:00+09:00", "特定")
    )
  }
  // 通知先の無い利用者は週次ジョブの対象にしない
  await createUser({ username: "carol", email: "carol@example.com" })
  authenticateAs("")
  external.jpPrices = closes.map(([date, close]) => ({
    Date: date,
    AdjO: close,
    AdjH: close,
    AdjL: close,
    AdjC: close,
    AdjVo: 1_000_000,
  }))
})

const query = (text: string) => owner.client.unsafe(text)

it("アプリの接続がRLSを迂回できないロールであること", async () => {
  const [row] = await db.execute<{ role: string }>(sql`SELECT current_user AS role`)
  expect(row.role).toBe("investlogix_app")
})

it("日次ジョブで、全員の損益が最新の株価で保存されること", async () => {
  const holdingsSql = "SELECT current_price, unrealized_pl FROM holdings ORDER BY user_id"
  expect((await query(holdingsSql)).every((h) => h.current_price !== latest)).toBe(true)

  const result = await runForEachUser("recalc_holdings", recalcHoldings)

  expect(result).toEqual({ failureCount: 0, failedSymbols: new Set() })
  const expected = { current_price: latest, unrealized_pl: (latest - 1000) * QUANTITY }
  expect([...(await query(holdingsSql))]).toEqual([expected, expected])
  const prices = await query("SELECT date::text, close FROM price_history ORDER BY date")
  expect(prices.map((p) => [p.date, p.close])).toEqual(closes.map(([date, close]) => [date, close]))
})

it("週次ジョブで、合算と口座別の履歴が残り、1人1通のSlack通知が送られること", async () => {
  await runForEachUser("recalc_holdings", recalcHoldings)

  const result = await runForEachUser("update_and_notify", updateAndNotifyUser, {
    notificationUsersOnly: true,
  })

  expect(result).toEqual({ failureCount: 0, failedSymbols: new Set() })
  const history = await query(
    "SELECT user_id, account_id IS NULL AS is_total, total_market_value FROM portfolio_history ORDER BY 1, 2"
  )
  expect([...history]).toEqual(
    [1, 2].flatMap((user_id) =>
      [false, true].map((is_total) => ({ user_id, is_total, total_market_value: latest * QUANTITY }))
    )
  )
  const opened = external.calls.slack
    .filter((c) => c.method === "conversations.open")
    .map((c) => c.body.users)
  const posted = external.calls.slack.filter((c) => c.method === "chat.postMessage")
  expect(opened).toEqual(["U_alice", "U_bob"])
  expect(posted).toHaveLength(2)
  for (const message of posted) {
    const blocks = JSON.stringify(message.body.blocks)
    expect(blocks).toContain("三菱商事")
    expect(blocks).toContain("代替の市場概況")
  }
})
