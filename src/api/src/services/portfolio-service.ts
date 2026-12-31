/** ポートフォリオ全体の集計・履歴の保存と、週次レポートの通知 */
import { and, asc, desc, eq, isNull, lte, sql } from "drizzle-orm"
import { type Executor, type Tx, withUserTransaction } from "../db/index.ts"
import { dividends, portfolioHistory, transactions, users } from "../db/schema.ts"
import { logger } from "../logger.ts"
import { nowJst } from "../utils/datetime.ts"
import { ensureAccountExists, listAccounts } from "./account-service.ts"
import { generateChangeReasons } from "./change-reason.ts"
import { InsufficientHoldingQuantityError } from "./errors.ts"
import { dividendAfterTax, listHoldings, prefetchQuotes, updateAllHoldingsPl } from "./holding-service.ts"
import {
  type AccountWeeklySummary,
  canSendSlackNotification,
  sendWeeklySummaryNotification,
} from "./notification.ts"
import { replaySymbolTransactions } from "./position-calculator.ts"
import { calculateWeeklyPerformance, getTopBottomPerformers } from "./weekly-performance.ts"

type HistoryValues = {
  total_cost: number
  total_market_value: number
  total_unrealized_pl: number
  total_unrealized_pl_percentage: number
  total_realized_pl: number
  total_dividend: number
  total_pl: number
  total_pl_percentage: number
}

function computeHistoryValues(
  total_cost: number,
  total_market_value: number,
  total_realized_pl: number,
  total_dividend: number
): HistoryValues {
  const total_unrealized_pl = total_market_value - total_cost
  const total_pl = total_unrealized_pl + total_realized_pl + total_dividend
  const percentOfCost = (value: number) => (total_cost > 0 ? (value / total_cost) * 100 : 0)
  return {
    total_cost,
    total_market_value,
    total_unrealized_pl,
    total_unrealized_pl_percentage: percentOfCost(total_unrealized_pl),
    total_realized_pl,
    total_dividend,
    total_pl,
    total_pl_percentage: percentOfCost(total_pl),
  }
}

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
  const metrics = computeHistoryValues(
    total_cost,
    total_market_value,
    total_realized_pl,
    dividend?.total ?? 0
  )

  logger.info("PortfolioSummaryを集計しました", {
    action: "aggregate",
    user_id: userId,
    account_id: accountId ?? null,
    holdings_count: holdingList.length,
  })
  return { ...metrics, holdings_by_market, holdings_by_currency }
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
 * - 口座数が増えてもクエリ数が定数になるよう、保有・取引・配当をまとめて読んでメモリ上で集計する
 */
