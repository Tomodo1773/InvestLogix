/**
 * 複数口座・口座別NISA枠・CSV取込の結合テスト（現行 test_accounts.py の移植）
 */
import { and, eq } from "drizzle-orm"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { accounts, portfolioHistory, transactions } from "../../src/db/schema.ts"
import { createUser } from "../../src/services/user-service.ts"
import { ownerDatabase, resetDatabase } from "../helpers.ts"
import { authUser, body, call, createTransaction, trade, uploadCsv, useExternalApis } from "./fixtures.ts"

const owner = ownerDatabase()
useExternalApis()
beforeEach(() => resetDatabase(owner))
afterAll(() => owner.client.end())

/** ログイン中の利用者に長男・次男の口座を足し、[自分, 長男, 次男] の口座IDを返す */
async function setupFamily() {
  const { user, accountId } = await authUser()
  const children = await owner.db
    .insert(accounts)
    .values([
      { user_id: user.user_id, name: "長男", nisa_type: "minor" },
      { user_id: user.user_id, name: "次男", nisa_type: "minor" },
    ])
    .returning()
  return { user, ids: [accountId, ...children.map((a) => a.account_id)] as [number, number, number] }
}

const dividend = (accountId: number, shares: number, amount: number) => ({
  account_id: accountId,
  symbol: "8058",
  payment_date: "2024-03-01T00:00:00+09:00",
  shares_owned: shares,
  total_amount: amount,
  tax: 0,
  fee: 0,
})

const preview = (accountId: number, csv: string) =>
  uploadCsv("/api/v1/transactions/import/preview", accountId, csv)
const confirm = (accountId: number, items: unknown[]) =>
  call("POST", "/api/v1/transactions/import/confirm", { account_id: accountId, transactions: items })

describe("GET /api/v1/accounts", () => {
  it("口座を作成順に返し、他の利用者の口座IDは404で拒否すること", async () => {
    const { ids } = await setupFamily()

    const res = await call("GET", "/api/v1/accounts/")

    expect(res.status).toBe(200)
    expect(
      (await body(res)).map((a: { account_id: number; name: string; nisa_type: string }) => [
        a.account_id,
        a.name,
        a.nisa_type,
      ])
    ).toEqual([
      [ids[0], "自分", "adult"],
      [ids[1], "長男", "minor"],
      [ids[2], "次男", "minor"],
    ])

    const other = await createUser({ username: "other", email: "other@example.com" }, false, owner.db)
    const [otherAccount] = await owner.db.select().from(accounts).where(eq(accounts.user_id, other.user_id))
    expect((await call("GET", `/api/v1/holdings/?account_id=${otherAccount.account_id}`)).status).toBe(404)
    expect(
      (await call("GET", `/api/v1/portfolio/summary?account_id=${otherAccount.account_id}`)).status
    ).toBe(404)
  })
})

