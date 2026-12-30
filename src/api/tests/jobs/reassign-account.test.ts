/** 口座移行・誤取込訂正ジョブのテスト（現行 tests/jobs/test_reassign_account.py の移植と、dry-run / --apply） */
import { eq } from "drizzle-orm"
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { withUserTransaction } from "../../src/db/index.ts"
import { accounts, dividends, transactions } from "../../src/db/schema.ts"
import { runCli, runReassign } from "../../src/jobs/reassign-account.ts"
import { authUser, body, call, createTransaction, trade, useExternalApis } from "../api/fixtures.ts"
import { ownerDatabase, resetDatabase } from "../helpers.ts"

const owner = ownerDatabase()
useExternalApis()
beforeEach(() => resetDatabase(owner))
afterEach(() => vi.restoreAllMocks())
afterAll(() => owner.client.end())

async function createDividend(accountId: number, symbol: string, shares: number, amount: number) {
  const res = await call("POST", "/api/v1/dividends/", {
    symbol,
    account_id: accountId,
    payment_date: "2023-06-01T00:00:00+09:00",
    shares_owned: shares,
    total_amount: amount,
    tax: 0,
    fee: 0,
  })
  expect(res.status).toBe(200)
  return body(res)
}

/** 親（特定）と子（ジュニアNISA）で8058を重複保有し、7203はジュニアNISAだけで持つ */
async function setupJuniorNisa() {
  const { user, accountId } = await authUser()
  await createTransaction(accountId, trade("8058", "buy", 100, 2000, "2023-01-01T00:00:00+09:00", "特定"))
  await createTransaction(
    accountId,
    trade("8058", "buy", 50, 3000, "2023-02-01T00:00:00+09:00", "ジュニアNISA")
  )
  await createTransaction(
    accountId,
    trade("7203", "buy", 30, 2500, "2023-03-01T00:00:00+09:00", "ジュニアNISA")
  )
  const div8058 = await createDividend(accountId, "8058", 50, 500)
  const div7203 = await createDividend(accountId, "7203", 30, 300)
  return { userId: user.user_id, accountId, div8058, div7203 }
}

describe("runReassign", () => {
  it("口座作成・ジュニアNISA移行・重複銘柄の配当の検出・明示IDの付け替えができること", async () => {
    const { userId, accountId, div8058, div7203 } = await setupJuniorNisa()
    const run = (options: Parameters<typeof runReassign>[2]) =>
      withUserTransaction(userId, (tx) => runReassign(tx, userId, options))

    // 1. 子供2人の口座を作る
    const created = await run({
      createAccounts: [
        ["長男", "minor"],
        ["次男", "minor"],
      ],
    })
    expect(created.createdAccounts).toHaveLength(2)
    const child1Id = created.createdAccounts[0][0]

    // 2. ジュニアNISAの移行。重複保有の8058の配当は手で決める
    const moved = await run({ moveJuniorNisaTo: child1Id })
    expect(moved.movedTransactionIds).toHaveLength(2)
    expect(moved.movedDividendIds).toEqual([div7203.dividend_id])
    expect(moved.ambiguousDividends.map((d) => d.dividend_id)).toEqual([div8058.dividend_id])
    expect(moved.violations).toEqual([])

    // 3. 重複銘柄の配当をIDで長男の口座へ付け替える
    const fixed = await run({ dividendIds: [div8058.dividend_id], toAccountId: child1Id })
    expect(fixed.movedDividendIds).toEqual([div8058.dividend_id])

    const [movedDividend] = await owner.db
      .select()
      .from(dividends)
      .where(eq(dividends.dividend_id, div8058.dividend_id))
    expect(movedDividend.account_id).toBe(child1Id)
    const parentTxs = await owner.db.select().from(transactions).where(eq(transactions.account_id, accountId))
    expect(parentTxs.map((t) => t.account_type)).toEqual(["特定"])
    expect(await owner.db.select().from(accounts).where(eq(accounts.user_id, userId))).toHaveLength(3)
  })

  it("付け替え先の口座が無ければ取引IDの指定を拒否すること", async () => {
    const { userId } = await setupJuniorNisa()

    await expect(
      withUserTransaction(userId, (tx) => runReassign(tx, userId, { transactionIds: [1] }))
    ).rejects.toThrow("--to-account-id")
  })
})

describe("runCli", () => {
  // PostgreSQL の integer の上限（2147483647）を超える値と、空の要素も拒否する
  it.each([
    "1,1e2",
    "1,1.5",
    "1,-1",
    "1,0x10",
    "1,2147483648",
    "1,,2",
  ])("IDに正の整数以外（%j）を指定すると拒否すること", async (raw) => {
    await expect(
      runCli(["--user-id", "1", "--transaction-ids", raw, "--to-account-id", "1"])
    ).rejects.toThrow("--transaction-ids には正の整数を指定してください")
  })

  it("既定の dry-run では何も保存せず、--apply で保存すること", async () => {
    const { userId } = await setupJuniorNisa()
    vi.spyOn(console, "log").mockImplementation(() => {})
    const accountCount = async () =>
      (await owner.db.select().from(accounts).where(eq(accounts.user_id, userId))).length

    expect(await runCli(["--user-id", String(userId), "--create-account", "長男:minor"])).toBe(0)
    expect(await accountCount()).toBe(1)
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("DRY-RUN"))

    expect(await runCli(["--user-id", String(userId), "--create-account", "長男:minor", "--apply"])).toBe(0)
    expect(await accountCount()).toBe(2)
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("APPLY"))
  })

  it("数量不足の違反があれば --apply でもロールバックして1を返すこと", async () => {
    const { userId, accountId } = await setupJuniorNisa()
    vi.spyOn(console, "log").mockImplementation(() => {})
    await createTransaction(
      accountId,
      trade("7203", "sell", 30, 2600, "2023-04-01T00:00:00+09:00", "ジュニアNISA")
    )
    const [sell] = await owner.db.select().from(transactions).where(eq(transactions.transaction_type, "sell"))
    const [child] = await owner.db
      .insert(accounts)
      .values({ user_id: userId, name: "長男", nisa_type: "minor" })
      .returning()

    // 売却だけを別の口座へ移すと、その口座では売る株が無い
    const code = await runCli([
      "--user-id",
      String(userId),
      "--transaction-ids",
      String(sell.transaction_id),
      "--to-account-id",
      String(child.account_id),
      "--apply",
    ])

    expect(code).toBe(1)
    const [unchanged] = await owner.db
      .select()
      .from(transactions)
      .where(eq(transactions.transaction_id, sell.transaction_id))
    expect(unchanged.account_id).toBe(accountId)
  })
})
