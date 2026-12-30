/**
 * 定時ジョブを本番と同じ `node src/jobs/<job>.ts` の別プロセスで起動し、保存と通知の結果を確かめる
 * （現行 tests/integration/test_jobs.py の移植）
 * RLSが効く investlogix_app の接続で、利用者2人ぶんを動かす。外部APIは src/local/fakes.ts が代替する
 * プロセスが自分で終了すること（DB接続を閉じたこと）と終了コードも、Cloud Run Jobs と同じ形で確かめる
 */
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeEach, expect, it, vi } from "vitest"
import {
  blockedRequests,
  childEnvironment,
  jobScript,
  readOutbox,
  runNode,
} from "../../src/local/environment.ts"
import { dailyCloses } from "../../src/local/fakes.ts"
import { createUser } from "../../src/services/user-service.ts"
import { authUser, call, createTransaction, trade, useExternalApis } from "../api/fixtures.ts"
import { authenticateAs, ownerDatabase, resetDatabase } from "../helpers.ts"

vi.mock("../../src/config.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/config.ts")>()
  return { ...actual, config: { ...actual.config, DB_USER: "investlogix_app", DB_PASSWORD: "app" } }
})

const QUANTITY = 10
// DB接続を閉じ忘れると、接続の待機でプロセスが終わらない。その場合は時間切れで失敗させる
const JOB_TIMEOUT_MS = 15_000
const owner = ownerDatabase()
useExternalApis()
afterAll(() => owner.client.end())

let outbox: string
const env = () =>
  childEnvironment(
    {
      host: process.env.DB_HOST ?? "",
      port: Number(process.env.DB_PORT),
      user: "investlogix_app",
      password: "app",
      database: process.env.DB_NAME ?? "",
    },
    outbox
  )

function runJob(name: string, ...args: string[]) {
  const result = runNode(env(), jobScript(name), ...args)
  expect(result.signal, "時間内にプロセスが終了すること").toBeNull()
  return result
}

beforeEach(async () => {
  await resetDatabase(owner)
  outbox = join(mkdtempSync(join(tmpdir(), "jobs-")), "outbox.jsonl")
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
})

const query = (text: string) => owner.client.unsafe(text)
const closes = dailyCloses("8058")
const latest = closes.at(-1)![1]

it("日次ジョブで、全員の損益が最新の株価で保存されること", { timeout: JOB_TIMEOUT_MS * 2 }, async () => {
  const holdingsSql = "SELECT current_price, unrealized_pl FROM holdings ORDER BY user_id"
  // 取引の登録時は、テスト用の代替応答が返す別の株価が入っている
  expect((await query(holdingsSql)).every((h) => h.current_price !== latest)).toBe(true)

  const result = runJob("recalc_holdings")

  expect(result.status, result.stderr).toBe(0)
  expect(blockedRequests(outbox)).toEqual([])
  // 損益は浮動小数の掛け算なので、誤差の範囲で比べる（現行の pytest.approx と同じ）
  const expected = { current_price: latest, unrealized_pl: expect.closeTo((latest - 1000) * QUANTITY) }
  expect([...(await query(holdingsSql))]).toEqual([expected, expected])
  const prices = await query("SELECT date::text, close FROM price_history ORDER BY date")
  // 取引の登録時に保存した休日の株価は残る。ジョブが取ってきた日の終値で上書きされていればよい
  expect(prices.map((p) => [p.date, p.close])).toEqual(expect.arrayContaining(closes))
})

it("週次ジョブで、合算と口座別の履歴が残り、1人1通のSlack通知が送られること", {
  timeout: JOB_TIMEOUT_MS * 3,
}, async () => {
  expect(runJob("recalc_holdings").status).toBe(0)

  const result = runJob("update_and_notify")

  expect(result.status, result.stderr).toBe(0)
  expect(blockedRequests(outbox)).toEqual([])
  const history = await query(
    "SELECT user_id, account_id IS NULL AS is_total, total_market_value FROM portfolio_history ORDER BY 1, 2"
  )
  expect([...history]).toEqual(
    [1, 2].flatMap((user_id) =>
      [false, true].map((is_total) => ({
        user_id,
        is_total,
        total_market_value: expect.closeTo(latest * QUANTITY),
      }))
    )
  )
  const sent = readOutbox(outbox)
  const opened = sent.filter((e) => e.to.endsWith("conversations.open")).map((e) => e.body?.users)
  const posted = sent.filter((e) => e.to.endsWith("chat.postMessage")).map((e) => JSON.stringify(e.body))
  expect(opened).toEqual(["U_alice", "U_bob"])
  expect(posted).toHaveLength(2)
  for (const message of posted) {
    expect(message).toContain("三菱商事")
    expect(message).toContain("代替の市場概況")
  }
})

it("ジョブが失敗したら、終了コード1でプロセスが終わること", { timeout: JOB_TIMEOUT_MS * 2 }, async () => {
  const result = runJob("reassign_account", "--user-id=1", "--transaction-ids=1e2", "--to-account-id=1")

  expect(result.status).toBe(1)
  expect(result.stdout + result.stderr).toContain("--transaction-ids には正の整数を指定してください")
})