export async function createPortfolioHistory(tx: Tx, userId: number) {
  const date = nowJst()
  const accountList = await listAccounts(tx, userId)
  const allHoldings = await listHoldings(tx, userId)
  const priceBySymbol = new Map(allHoldings.map((h) => [h.symbol, h.current_price ?? 0]))

  const allTxs = await tx
    .select({
      transaction_id: transactions.transaction_id,
      account_id: transactions.account_id,
      symbol: transactions.symbol,
      transaction_type: transactions.transaction_type,
      quantity: transactions.quantity,
      price: transactions.price,
      adjusted_quantity: transactions.adjusted_quantity,
      adjusted_price: transactions.adjusted_price,
      transaction_date: transactions.transaction_date,
    })
    .from(transactions)
    .where(eq(transactions.user_id, userId))

  const dividendRows = await tx
    .select({ account_id: dividends.account_id, total: dividendAfterTax })
    .from(dividends)
    .where(eq(dividends.user_id, userId))
    .groupBy(dividends.account_id)
  const dividendByAccount = new Map(dividendRows.map((r) => [r.account_id, r.total]))

  const txsBySymbol = new Map<string, typeof allTxs>()
  for (const row of allTxs) {
    const list = txsBySymbol.get(row.symbol)
    if (list) list.push(row)
    else txsBySymbol.set(row.symbol, [row])
  }

  const holdings_by_market: Record<string, number> = {}
  const holdings_by_currency: Record<string, number> = {}
  let totalCost = 0
  let totalMarketValue = 0
  let totalRealizedPl = 0
  for (const h of allHoldings) {
    const marketValue = h.market_value ?? 0
    holdings_by_market[h.market] = (holdings_by_market[h.market] ?? 0) + marketValue
    holdings_by_currency[h.currency] = (holdings_by_currency[h.currency] ?? 0) + marketValue
    totalCost += h.total_cost
    totalMarketValue += marketValue
    totalRealizedPl += h.realized_pl ?? 0
  }
  const totalDividend = [...dividendByAccount.values()].reduce((sum, v) => sum + v, 0)
  const summary = {
    ...computeHistoryValues(totalCost, totalMarketValue, totalRealizedPl, totalDividend),
    holdings_by_market,
    holdings_by_currency,
  }

  const totalsByAccount = new Map(
    accountList.map((a) => [a.account_id, { cost: 0, marketValue: 0, realizedPl: 0 }])
  )
  for (const [symbol, symbolTxs] of txsBySymbol) {
    let replay: ReturnType<typeof replaySymbolTransactions>
    try {
      replay = replaySymbolTransactions(symbolTxs, symbol)
    } catch (error) {
      if (!(error instanceof InsufficientHoldingQuantityError)) throw error
      logger.error("保有数量不整合のため口座別履歴集計から除外します", {
        action: "create",
        user_id: userId,
        symbol,
        error: error.message,
      })
      continue
    }
    const currentPrice = priceBySymbol.get(symbol) ?? 0
    for (const [accountId, pos] of replay.by_account) {
      const acc = totalsByAccount.get(accountId)
      if (!acc) continue
      acc.cost += pos.total_cost
      acc.marketValue += pos.quantity * currentPrice
      acc.realizedPl += pos.realized_pl
    }
  }

  const accountSnapshots = accountList.map((account) => {
    const acc = totalsByAccount.get(account.account_id)!
    const values = computeHistoryValues(
      acc.cost,
      acc.marketValue,
      acc.realizedPl,
      dividendByAccount.get(account.account_id) ?? 0
    )
    return { account_id: account.account_id, account_name: account.name, ...values }
  })

  const rows: (HistoryValues & { account_id: number | null })[] = [
    { account_id: null, ...historyValues(summary) },
    ...accountSnapshots.map(({ account_name: _, ...rest }) => rest),
  ]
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
  return { history, summary, accountSnapshots }
}

/** 資産推移の履歴（日付の古い順）。accountId を省くと全口座合算 */
export async function getPortfolioHistory(tx: Executor, userId: number, accountId?: number) {
  if (accountId !== undefined) await ensureAccountExists(tx, userId, accountId)
  const rows = await tx
    .select()
    .from(portfolioHistory)
    .where(
      and(
        eq(portfolioHistory.user_id, userId),
        accountId === undefined
          ? isNull(portfolioHistory.account_id)
          : eq(portfolioHistory.account_id, accountId)
      )
    )
    .orderBy(asc(portfolioHistory.date))
  return rows.map(({ history_id: _, user_id: __, account_id: ___, ...history }) => history)
}

/** 6日以上前で最も新しい、全口座合算と口座ごとの履歴（前週の基準）。1クエリでまとめて読む */
async function previousWeekHistories(tx: Executor, userId: number) {
  const rows = await tx
    .selectDistinctOn([portfolioHistory.account_id])
    .from(portfolioHistory)
    .where(
      and(eq(portfolioHistory.user_id, userId), lte(portfolioHistory.date, sql`now() - interval '6 days'`))
    )
    .orderBy(asc(portfolioHistory.account_id), desc(portfolioHistory.date))
  return new Map(rows.map((row) => [row.account_id, row]))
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
    const { history: current, summary, accountSnapshots } = await createPortfolioHistory(tx, userId)
    const previousByAccount = await previousWeekHistories(tx, userId)
    const previous = previousByAccount.get(null)
    // 口座ごとの比較期間が全体とズレないよう、合算の基準日時に一致する履歴だけを採用する
    const account_summaries: AccountWeeklySummary[] | undefined =
      accountSnapshots.length > 1
        ? accountSnapshots.map((snapshot) => {
            const candidate = previousByAccount.get(snapshot.account_id)
            const prev = previous && candidate?.date === previous.date ? candidate : undefined
            return {
              account_name: snapshot.account_name,
              total_market_value: snapshot.total_market_value,
              total_pl: snapshot.total_pl,
              weekly_change: prev ? snapshot.total_pl - prev.total_pl : null,
            }
          })
        : undefined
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
        account_summaries,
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