describe("複数口座", () => {
  it("親子で同じ銘柄を持つと、口座別ビュー・家族合算・売却がそれぞれ独立すること", async () => {
    const { ids } = await setupFamily()
    const [parentId, child1Id] = ids
    await createTransaction(parentId, trade("8058", "buy", 100, 2000, "2024-01-10T00:00:00+09:00", "特定"))
    await createTransaction(
      child1Id,
      trade("8058", "buy", 50, 3000, "2024-01-15T00:00:00+09:00", "ジュニアNISA")
    )

    // 長男口座から60株は売れない（親の100株は使えない）
    const badSell = await call("POST", "/api/v1/transactions/", {
      account_id: child1Id,
      ...trade("8058", "sell", 60, 3200, "2024-02-01T00:00:00+09:00", "ジュニアNISA"),
    })
    expect(badSell.status).toBe(400)

    for (const item of [dividend(parentId, 100, 1000), dividend(child1Id, 50, 500)]) {
      expect((await call("POST", "/api/v1/dividends/", item)).status).toBe(200)
    }

    const all = await body(await call("GET", "/api/v1/holdings/"))
    expect(all).toHaveLength(1)
    expect(all[0]).toMatchObject({ quantity: 150, total_cost: 350000, total_dividend: 1500 })
    expect(all[0].account_holdings).toEqual([
      { account_id: parentId, account_name: "自分", account_type: "特定", quantity: 100 },
      { account_id: child1Id, account_name: "長男", account_type: "ジュニアNISA", quantity: 50 },
    ])

    const child = await body(await call("GET", `/api/v1/holdings/?account_id=${child1Id}`))
    expect(child).toHaveLength(1)
    expect(child[0]).toMatchObject({ quantity: 50, average_cost: 3000, total_dividend: 500 })

    const summary = await body(await call("GET", `/api/v1/portfolio/summary?account_id=${child1Id}`))
    expect(summary).toMatchObject({ total_cost: 150000, total_dividend: 500 })
    expect(summary.holdings_by_market).toHaveProperty("JPX")

    const withPl = await body(
      await call("GET", `/api/v1/transactions/?symbol=8058&account_id=${child1Id}&include_unrealized_pl=true`)
    )
    expect(withPl).toHaveLength(1)
    expect(withPl[0]).toMatchObject({ account_id: child1Id, account_name: "長男" })
    expect(withPl[0]).toHaveProperty("settlement_date")
  })

  it("兄弟の同日同額の積立CSVを重複扱いせず、NISA枠は受渡日の年で集計し、不正な売却行だけを取り消すこと", async () => {
    const { ids } = await setupFamily()
    const [parentId, child1Id, child2Id] = ids
    // 2026年12月末の約定・2027年1月の受渡
    const csv =
      "約定日,銘柄,銘柄コード,市場,取引,預り,課税,約定数量,約定単価,手数料/諸経費等,税額,受渡日,受渡金額/決済損益\n" +
      "2026/12/29,三菱商事,8058,東証,株式現物買,NISA(つ),--,10,3000,0,0,2027/01/05,30000\n"
    const toItem = ({ name: _, ...item }: Record<string, unknown>) => item

    const preview1 = await preview(child1Id, csv)
    expect(preview1.status).toBe(200)
    const items1 = (await body(preview1)).new_transactions
    expect(items1).toHaveLength(1)
    expect(items1[0].settlement_date).toBe("2027-01-05")
    const confirm1 = await confirm(child1Id, items1.map(toItem))
    expect(confirm1.status).toBe(200)
    expect((await body(confirm1)).created_count).toBe(1)

    // 次男口座で同じCSVを読んでも、長男の取引と重複扱いしない
    const preview2 = await preview(child2Id, csv)
    expect(preview2.status).toBe(200)
    const items2 = (await body(preview2)).new_transactions
    expect(items2).toHaveLength(1)

    const confirm2 = await confirm(child2Id, [
      {
        ...trade("8058", "sell", 999, 3000, "2027-01-04T00:00:00+09:00", "NISA(つみたて投資枠)"),
        usd_price: null,
        settlement_date: "2027-01-06",
      },
      toItem(items2[0]),
    ])
    expect(confirm2.status).toBe(200)
    expect(await body(confirm2)).toMatchObject({ created_count: 1, failed_count: 1 })
    const sells = await owner.db
      .select()
      .from(transactions)
      .where(and(eq(transactions.account_id, child2Id), eq(transactions.transaction_type, "sell")))
    expect(sells).toHaveLength(0)

    const byId = (rows: { account_id: number }[]) => Object.fromEntries(rows.map((r) => [r.account_id, r]))
    const nisa2027 = byId(await body(await call("GET", "/api/v1/accounts/nisa-summary?year=2027")))
    expect(nisa2027[parentId]).toMatchObject({ growth_limit: 2_400_000, accumulation_limit: 1_200_000 })
    expect(nisa2027[child1Id]).toMatchObject({
      growth_limit: 0,
      accumulation_limit: 600_000,
      accumulation_used: 30000,
    })
    expect(nisa2027[child2Id]).toMatchObject({ accumulation_used: 30000 })

    // 約定日は2026年だが受渡日が2027年なので、2026年には入らない
    const nisa2026 = await body(await call("GET", "/api/v1/accounts/nisa-summary?year=2026"))
    for (const item of nisa2026) expect(item.accumulation_used).toBe(0)
  })

  it("生涯非課税保有限度額を移動平均簿価で計算し、前年以前の売却だけ枠復活させ、当年売却は翌年復活予定に分けること", async () => {
    const { ids } = await setupFamily()
    const [parentId, child1Id] = ids

    // 旧NISA・ジュニアNISAは生涯枠の対象外
    await createTransaction(parentId, trade("8058", "buy", 100, 1000, "2023-06-01T00:00:00+09:00", "旧NISA"))
    await createTransaction(
      child1Id,
      trade("8058", "buy", 100, 1000, "2023-06-01T00:00:00+09:00", "ジュニアNISA")
    )

    // 成人成長投資枠:
    // 2024: 100株 @ 1000 (=100,000), 2025: 100株 @ 2000 (=200,000) → 200株・平均1500・簿価300,000
    await createTransaction(
      parentId,
      trade("8058", "buy", 100, 1000, "2024-02-01T00:00:00+09:00", "NISA(成長投資枠)")
    )
    await createTransaction(
      parentId,
      trade("8058", "buy", 100, 2000, "2025-02-01T00:00:00+09:00", "NISA(成長投資枠)")
    )
    // 2025: 100株売却 → 簿価150,000解放（2026年には復活済み）。残100株・簿価150,000
    await createTransaction(
      parentId,
      trade("8058", "sell", 100, 2500, "2025-06-01T00:00:00+09:00", "NISA(成長投資枠)")
    )
    // 2026: 100株 @ 3000 追加買付 (=300,000) → 200株・平均2250・簿価450,000
    // 2026: 50株売却 → 簿価112,500解放予定（2026年中はお預け、2027年に復活）
    await createTransaction(
      parentId,
      trade("8058", "buy", 100, 3000, "2026-01-10T00:00:00+09:00", "NISA(成長投資枠)")
    )
    await createTransaction(
      parentId,
      trade("8058", "sell", 50, 4000, "2026-05-01T00:00:00+09:00", "NISA(成長投資枠)")
    )
    // 2026: 成人つみたて投資枠で 100株 @ 500 (=50,000)
    await createTransaction(
      parentId,
      trade("7203", "buy", 100, 500, "2026-03-01T00:00:00+09:00", "NISA(つみたて投資枠)")
    )
    // 2027: 未来年の買付は year=2026 に含めない
    await createTransaction(
      child1Id,
      trade("7203", "buy", 100, 600, "2027-01-10T00:00:00+09:00", "NISA(つみたて投資枠)")
    )

    const byId = (rows: { account_id: number }[]) => Object.fromEntries(rows.map((r) => [r.account_id, r]))

    const y2026 = byId(await body(await call("GET", "/api/v1/accounts/nisa-summary?year=2026")))
    expect(y2026[parentId]).toMatchObject({
      growth_used: 300_000,
      accumulation_used: 50_000,
      lifetime_used: 500_000,
      lifetime_limit: 18_000_000,
      lifetime_growth_used: 450_000,
      lifetime_growth_limit: 12_000_000,
      lifetime_pending_release: 112_500,
      lifetime_growth_pending_release: 112_500,
    })
    expect(y2026[child1Id]).toMatchObject({
      lifetime_used: 0,
      lifetime_limit: 0,
      lifetime_growth_used: 0,
      lifetime_growth_limit: 0,
      lifetime_pending_release: 0,
      lifetime_growth_pending_release: 0,
      warnings: [],
    })

    // 2027年になると、2026年の売却簿価 112,500 が復活する
    const y2027 = byId(await body(await call("GET", "/api/v1/accounts/nisa-summary?year=2027")))
    expect(y2027[parentId]).toMatchObject({
      lifetime_used: 387_500,
      lifetime_growth_used: 337_500,
      lifetime_pending_release: 0,
      lifetime_growth_pending_release: 0,
    })
    expect(y2027[child1Id]).toMatchObject({
      accumulation_used: 60_000,
      lifetime_used: 60_000,
      lifetime_limit: 6_000_000,
    })
  })

  it("登録済みの分割より前の買付を後から足しても、分割を調整して作り直すこと", async () => {
    const { accountId } = await authUser()
    await createTransaction(accountId, trade("8058", "buy", 100, 2500, "2024-07-01T00:00:00+09:00", "特定"))
    const split = await call("POST", "/api/v1/stock-splits/", {
      symbol: "8058",
      split_date: "2024-06-01T00:00:00+09:00",
      split_ratio: 2.0,
    })
    expect(split.status).toBe(201)

    // 分割前の100株 @ 5000円は、200株 @ 2500円として反映される
    await createTransaction(accountId, trade("8058", "buy", 100, 5000, "2024-01-01T00:00:00+09:00", "特定"))

    const [holding] = await body(await call("GET", "/api/v1/holdings/?symbol=8058"))
    expect(holding).toMatchObject({ quantity: 300, average_cost: 2500 })
  })

  it("CSV確定で同日の売却が買付より先に並んでいても、買付から登録すること", async () => {
    const { accountId } = await authUser()

    const res = await confirm(accountId, [
      trade("8058", "sell", 100, 3200, "2025-05-01T00:00:00+09:00", "特定"),
      trade("8058", "buy", 100, 3000, "2025-05-01T00:00:00+09:00", "特定"),
    ])

    expect(res.status).toBe(200)
    expect(await body(res)).toMatchObject({ created_count: 2, failed_count: 0 })
    const [holding] = await body(await call("GET", "/api/v1/holdings/?symbol=8058"))
    expect(holding).toMatchObject({ quantity: 0, realized_pl: 20000 })
  })

  it("旧NISAで買い特定で売っても、口座別の内訳の合計が保有数と一致し、全部売ると内訳が消えること", async () => {
    const { accountId } = await authUser()
    await createTransaction(accountId, trade("8058", "buy", 100, 1000, "2020-01-10T00:00:00+09:00", "旧NISA"))
    await createTransaction(accountId, trade("8058", "sell", 60, 1500, "2025-01-10T00:00:00+09:00", "特定"))
    const sum = (items: { quantity: number }[]) => items.reduce((total, item) => total + item.quantity, 0)

    const [all] = await body(await call("GET", "/api/v1/holdings/?symbol=8058"))
    expect(all.quantity).toBe(40)
    expect(sum(all.account_holdings)).toBe(40)
    const [byAccount] = await body(await call("GET", `/api/v1/holdings/?symbol=8058&account_id=${accountId}`))
    expect(sum(byAccount.account_holdings)).toBe(40)

    await createTransaction(accountId, trade("8058", "sell", 40, 1600, "2025-02-10T00:00:00+09:00", "特定"))

    const [afterSell] = await body(await call("GET", "/api/v1/holdings/?symbol=8058"))
    expect(afterSell.quantity).toBe(0)
    expect(afterSell.account_holdings).toEqual([])
  })
})

