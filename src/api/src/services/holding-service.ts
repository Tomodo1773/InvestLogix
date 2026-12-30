/**
 * 保有銘柄（holdings）の再構築・損益計算・一覧
 *
 * holdings は (user_id, symbol) の全口座合算を保持する。数量・取得原価・実現損益は取引の時系列リプレイ
 * （position-calculator.ts）から求め、株式分割の調整値・各取引の実現損益と同じトランザクションで書き戻す。
 * 口座別の一覧は保存せず、その口座の取引リプレイと holdings の現在値から都度組み立てる。
 */
import { and, asc, eq, gt, inArray, type SQL, sql } from "drizzle-orm"
import { type Executor, type Tx, withUserTransaction } from "../db/index.ts"
import {
  accounts,
  dividends,
  holdings,
  stockJpxDetails,
  stockSplits,
  stocks,
  stockUsDetails,
  transactions,
} from "../db/schema.ts"
import { errorMessage, logger } from "../logger.ts"
import { epochMicros, nowJst } from "../utils/datetime.ts"
import { compareText } from "../utils/text.ts"
import { ensureAccountExists } from "./account-service.ts"
import { fetchUsdjpyRate } from "./alphavantage.ts"
import { InsufficientHoldingQuantityError } from "./errors.ts"
import { getFundPrice } from "./investment-trust.ts"
import {
  type PositionReplayResult,
  QUANTITY_EPSILON,
  replaySymbolTransactions,
} from "./position-calculator.ts"
import { fetchStockPrices, latestClose } from "./stock-price-fetcher.ts"

type Transaction = typeof transactions.$inferSelect
type Stock = typeof stocks.$inferSelect
type AccountType = Transaction["account_type"]
type PriceState = { current_price: number | null; current_price_usd: number | null }

/** 口座・預り区分ごとの保有数量の内訳 */
type AccountHolding = {
  account_id: number
  account_name: string
  account_type: AccountType
  quantity: number
}

export type HoldingView = typeof holdings.$inferSelect & {
  stock_name: string
  market: string
  security_type: Stock["security_type"]
  currency: string
  country: "JP" | "US" | "OTHER"
  sector_name: string | null
  account_holdings: AccountHolding[]
}

// 区分を跨いだ売却（旧NISA・ジュニアNISAから特定口座への自動払出）で生じた不足を差し引く順
const ROLLOVER_PRIORITY: AccountType[] = [
  "旧NISA",
  "ジュニアNISA",
  "特定",
  "NISA(成長投資枠)",
  "NISA(つみたて投資枠)",
]
const DISPLAY_ORDER: AccountType[] = [
  "NISA(成長投資枠)",
  "NISA(つみたて投資枠)",
  "ジュニアNISA",
  "旧NISA",
  "特定",
]

/** 現在値とポジションから評価額・評価損益・全体損益を求める */
function computePlMetrics(
  { current_price, current_price_usd }: { current_price: number; current_price_usd: number | null },
  position: { quantity: number; total_cost: number; realized_pl: number },
  totalDividend: number
) {
  const { quantity, total_cost } = position
  const market_value = current_price * quantity
  const unrealized_pl = market_value - total_cost
  const total_pl = unrealized_pl + position.realized_pl + totalDividend
  return {
    market_value,
    market_value_usd: current_price_usd === null ? null : current_price_usd * quantity,
    unrealized_pl,
    unrealized_pl_percentage: total_cost > 0 ? (unrealized_pl / total_cost) * 100 : 0,
    total_pl,
    total_pl_percentage: total_cost > 0 ? (total_pl / total_cost) * 100 : 0,
  }
}

/** 最新の終値（DB）。取れなければ null */
async function latestPrice(tx: Executor, stock: Stock, fallbackToExternal: boolean) {
  return latestClose(await fetchStockPrices(tx, stock, { daysBack: 7, fallbackToExternal }))
}

