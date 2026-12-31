/** ポートフォリオAPIの結合テスト（現行 test_portfolio.py・test_weekly_performance.py の移植） */
import { eq, sql } from "drizzle-orm"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { withUserTransaction } from "../../src/db/index.ts"
import { accounts, portfolioHistory, priceHistory, transactions } from "../../src/db/schema.ts"
import { createUser } from "../../src/services/user-service.ts"
import { calculateWeeklyPerformance, getTopBottomPerformers } from "../../src/services/weekly-performance.ts"
import type { StockWeeklyPerformance } from "../../src/types.ts"
import { addDays, todayJst } from "../../src/utils/datetime.ts"
import { ownerDatabase, resetDatabase } from "../helpers.ts"
import {
  authUser,
  body,
  call,
  createTransaction,
  external,
  setupJapaneseStock,
  setupUsStock,
  trade,
  useExternalApis,
} from "./fixtures.ts"

const owner = ownerDatabase()
useExternalApis()
beforeEach(() => resetDatabase(owner))
afterAll(() => owner.client.end())

/** 配当を登録する（数値は現行テストと同じく文字列で送る） */
async function createDividend(
  accountId: number,
  symbol: string,
  date: string,
  amount: number,
  tax: number,
  fee: number
) {
  const res = await call("POST", "/api/v1/dividends/", {
    account_id: accountId,
    symbol,
    payment_date: date,
    shares_owned: "100.0",
    total_amount: String(amount),
    tax: String(tax),
    fee: String(fee),
  })
  expect(res.status).toBe(200)
}

/** 日本株100株・米国株10株と、税・手数料控除後で 700円 + 1150円 の配当 */
async function setupPortfolio() {
  const { user, accountId } = await authUser()
  await setupJapaneseStock(accountId)
  await setupUsStock(accountId)
  await createDividend(accountId, "8058", "2023-04-01T00:00:00Z", 1000, 200, 100)
  await createDividend(accountId, "AAPL", "2023-03-15T00:00:00Z", 1500, 300, 50)
  return { user, accountId }
}

/** 日次バッチで株価が更新された状態（日本株3100円、米国株250ドル） */
async function updatePrices() {
  await owner.db
    .update(priceHistory)
    .set({ close: sql`CASE WHEN ${priceHistory.symbol} = '8058' THEN 3100 ELSE 250 END` })
  await call("POST", "/api/v1/holdings/8058/recalculate")
  await call("POST", "/api/v1/holdings/AAPL/recalculate")
}

/** 最新の終値を latest、それより前を old にして、5営業日前からの騰落を作る */
async function setWeeklyCloses(symbol: string, old: number, latest: number) {
  await owner.db.execute(sql`
    UPDATE ${priceHistory} SET close = CASE
      WHEN date = (SELECT max(date) FROM ${priceHistory} WHERE symbol = ${symbol}) THEN ${latest}::float8
      ELSE ${old}::float8 END
    WHERE symbol = ${symbol}`)
}

describe("GET /api/v1/portfolio/summary", () => {
  it("取得原価・配当（税引後）・市場別・通貨別の合計を返すこと", async () => {
    await setupPortfolio()

    const res = await call("GET", "/api/v1/portfolio/summary")

    expect(res.status).toBe(200)
    // 日本株 100株 × 3000円 + 米国株 10株 × 36054円
    expect(await body(res)).toEqual({
      total_cost: 660540,
      total_market_value: 300000 + 360000,
      total_unrealized_pl: -540,
      total_unrealized_pl_percentage: (-540 / 660540) * 100,
      total_realized_pl: 0,
      total_dividend: 1850,
      total_pl: -540 + 1850,
      total_pl_percentage: (1310 / 660540) * 100,
      holdings_by_market: { JPX: 300000, NASDAQ: 360000 },
      holdings_by_currency: { JPY: 300000, USD: 360000 },
    })
  })
})