describe("ポートフォリオ履歴", () => {
  it("全体と口座ごとのスナップショットを保存し、履歴の取得は全体の行だけを返すこと", async () => {
    const { ids } = await setupFamily()
    const [parentId, child1Id, child2Id] = ids
    await createTransaction(parentId, trade("8058", "buy", 100, 3000, "2024-01-01T00:00:00+09:00", "特定"))
    await createTransaction(
      child1Id,
      trade("8058", "buy", 50, 3000, "2024-01-01T00:00:00+09:00", "ジュニアNISA")
    )

    expect((await call("POST", "/api/v1/portfolio/summary")).status).toBe(200)

    const rows = await owner.db.select().from(portfolioHistory)
    expect(rows).toHaveLength(4)
    const costByAccount = new Map(rows.map((row) => [row.account_id, row.total_cost]))
    expect(costByAccount).toEqual(
      new Map([
        [null, 450000],
        [parentId, 300000],
        [child1Id, 150000],
        [child2Id, 0],
      ])
    )
    expect(new Set(rows.map((row) => row.date)).size).toBe(1)

    const history = await body(await call("GET", "/api/v1/portfolio/history"))
    expect(history).toHaveLength(1)
    expect(history[0].total_cost).toBe(450000)

    const parentHistory = await body(await call("GET", `/api/v1/portfolio/history?account_id=${parentId}`))
    expect(parentHistory).toHaveLength(1)
    expect(parentHistory[0].total_cost).toBe(300000)

    const child1History = await body(await call("GET", `/api/v1/portfolio/history?account_id=${child1Id}`))
    expect(child1History).toHaveLength(1)
    expect(child1History[0].total_cost).toBe(150000)

    const other = await createUser({ username: "other2", email: "other2@example.com" }, false, owner.db)
    const [otherAccount] = await owner.db.select().from(accounts).where(eq(accounts.user_id, other.user_id))
    expect(
      (await call("GET", `/api/v1/portfolio/history?account_id=${otherAccount.account_id}`)).status
    ).toBe(404)
  })
})