/** 現在値の計算に使う外部の値（ドル円・投資信託の基準価額）の取り方 */
export type ExternalQuotes = {
  usdjpy: () => Promise<number | null>
  fundPrice: (symbol: string) => Promise<number>
}

/** その場で外部APIから取る（1銘柄の登録・更新時） */
const liveQuotes: ExternalQuotes = { usdjpy: fetchUsdjpyRate, fundPrice: getFundPrice }

const isUsStock = (stock: Pick<Stock, "security_type" | "currency">) =>
  (stock.security_type === "STOCK" || stock.security_type === "ETF") && stock.currency === "USD"

/**
 * 保有中の銘柄に要るドル円と基準価額を、トランザクションの外で先に取っておく（全銘柄の一括再計算用）
 * DB接続を持ったまま外部APIの応答を待たない。取れなかった値は、その銘柄の価格取得失敗として扱われる
 */
export async function prefetchQuotes(userId: number): Promise<ExternalQuotes> {
  const held = await withUserTransaction(userId, (tx) =>
    tx
      .selectDistinct({
        symbol: stocks.symbol,
        security_type: stocks.security_type,
        currency: stocks.currency,
      })
      .from(holdings)
      .innerJoin(stocks, eq(holdings.symbol, stocks.symbol))
      .where(and(eq(holdings.user_id, userId), gt(holdings.quantity, 0)))
  )
  let usdjpy: number | null = null
  if (held.some(isUsStock)) {
    try {
      usdjpy = await fetchUsdjpyRate()
    } catch (error) {
      logger.warning("為替レート取得でエラーが発生しました", { user_id: userId, error: errorMessage(error) })
    }
  }
  const funds = new Map<string, number>()
  for (const { symbol } of held.filter((stock) => stock.security_type === "FUND")) {
    funds.set(symbol, await getFundPrice(symbol))
  }
  return { usdjpy: async () => usdjpy, fundPrice: async (symbol) => funds.get(symbol) ?? 0 }
}

/** 米国株・ETFの円建てとドル建ての現在値。為替か株価が取れなければ [0, null] */
async function getUsStockPrice(
  tx: Executor,
  stock: Stock,
  fallbackToExternal: boolean,
  quotes: ExternalQuotes
): Promise<[number, number | null]> {
  let rate: number | null
  try {
    rate = await quotes.usdjpy()
  } catch (error) {
    logger.warning("為替レート取得でエラーが発生しました", {
      symbol: stock.symbol,
      error: errorMessage(error),
    })
    return [0, null]
  }
  if (!rate) return [0, null]
  const priceUsd = await latestPrice(tx, stock, fallbackToExternal)
  return priceUsd === null ? [0, null] : [priceUsd * rate, priceUsd]
}

/** 証券種別と通貨に応じた現在値 [円建て, ドル建て]。取れなければ円建ては0 */
async function getCurrentPrice(
  tx: Executor,
  stock: Stock,
  fallbackToExternal: boolean,
  quotes: ExternalQuotes
): Promise<[number, number | null]> {
  const { security_type, currency } = stock
  if (security_type === "FUND") return [await quotes.fundPrice(stock.symbol), null]
  if (security_type === "STOCK" && currency === "JPY")
    return [(await latestPrice(tx, stock, fallbackToExternal)) ?? 0, null]
  if (isUsStock(stock)) return getUsStockPrice(tx, stock, fallbackToExternal, quotes)
  return [0, null]
}

/** 税・手数料を差し引いた配当の受取額の合計 */
export const dividendAfterTax = sql<number>`SUM(${dividends.total_amount} - COALESCE(${dividends.tax}, 0) - COALESCE(${dividends.fee}, 0))`

async function totalDividendAfterTax(tx: Executor, userId: number, symbol: string): Promise<number> {
  const [row] = await tx
    .select({ total: dividendAfterTax })
    .from(dividends)
    .where(and(eq(dividends.user_id, userId), eq(dividends.symbol, symbol)))
  return row?.total ?? 0
}