describe("POST /api/v1/portfolio/summary", () => {
  it("更新後の株価で履歴を保存し、GETと同じサマリーを返すこと", async () => {
    await setupPortfolio()
    await updatePrices()

    const res = await call("POST", "/api/v1/portfolio/summary")

    expect(res.status).toBe(200)
    const created = await body(res)
    // 日本株 3100円 × 100株 + 米国株 250ドル × 150円 × 10株
    expect(created).toMatchObject({
      total_market_value: 685000,
      total_cost: 660540,
      total_unrealized_pl: 24460,
      total_dividend: 1850,
      total_pl: 26310,
      holdings_by_market: { JPX: 310000, NASDAQ: 375000 },
      holdings_by_currency: { JPY: 310000, USD: 375000 },
    })
    expect(await body(await call("GET", "/api/v1/portfolio/summary"))).toEqual(created)
  })
})

describe("GET /api/v1/portfolio/history", () => {
  it("保存した履歴を日付の古い順に返すこと", async () => {
    await setupPortfolio()
    await updatePrices()
    for (let i = 0; i < 3; i++) await call("POST", "/api/v1/portfolio/summary")

    const res = await call("GET", "/api/v1/portfolio/history")

    expect(res.status).toBe(200)
    const data = await body(res)
    expect(data).toHaveLength(3)
    const dates = data.map((h: { date: string }) => h.date)
    expect(dates).toEqual(dates.toSorted())
    expect(data[0].date).toMatch(/\+09:00$/)
    expect(Object.keys(data[0]).sort()).toEqual([
      "date",
      "total_cost",
      "total_dividend",
      "total_market_value",
      "total_pl",
      "total_pl_percentage",
      "total_realized_pl",
      "total_unrealized_pl",
      "total_unrealized_pl_percentage",
    ])
    expect(data[0]).toMatchObject({
      total_cost: 660540,
      total_market_value: 685000,
      total_unrealized_pl: 24460,
      total_dividend: 1850,
    })
  })
})

