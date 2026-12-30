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
  jobScript,
  localSettings,
  readOutbox,
  runNode,
} from "../../src/local/environment.ts"
import { DELISTED_CODE, dailyCloses } from "../../src/local/fakes.ts"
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
const settings = () =>
  localSettings(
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
  const result = runNode(settings(), [jobScript(name), ...args], JOB_TIMEOUT_MS)
  expect(result.signal, "時間内にプロセスが終了すること").toBeNull()
  return result
}

const accountIds = new Map<string, number>()
beforeEach(async () => {
  await resetDatabase(owner)
  outbox = join(mkdtempSync(join(tmpdir(), "jobs-")), "outbox.jsonl")
  for (const name of ["alice", "bob"]) {
    const { accountId } = await authUser(name, `${name}@example.com`)
    accountIds.set(name, accountId)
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

const query = (text: string, params: string[] = []) => owner.client.unsafe(text, params)
const closes = dailyCloses("8058")
const latest = closes.at(-1)![1]
const holdingsSql =
  "SELECT user_id, symbol, current_price, unrealized_pl FROM holdings ORDER BY user_id, symbol"
// 損益は浮動小数の掛け算なので、誤差の範囲で比べる（現行の pytest.approx と同じ）
const updated8058 = (user_id: number) => ({
  user_id,
  symbol: "8058",
  current_price: latest,
  unrealized_pl: expect.closeTo((latest - 1000) * QUANTITY),
})

async function pricesOf(symbol: string): Promise<[string, number][]> {
  const rows = await query("SELECT date::text, close FROM price_history WHERE symbol = $1 ORDER BY date", [
    symbol,
  ])
  return rows.map((p) => [p.date, p.close])
}
const isWeekend = (date: string) => [0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay())

it("日次ジョブで、全員の損益が最新の株価で保存されること", { timeout: JOB_TIMEOUT_MS * 2 }, async () => {
  const before = await pricesOf("8058")
  // 取引の登録時は、テスト用の代替応答が返す別の株価が入っている
  expect((await query(holdingsSql)).every((h) => h.current_price !== latest)).toBe(true)

  const result = runJob("recalc_holdings")

  expect(result.status, result.stderr).toBe(0)
  expect(blockedRequests(outbox)).toEqual([])
  expect([...(await query(holdingsSql))]).toEqual([updated8058(1), updated8058(2)])
  // ジョブが保存するのは取ってきた平日の終値だけ。取引の登録時に保存した休日の行は、そのまま残ってよい
  const kept = before.filter(([date]) => isWeekend(date))
  expect(await pricesOf("8058")).toEqual([...closes, ...kept].sort(([a], [b]) => a.localeCompare(b)))
})

it("日次ジョブで1人の銘柄が取れなくても次の利用者を処理し、最後に終了コード1で終わること", {
  timeout: JOB_TIMEOUT_MS * 2,
}, async () => {
  authenticateAs("alice@example.com")
  await createTransaction(
    accountIds.get("alice")!,
    trade(DELISTED_CODE, "buy", 1, 500, "2024-01-10T00:00:00+09:00", "特定")
  )
  authenticateAs("")

  const result = runJob("recalc_holdings")

  expect(result.status).toBe(1)
  expect(result.stdout + result.stderr).toContain(`"failed_symbols":["${DELISTED_CODE}"]`)
  expect(blockedRequests(outbox)).toEqual([])
  const rows = await query(holdingsSql)
  expect(rows.filter((h) => h.symbol === "8058")).toEqual([updated8058(1), updated8058(2)])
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

it("週次ジョブで1人の通知に失敗しても次の利用者へ送り、最後に終了コード1で終わること", {
  timeout: JOB_TIMEOUT_MS * 3,
}, async () => {
  expect(runJob("recalc_holdings").status).toBe(0)
  // Slackの利用者IDの形でないため、DMを開けない
  await query("UPDATE users SET slack_user_id = 'NOT_A_SLACK_ID' WHERE username = 'alice'")

  const result = runJob("update_and_notify")

  expect(result.status).toBe(1)
  expect(blockedRequests(outbox)).toEqual([])
  const sent = readOutbox(outbox)
  const opened = sent.filter((e) => e.to.endsWith("conversations.open")).map((e) => e.body?.users)
  expect(opened).toEqual(["NOT_A_SLACK_ID", "U_bob"])
  expect(sent.filter((e) => e.to.endsWith("chat.postMessage"))).toHaveLength(1)
  // 通知に失敗した利用者も、履歴は保存されている
  const history = await query("SELECT DISTINCT user_id FROM portfolio_history ORDER BY user_id")
  expect(history.map((h) => h.user_id)).toEqual([1, 2])
})

it("ジョブが失敗したら、終了コード1でプロセスが終わること", { timeout: JOB_TIMEOUT_MS * 2 }, async () => {
  const result = runJob("reassign_account", "--user-id=1", "--transaction-ids=1e2", "--to-account-id=1")

  expect(result.status).toBe(1)
  expect(result.stdout + result.stderr).toContain("--transaction-ids には正の整数を指定してください")
})