/** 同じ利用者・銘柄への同時更新を、トランザクションの終わりまで直列にする */
export async function acquireSymbolLock(tx: Tx, userId: number, symbol: string) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`holding:${userId}:${symbol}`}, 0))`)
}

function fetchSymbolTransactions(tx: Executor, userId: number, symbol: string): Promise<Transaction[]> {
  return tx
    .select()
    .from(transactions)
    .where(and(eq(transactions.user_id, userId), eq(transactions.symbol, symbol)))
    .orderBy(asc(transactions.transaction_date), asc(transactions.transaction_id))
}

/** 分割基準日より前の取引に、それ以降の分割比率の積を掛けた調整値を入れる（分割が無ければ null） */
function applyStockSplits(txs: Transaction[], splits: { split_date: string; split_ratio: number }[]) {
  for (const tx of txs) {
    const ratio = splits
      .filter((split) => epochMicros(tx.transaction_date) < epochMicros(split.split_date))
      .reduce((product, split) => product * split.split_ratio, 1)
    tx.adjusted_quantity = ratio === 1 ? null : tx.quantity * ratio
    tx.adjusted_price = ratio === 1 ? null : tx.price / ratio
  }
}

/** 分割の調整値と各取引の実現損益を、1回のUPDATEで書き戻す */
async function writeTransactionResults(
  tx: Tx,
  userId: number,
  txs: Transaction[],
  replay: PositionReplayResult
) {
  if (!txs.length) return
  const rows = txs.map(
    (t) =>
      sql`(${t.transaction_id}::int, ${t.adjusted_quantity}::float8, ${t.adjusted_price}::float8, ${replay.realized_pl_by_tx_id.get(t.transaction_id) ?? 0}::float8)`
  )
  await tx.execute(sql`
    UPDATE ${transactions} AS t
    SET adjusted_quantity = v.adjusted_quantity, adjusted_price = v.adjusted_price, realized_pl = v.realized_pl
    FROM (VALUES ${sql.join(rows, sql`, `)}) AS v(transaction_id, adjusted_quantity, adjusted_price, realized_pl)
    WHERE t.transaction_id = v.transaction_id AND t.user_id = ${userId}`)
}

/**
 * リプレイ結果・配当・現在値から holdings を作り直して保存する
 * - 保有中で現在値が取れなければ前回の値を残し、priceFetchFailed を返す（上場廃止など）
 */
async function saveHolding(
  tx: Tx,
  userId: number,
  stock: Stock,
  previous: PriceState | undefined,
  replay: PositionReplayResult,
  fallbackToExternal: boolean,
  quotes: ExternalQuotes
): Promise<{ priceFetchFailed: boolean }> {
  const position = replay.total
  const total_dividend = await totalDividendAfterTax(tx, userId, stock.symbol)
  let price = {
    current_price: previous?.current_price ?? 0,
    current_price_usd: previous?.current_price_usd ?? null,
  }
  let priceFetchFailed = false
  if (position.quantity > 0) {
    const [jpy, usd] = await getCurrentPrice(tx, stock, fallbackToExternal, quotes)
    if (jpy > 0) price = { current_price: jpy, current_price_usd: usd }
    else priceFetchFailed = true
  }
  if (priceFetchFailed)
    logger.warning("価格取得に失敗しました", { action: "price_fetch", user_id: userId, symbol: stock.symbol })

  const values = {
    quantity: position.quantity,
    average_cost: position.average_cost,
    total_cost: position.total_cost,
    realized_pl: position.realized_pl,
    total_dividend,
    ...price,
    ...computePlMetrics(price, position, total_dividend),
  }
  await tx
    .insert(holdings)
    .values({ user_id: userId, symbol: stock.symbol, ...values })
    .onConflictDoUpdate({
      target: [holdings.user_id, holdings.symbol],
      set: { ...values, last_updated: nowJst() },
    })
  return { priceFetchFailed }
}

/**
 * 1銘柄の分割調整・時系列リプレイ・実現損益・保有情報をまとめて作り直す
 * - 銘柄ロックを取ってから読むため、同じ銘柄への取引登録と競合しない
 * - 売却数量が足りなければ、書き込む前に InsufficientHoldingQuantityError
 * - 取引も保有も無い、または銘柄が未登録なら null。表示用の保有は listHoldings で読む
 */
export async function rebuildPosition(
  tx: Tx,
  userId: number,
  symbol: string,
  {
    fallbackToExternal = false,
    quotes = liveQuotes,
  }: { fallbackToExternal?: boolean; quotes?: ExternalQuotes } = {}
): Promise<{ priceFetchFailed: boolean } | null> {
  await acquireSymbolLock(tx, userId, symbol)

  const txs = await fetchSymbolTransactions(tx, userId, symbol)
  const splits = await tx
    .select({ split_date: stockSplits.split_date, split_ratio: stockSplits.split_ratio })
    .from(stockSplits)
    .where(and(eq(stockSplits.user_id, userId), eq(stockSplits.symbol, symbol)))
  applyStockSplits(txs, splits)

  const [previous] = await tx
    .select({ current_price: holdings.current_price, current_price_usd: holdings.current_price_usd })
    .from(holdings)
    .where(and(eq(holdings.user_id, userId), eq(holdings.symbol, symbol)))
  if (!txs.length && !previous) return null

  const replay = replaySymbolTransactions(txs, symbol)
  const [stock] = await tx.select().from(stocks).where(eq(stocks.symbol, symbol))
  if (!stock) return null

  await writeTransactionResults(tx, userId, txs, replay)
  return saveHolding(tx, userId, stock, previous, replay, fallbackToExternal, quotes)
}

/**
 * 全保有銘柄の損益をDBの株価で作り直す（日次バッチ・再計算API）
 * - 為替・基準価額は prefetchQuotes でトランザクションの外から先に取ったものを使い、ここでは外部APIを呼ばない
 * - 銘柄順に1つずつロックを取って読み直す。順序を固定し、取引登録とのデッドロックや古い値での上書きを防ぐ
 * - 数量が合わない銘柄と、保有中なのに現在値が取れなかった銘柄を failedSymbols で返す
 */
export async function updateAllHoldingsPl(tx: Tx, userId: number, quotes: ExternalQuotes) {
  const symbols = await tx
    .select({ symbol: holdings.symbol })
    .from(holdings)
    .where(eq(holdings.user_id, userId))
    .orderBy(asc(holdings.symbol))
  const updatedSymbols: string[] = []
  const failed = new Set<string>()

  for (const { symbol } of symbols) {
    try {
      const result = await rebuildPosition(tx, userId, symbol, { quotes })
      if (!result) continue
      updatedSymbols.push(symbol)
      if (result.priceFetchFailed) failed.add(symbol)
    } catch (error) {
      // 数量不足はリプレイ中（書き込み前）に投げるため、トランザクションはそのまま続けられる
      if (!(error instanceof InsufficientHoldingQuantityError)) throw error
      logger.error("保有数量不整合のため更新をスキップします", {
        action: "bulk_update",
        user_id: userId,
        symbol,
        error: error.message,
      })
      failed.add(symbol)
    }
  }

  logger.info("Holdingsを更新しました", {
    action: "bulk_update",
    user_id: userId,
    holdings: symbols.length,
    updated: updatedSymbols.length,
    failed_symbol_count: failed.size,
  })
  return { updatedSymbols, failedSymbols: [...failed].sort(compareText) }
}

/** 保有銘柄のメモ（投資意図）を更新する。保有していなければ false */
export async function updateHoldingNote(tx: Tx, userId: number, symbol: string, note: string | null) {
  const updated = await tx
    .update(holdings)
    .set({ note })
    .where(and(eq(holdings.user_id, userId), eq(holdings.symbol, symbol)))
    .returning({ symbol: holdings.symbol })
  return updated.length > 0
}

/** holdings と銘柄の属性。国は投資信託ならOTHER、それ以外は通貨から決める */
async function selectHoldingsWithStock(tx: Executor, userId: number, filter?: SQL) {
  const rows = await tx
    .select({
      holding: holdings,
      stock_name: stocks.name,
      market: stocks.market,
      security_type: stocks.security_type,
      currency: stocks.currency,
      jpx_symbol: stockJpxDetails.symbol,
      jpx_sector: stockJpxDetails.sector_17_name,
      us_sector: stockUsDetails.gics_sector,
    })
    .from(holdings)
    .innerJoin(stocks, eq(holdings.symbol, stocks.symbol))
    .leftJoin(stockJpxDetails, eq(stocks.symbol, stockJpxDetails.symbol))
    .leftJoin(stockUsDetails, eq(stocks.symbol, stockUsDetails.symbol))
    .where(and(eq(holdings.user_id, userId), filter))
    .orderBy(asc(holdings.symbol))
  return rows.map(({ holding, jpx_symbol, jpx_sector, us_sector, ...stock }) => ({
    ...holding,
    ...stock,
    country: (stock.security_type === "FUND"
      ? "OTHER"
      : ({ JPY: "JP", USD: "US" }[stock.currency] ?? "OTHER")) as HoldingView["country"],
    sector_name: jpx_symbol === null ? us_sector : jpx_sector,
  }))
}

/**
 * 銘柄ごとの口座・預り区分別の保有数量
 * - 区分を跨いだ売却で負になった区分は、払出元になりやすい区分から差し引き、内訳の合計を口座の純保有数とそろえる
 */
async function accountHoldingsBySymbol(tx: Executor, userId: number, symbols: string[], accountId?: number) {
  const result = new Map<string, AccountHolding[]>()
  if (!symbols.length) return result

  const quantity = sql`COALESCE(${transactions.adjusted_quantity}, ${transactions.quantity})`
  const rows = await tx
    .select({
      symbol: transactions.symbol,
      account_id: transactions.account_id,
      account_name: accounts.name,
      account_type: transactions.account_type,
      quantity: sql<number>`SUM(CASE WHEN ${transactions.transaction_type} = 'buy' THEN ${quantity} ELSE -${quantity} END)`,
    })
    .from(transactions)
    .innerJoin(accounts, eq(transactions.account_id, accounts.account_id))
    .where(
      and(
        eq(transactions.user_id, userId),
        inArray(transactions.symbol, symbols),
        accountId === undefined ? undefined : eq(transactions.account_id, accountId)
      )
    )
    .groupBy(transactions.symbol, transactions.account_id, accounts.name, transactions.account_type)

  const groups = new Map<string, typeof rows>()
  for (const row of rows) {
    const key = JSON.stringify([row.symbol, row.account_id])
    groups.set(key, [...(groups.get(key) ?? []), row])
  }

  for (const group of groups.values()) {
    if (group.reduce((sum, r) => sum + r.quantity, 0) <= QUANTITY_EPSILON) continue
    let deficit = group.reduce((sum, r) => sum + Math.max(-r.quantity, 0), 0)
    const positives = group
      .filter((r) => r.quantity > QUANTITY_EPSILON)
      .sort((a, b) => ROLLOVER_PRIORITY.indexOf(a.account_type) - ROLLOVER_PRIORITY.indexOf(b.account_type))
      .map(({ symbol: _, ...r }) => ({ ...r }))
    for (const entry of positives) {
      if (deficit <= QUANTITY_EPSILON) break
      const deduct = Math.min(entry.quantity, deficit)
      entry.quantity -= deduct
      deficit -= deduct
    }
    const symbol = group[0].symbol
    result.set(symbol, [
      ...(result.get(symbol) ?? []),
      ...positives.filter((e) => e.quantity > QUANTITY_EPSILON),
    ])
  }

  for (const list of result.values()) {
    list.sort(
      (a, b) =>
        a.account_id - b.account_id ||
        DISPLAY_ORDER.indexOf(a.account_type) - DISPLAY_ORDER.indexOf(b.account_type)
    )
  }
  return result
}

/** 指定口座の保有銘柄。その口座の取引リプレイと、holdings の現在値・口座の配当から組み立てる */
async function listAccountHoldings(
  tx: Executor,
  userId: number,
  accountId: number,
  symbol: string | undefined,
  activeOnly: boolean
): Promise<HoldingView[]> {
  const txs = await tx
    .select()
    .from(transactions)
    .where(
      and(
        eq(transactions.user_id, userId),
        eq(transactions.account_id, accountId),
        symbol ? eq(transactions.symbol, symbol) : undefined
      )
    )
    .orderBy(asc(transactions.transaction_date), asc(transactions.transaction_id))
  const dividendRows = await tx
    .select({ symbol: dividends.symbol, total: dividendAfterTax })
    .from(dividends)
    .where(
      and(
        eq(dividends.user_id, userId),
        eq(dividends.account_id, accountId),
        symbol ? eq(dividends.symbol, symbol) : undefined
      )
    )
    .groupBy(dividends.symbol)
  const dividendBySymbol = new Map(dividendRows.map((r) => [r.symbol, r.total]))

  const symbols = [...new Set([...txs.map((t) => t.symbol), ...dividendBySymbol.keys()])].sort(compareText)
  if (!symbols.length) return []
  const bases = await selectHoldingsWithStock(tx, userId, inArray(holdings.symbol, symbols))
  const breakdown = await accountHoldingsBySymbol(tx, userId, symbols, accountId)

  return bases.flatMap((base) => {
    const position = replaySymbolTransactions(
      txs.filter((t) => t.symbol === base.symbol),
      base.symbol
    ).total
    if (activeOnly && position.quantity <= QUANTITY_EPSILON) return []
    const total_dividend = dividendBySymbol.get(base.symbol) ?? 0
    const { current_price, current_price_usd } = base
    const metrics =
      current_price === null
        ? {
            market_value: null,
            market_value_usd: null,
            unrealized_pl: null,
            unrealized_pl_percentage: null,
            total_pl: null,
            total_pl_percentage: null,
          }
        : computePlMetrics({ current_price, current_price_usd }, position, total_dividend)
    return [
      {
        ...base,
        quantity: position.quantity,
        average_cost: position.average_cost,
        total_cost: position.total_cost,
        realized_pl: position.realized_pl,
        total_dividend,
        ...metrics,
        account_holdings: breakdown.get(base.symbol) ?? [],
      },
    ]
  })
}

/**
 * 保有銘柄の一覧
 * - accountId を省くと holdings の全口座合算、指定するとその口座の保有を返す
 * - activeOnly で数量が0の銘柄を除く
 */
export async function listHoldings(
  tx: Executor,
  userId: number,
  {
    symbol,
    accountId,
    activeOnly = false,
  }: { symbol?: string; accountId?: number; activeOnly?: boolean } = {}
): Promise<HoldingView[]> {
  if (accountId !== undefined) {
    await ensureAccountExists(tx, userId, accountId)
    return listAccountHoldings(tx, userId, accountId, symbol, activeOnly)
  }

  const bases = await selectHoldingsWithStock(
    tx,
    userId,
    and(symbol ? eq(holdings.symbol, symbol) : undefined, activeOnly ? gt(holdings.quantity, 0) : undefined)
  )
  const breakdown = await accountHoldingsBySymbol(
    tx,
    userId,
    bases.map((h) => h.symbol)
  )
  return bases.map((h) => ({ ...h, account_holdings: breakdown.get(h.symbol) ?? [] }))
}