describe("getTopBottomPerformers", () => {
  const perf = (change_rate: number): StockWeeklyPerformance => ({
    symbol: `TEST${change_rate}`,
    name: `Test Stock ${change_rate}`,
    latest_price: 100,
    old_price: 100,
    change_rate,
  })

  it("10銘柄なら上位5件を高い順、下位5件を低い順に返すこと", () => {
    const { top, bottom } = getTopBottomPerformers([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((i) => perf(i - 5)))

    expect(top.map((p) => p.change_rate)).toEqual([5, 4, 3, 2, 1])
    expect(bottom.map((p) => p.change_rate)).toEqual([-4, -3, -2, -1, 0])
  })

  it("5銘柄未満なら、上位も下位も全銘柄を返すこと", () => {
    const { top, bottom } = getTopBottomPerformers([1, 2, 3].map(perf))

    expect(top.map((p) => p.change_rate)).toEqual([3, 2, 1])
    expect(bottom.map((p) => p.change_rate)).toEqual([1, 2, 3])
  })

  it("空なら空を返すこと", () => {
    expect(getTopBottomPerformers([])).toEqual({ top: [], bottom: [] })
  })
})

describe("週間騰落率", () => {
  it("最新と5営業日前の終値から騰落率を求め、米国株はドル建てで比べること", async () => {
    const { user, accountId } = await authUser()
    await setupJapaneseStock(accountId)
    await setupUsStock(accountId)
    await setWeeklyCloses("8058", 3000, 3300)
    await setWeeklyCloses("AAPL", 240.36, 216.324)

    const performances = await withUserTransaction(user.user_id, (tx) =>
      calculateWeeklyPerformance(tx, user.user_id)
    )

    expect(performances.toSorted((a, b) => a.symbol.localeCompare(b.symbol))).toEqual([
      { symbol: "8058", name: "三菱商事", latest_price: 3300, old_price: 3000, change_rate: 10 },
      { symbol: "AAPL", name: "Apple Inc", latest_price: 216.324, old_price: 240.36, change_rate: -10 },
    ])
  })

  it("画面用のAPIは上位・下位・全銘柄を返し、通知はしないこと", async () => {
    const { accountId } = await authUser()
    await setupJapaneseStock(accountId)
    await setupUsStock(accountId)
    await setWeeklyCloses("8058", 3000, 3300)
    await setWeeklyCloses("AAPL", 240.36, 216.324)

    const res = await call("GET", "/api/v1/portfolio/weekly-performance")

    expect(res.status).toBe(200)
    const data = await body(res)
    expect(Object.keys(data).sort()).toEqual([
      "all_performers",
      "bottom_performers",
      "timestamp",
      "top_performers",
    ])
    expect(data.top_performers.map((p: StockWeeklyPerformance) => p.symbol)).toEqual(["8058", "AAPL"])
    expect(data.bottom_performers.map((p: StockWeeklyPerformance) => p.symbol)).toEqual(["AAPL", "8058"])
    expect(data.timestamp).toMatch(/\+09:00$/)
    expect(external.calls.slack).toEqual([])
  })

  it("全部売った銘柄は除くこと", async () => {
    const { accountId } = await authUser()
    await setupJapaneseStock(accountId)
    await createTransaction(accountId, trade("8058", "sell", 100, 3100, "2024-02-01T00:00:00"))

    const data = await body(await call("GET", "/api/v1/portfolio/weekly-performance"))

    expect(data).toMatchObject({ top_performers: [], bottom_performers: [], all_performers: [] })
  })

  it("口座を指定すると、その口座で保有中の銘柄だけを返し、他人の口座は404にすること", async () => {
    const { user, accountId } = await authUser()
    const [child] = await owner.db
      .insert(accounts)
      .values({ user_id: user.user_id, name: "長男", nisa_type: "minor" })
      .returning()
    await setupJapaneseStock(accountId)
    await setupUsStock(child.account_id)
    await setWeeklyCloses("8058", 3000, 3300)
    await setWeeklyCloses("AAPL", 240.36, 216.324)

    const parentData = await body(
      await call("GET", `/api/v1/portfolio/weekly-performance?account_id=${accountId}`)
    )
    expect(parentData.all_performers.map((p: StockWeeklyPerformance) => p.symbol)).toEqual(["8058"])

    const childData = await body(
      await call("GET", `/api/v1/portfolio/weekly-performance?account_id=${child.account_id}`)
    )
    expect(childData.all_performers.map((p: StockWeeklyPerformance) => p.symbol)).toEqual(["AAPL"])

    const other = await createUser({ username: "other", email: "other@example.com" }, false, owner.db)
    const [otherAccount] = await owner.db.select().from(accounts).where(eq(accounts.user_id, other.user_id))
    expect(
      (await call("GET", `/api/v1/portfolio/weekly-performance?account_id=${otherAccount.account_id}`)).status
    ).toBe(404)
  })
})

describe("POST /api/v1/portfolio/update-and-notify", () => {
  it("複数口座があれば口座別内訳を載せ、合算と基準日時が異なる口座の前週比は伏せること", async () => {
    const { user, accountId } = await authUser()
    const [child] = await owner.db
      .insert(accounts)
      .values({ user_id: user.user_id, name: "長男", nisa_type: "minor" })
      .returning()
    await setupJapaneseStock(accountId)
    await setupUsStock(child.account_id)
    await call("PUT", "/api/v1/users/me/slack-user-id", { slack_user_id: "U123" })
    const sevenDaysAgo = `${addDays(todayJst(), -7)}T00:00:00+09:00`
    const twentyOneDaysAgo = `${addDays(todayJst(), -21)}T00:00:00+09:00`
    await owner.db.insert(portfolioHistory).values([
      {
        user_id: user.user_id,
        account_id: null,
        date: sevenDaysAgo,
        total_cost: 0,
        total_market_value: 0,
        total_unrealized_pl: 0,
        total_unrealized_pl_percentage: 0,
        total_realized_pl: 0,
        total_dividend: 0,
        total_pl: 1000,
        total_pl_percentage: 0,
      },
      {
        user_id: user.user_id,
        account_id: accountId,
        date: sevenDaysAgo,
        total_cost: 0,
        total_market_value: 0,
        total_unrealized_pl: 0,
        total_unrealized_pl_percentage: 0,
        total_realized_pl: 0,
        total_dividend: 0,
        total_pl: 500,
        total_pl_percentage: 0,
      },
      // 長男は合算の基準日時と異なるため前週比は "-" にする
      {
        user_id: user.user_id,
        account_id: child.account_id,
        date: twentyOneDaysAgo,
        total_cost: 0,
        total_market_value: 0,
        total_unrealized_pl: 0,
        total_unrealized_pl_percentage: 0,
        total_realized_pl: 0,
        total_dividend: 0,
        total_pl: 100,
        total_pl_percentage: 0,
      },
    ])
    await updatePrices()

    const res = await call("POST", "/api/v1/portfolio/update-and-notify")

    expect(res.status).toBe(200)
    const [, post] = external.calls.slack
    const blocks = JSON.stringify(post.body.blocks)
    expect(blocks).toContain("口座別内訳")
    expect(blocks).toContain("自分")
    expect(blocks).toContain("長男")
    expect(blocks).toContain("+9,500円")
    expect(blocks).not.toContain("+14,360円")
  })

  it("損益を作り直して履歴を保存し、前週比と変動理由を載せたレポートをSlackのDMへ送ること", async () => {
    const { user } = await setupPortfolio()
    await call("PUT", "/api/v1/users/me/slack-user-id", { slack_user_id: "U123" })
    // 6日以上前の全体の履歴が前週の基準になる
    await owner.db.insert(portfolioHistory).values({
      user_id: user.user_id,
      account_id: null,
      date: `${addDays(todayJst(), -7)}T00:00:00+09:00`,
      total_cost: 0,
      total_market_value: 0,
      total_unrealized_pl: 0,
      total_unrealized_pl_percentage: 0,
      total_realized_pl: 0,
      total_dividend: 0,
      total_pl: 1000,
      total_pl_percentage: 0,
    })
    await updatePrices()

    const res = await call("POST", "/api/v1/portfolio/update-and-notify")

    expect(res.status).toBe(200)
    const data = await body(res)
    expect(data).toMatchObject({ notification_sent: true, summary: { total_pl: 26310 } })
    expect(data.timestamp).toMatch(/\+09:00$/)
    // 全体と口座1つぶんのスナップショット
    expect(await owner.db.select().from(portfolioHistory)).toHaveLength(3)

    const [open, post] = external.calls.slack
    expect(open).toEqual({ method: "conversations.open", body: { users: "U123" } })
    expect(post.method).toBe("chat.postMessage")
    expect(post.body).toMatchObject({
      channel: "D_U123",
      text: expect.stringContaining("前週比 +25,310円"),
      unfurl_links: false,
      unfurl_media: false,
    })
    const blocks = JSON.stringify(post.body.blocks)
    expect(blocks).toContain("代替の市場概況")
    expect(blocks).toContain("example.com")
    expect(blocks).toContain("685,000円")
  })

  it("Slackの通知先が無ければAIもSlackも呼ばず notification_sent を false にすること", async () => {
    await setupPortfolio()

    const data = await body(await call("POST", "/api/v1/portfolio/update-and-notify"))

    expect(data.notification_sent).toBe(false)
    expect(external.calls.gemini).toBe(0)
    expect(external.calls.slack).toEqual([])
  })

  it("Geminiが失敗しても解説なしのサマリをSlackへ送ること", async () => {
    await setupPortfolio()
    await call("PUT", "/api/v1/users/me/slack-user-id", { slack_user_id: "U123" })
    await updatePrices()
    external.geminiErrorStatus = 400

    const res = await call("POST", "/api/v1/portfolio/update-and-notify")

    expect(res.status).toBe(200)
    expect(await body(res)).toMatchObject({ notification_sent: true })
    const [, post] = external.calls.slack
    expect(JSON.stringify(post.body.blocks)).toContain("AI解説を取得できませんでした")
  })

  it("数量不整合の銘柄があっても履歴保存と通知全体は止めないこと", async () => {
    const { user, accountId } = await setupPortfolio()
    // 直接DBへ不正な売却を混入させ、updateAllHoldingsPl のスキップ後の createPortfolioHistory を検証する
    await owner.db.insert(transactions).values({
      user_id: user.user_id,
      account_id: accountId,
      symbol: "8058",
      transaction_type: "sell",
      quantity: 999,
      price: 3000,
      account_type: "特定",
      fee: 0,
      tax: 0,
      transaction_date: "2024-06-01T00:00:00+09:00",
    })

    const res = await call("POST", "/api/v1/portfolio/update-and-notify")

    expect(res.status).toBe(200)
    expect((await body(res)).failed_symbols).toContain("8058")
  })
})
