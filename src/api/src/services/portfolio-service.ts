/** ポートフォリオ全体の集計・履歴の保存と、週次レポートの通知 */
import { and, asc, desc, eq, isNull, lte, sql } from "drizzle-orm"
import { type Executor, type Tx, withUserTransaction } from "../db/index.ts"
import { dividends, portfolioHistory, users } from "../db/schema.ts"
import { logger } from "../logger.ts"
import { nowJst } from "../utils/datetime.ts"
import { listAccounts } from "./account-service.ts"
import { generateChangeReasons } from "./change-reason.ts"
import { dividendAfterTax, listHoldings, prefetchQuotes, updateAllHoldingsPl } from "./holding-service.ts"
import { canSendSlackNotification, sendWeeklySummaryNotification } from "./notification.ts"
import { calculateWeeklyPerformance, getTopBottomPerformers } from "./weekly-performance.ts"

type HistoryValues = Omit<
  typeof portfolioHistory.$inferInsert,
  "history_id" | "user_id" | "account_id" | "date"
>

/** 評価額・取得原価・損益・配当の合計と、市場別・通貨別の評価額。accountId を省くと全口座合算 */
export async function getPortfolioSummary(tx: Executor, userId: number, accountId?: number) {
  const holdingList = await listHoldings(tx, userId, { accountId })
  const holdings_by_market: Record<string, number> = {}
  const holdings_by_currency: Record<string, number> = {}
  let total_market_value = 0
  let total_cost = 0
  let total_realized_pl = 0
  for (const h of holdingList) {
    const marketValue = h.market_value ?? 0
    holdings_by_market[h.market] = (holdings_by_market[h.market] ?? 0) + marketValue
    holdings_by_currency[h.currency] = (holdings_by_currency[h.currency] ?? 0) + marketValue
    total_market_value += marketValue
    total_cost += h.total_cost
    total_realized_pl += h.realized_pl ?? 0
  }

  const [dividend] = await tx
    .select({ total: dividendAfterTax })
    .from(dividends)
    .where(
      and(
        eq(dividends.user_id, userId),
        accountId === undefined ? undefined : eq(dividends.account_id, accountId)
      )
    )
  const total_dividend = dividend?.total ?? 0
  const total_unrealized_pl = total_market_value - total_cost
  const total_pl = total_unrealized_pl + total_realized_pl + total_dividend
  const percentOfCost = (value: number) => (total_cost > 0 ? (value / total_cost) * 100 : 0)

  logger.info("PortfolioSummaryを集計しました", {
    action: "aggregate",
    user_id: userId,
    account_id: accountId ?? null,
    holdings_count: holdingList.length,
  })
  return {
    total_cost,
    total_market_value,
    total_unrealized_pl,
    total_unrealized_pl_percentage: percentOfCost(total_unrealized_pl),
    total_realized_pl,
    total_dividend,
    total_pl,
    total_pl_percentage: percentOfCost(total_pl),
    holdings_by_market,
    holdings_by_currency,
  }
}

/** サマリーから履歴に保存する値（市場別・通貨別の内訳を除く） */
function historyValues({
  holdings_by_market: _,
  holdings_by_currency: __,
  ...values
}: Awaited<ReturnType<typeof getPortfolioSummary>>): HistoryValues {
  return values
}

/**
 * 現在の状態を、全口座合算と口座ごとのスナップショットとして同じ日時で保存する
 * 保存した行と全体のサマリーを返す（呼び出し元で集計し直さない）
 */
export async function createPortfolioHistory(tx: Tx, userId: number) {
  const date = nowJst()
  const summary = await getPortfolioSummary(tx, userId)
  const accountList = await listAccounts(tx, userId)
  const rows: (HistoryValues & { account_id: number | null })[] = [
    { account_id: null, ...historyValues(summary) },
  ]
  for (const { account_id } of accountList) {
    rows.push({ account_id, ...historyValues(await getPortfolioSummary(tx, userId, account_id)) })
  }
  const [history] = await tx
    .insert(portfolioHistory)
    .values(rows.map((row) => ({ ...row, user_id: userId, date })))
    .returning()
  logger.info("PortfolioHistoryを登録しました", {
    action: "create",
    user_id: userId,
    history_id: history.history_id,
    account_snapshots: accountList.length,
  })
  return { history, summary }
}

/** 全口座合算の履歴（日付の古い順） */
export async function getPortfolioHistory(tx: Executor, userId: number) {
  const rows = await tx
    .select()
    .from(portfolioHistory)
    .where(and(eq(portfolioHistory.user_id, userId), isNull(portfolioHistory.account_id)))
    .orderBy(asc(portfolioHistory.date))
  return rows.map(({ history_id: _, user_id: __, account_id: ___, ...history }) => history)
}

/** 6日以上前で最も新しい、全口座合算の履歴（前週の基準） */
async function previousWeekHistory(tx: Executor, userId: number) {
  const [previous] = await tx
    .select()
    .from(portfolioHistory)
    .where(
      and(
        eq(portfolioHistory.user_id, userId),
        isNull(portfolioHistory.account_id),
        lte(portfolioHistory.date, sql`now() - interval '6 days'`)
      )
    )
    .orderBy(desc(portfolioHistory.date))
    .limit(1)
  return previous
}

/**
 * 全銘柄の損益を作り直して履歴を保存し、資産サマリ・週間騰落ランキング・AI解説をSlackへ1通で送る
 * - 為替・基準価額の取得、変動理由の生成（数分かかる）、Slackへの送信は外部の待ちなので、トランザクションの外で行う
 * - 現在値が取れなかった銘柄は failed_symbols で返す（週次ジョブはこれを失敗として数える）
 */
export async function updateAndNotify(userId: number) {
  const quotes = await prefetchQuotes(userId)
  const prepared = await withUserTransaction(userId, async (tx) => {
    const { failedSymbols } = await updateAllHoldingsPl(tx, userId, quotes)
    const { history: current, summary } = await createPortfolioHistory(tx, userId)
    const previous = await previousWeekHistory(tx, userId)
    const [user] = await tx
      .select({ slack_user_id: users.slack_user_id })
      .from(users)
      .where(eq(users.user_id, userId))
    return {
      failedSymbols,
      summary,
      slackUserId: user?.slack_user_id ?? null,
      performers: getTopBottomPerformers(await calculateWeeklyPerformance(tx, userId)),
      portfolio: {
        total_cost: current.total_cost,
        total_market_value: current.total_market_value,
        total_pl: current.total_pl,
        total_pl_percentage: current.total_pl_percentage,
        total_realized_pl: current.total_realized_pl,
        total_dividend: current.total_dividend,
        weekly_change: previous ? current.total_pl - previous.total_pl : null,
        // レポートの対象期間を「前週の基準日 → 当日」で表示する
        previous_date: previous?.date ?? null,
      },
    }
  })

  const { top, bottom } = prepared.performers
  const sections = canSendSlackNotification(prepared.slackUserId)
    ? await generateChangeReasons(top, bottom)
    : null
  const notificationSent = await sendWeeklySummaryNotification(
    prepared.slackUserId,
    userId,
    prepared.portfolio,
    top,
    bottom,
    sections
  )

  logger.info("Portfolioを更新しました", {
    action: "bulk_update",
    user_id: userId,
    notification_sent: notificationSent,
    failed_symbol_count: prepared.failedSymbols.length,
  })
  return {
    summary: prepared.summary,
    notification_sent: notificationSent,
    failed_symbols: prepared.failedSymbols,
    timestamp: nowJst(),
  }
}
