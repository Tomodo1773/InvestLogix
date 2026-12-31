/**
 * MCPへ公開する、厳選した参照系ツール
 * - 出力は schema で必要な項目だけに絞る（user_id などの内部の値を出さない）
 * - 想定内の失敗は ToolError の文言をそのままAIへ返す。それ以外はSQLなどを含みうるため伏せてログにだけ残す
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import type { User } from "../auth/user-context.ts"
import { db, type Tx, withUserTransaction } from "../db/index.ts"
import { accountType, nisaType } from "../db/schema.ts"
import { errorMessage, logger } from "../logger.ts"
import { listAccounts } from "../services/account-service.ts"
import { listDividends } from "../services/dividend-service.ts"
import { AccountNotFoundError, InvalidRequestError } from "../services/errors.ts"
import { listHoldings } from "../services/holding-service.ts"
import { getPriceHistory, PRICE_INTERVALS } from "../services/price-history-service.ts"
import { listTransactions } from "../services/transaction-service.ts"
import { compareText } from "../utils/text.ts"
import { positiveIntId } from "../validation.ts"

const READ_ONLY = { readOnlyHint: true, openWorldHint: false }
const SORT_FIELDS = [
  "market_value",
  "unrealized_pl",
  "unrealized_pl_percentage",
  "total_pl",
  "total_pl_percentage",
] as const

/** AIへ理由を伝えてよい失敗 */
class ToolError extends Error {}

const amount = z.number().nullable()
const symbolInput = z.string().min(1).describe("銘柄コードまたはティッカーシンボル")
const accountIdInput = positiveIntId
  .nullable()
  .default(null)
  .describe("絞り込む証券口座ID（list_accountsで取得）。未指定またはnullで全口座を対象")
const historyInput = {
  limit: z.number().int().min(1).max(100).default(20).describe("取得件数"),
  symbol: z.string().nullable().default(null).describe("絞り込む銘柄コードまたはティッカーシンボル"),
  account_id: accountIdInput,
}

const accountItem = z.object({
  account_id: z.number(),
  name: z.string(),
  nisa_type: z.enum(nisaType.enumValues),
})
const holdingListItem = z.object({
  symbol: z.string(),
  stock_name: z.string(),
  market_value: amount,
  unrealized_pl: amount,
  unrealized_pl_percentage: amount,
  total_pl: amount,
  total_pl_percentage: amount,
})
const holdingDetail = holdingListItem.extend({
  security_type: z.string(),
  currency: z.string(),
  country: z.string(),
  sector_name: z.string().nullable(),
  quantity: z.number(),
  average_cost: z.number(),
  total_cost: z.number(),
  current_price: amount,
  current_price_usd: amount,
  market_value_usd: amount,
  realized_pl: amount,
  total_dividend: amount,
  account_holdings: z.array(
    z.object({
      account_id: z.number(),
      account_name: z.string(),
      account_type: z.enum(accountType.enumValues),
      quantity: z.number(),
    })
  ),
  note: z.string().nullable(),
  last_updated: z.string(),
})
const transactionItem = z.object({
  account_id: z.number(),
  account_name: z.string(),
  symbol: z.string(),
  stock_name: z.string().nullable(),
  transaction_type: z.string(),
  quantity: z.number(),
  price: z.number(),
  usd_price: amount,
  adjusted_price: amount,
  adjusted_quantity: amount,
  account_type: z.enum(accountType.enumValues),
  fee: z.number(),
  tax: z.number(),
  realized_pl: amount,
  transaction_date: z.string(),
  settlement_date: z.string().nullable(),
})
const dividendItem = z.object({
  account_id: z.number(),
  account_name: z.string(),
  symbol: z.string(),
  stock_name: z.string().nullable(),
  payment_date: z.string(),
  shares_owned: z.number(),
  total_amount: z.number(),
  tax: amount,
  fee: amount,
  net_amount: z.number(),
})
const pricePoint = z.object({
  date: z.string(),
  open: z.number(),
  high: z.number(),
  low: z.number(),
  close: z.number(),
  volume: z.number(),
})

const listAccountsOutput = z.object({ accounts: z.array(accountItem) })
const listHoldingsOutput = z.object({
  account_id: z.number().nullable(),
  holdings: z.array(holdingListItem),
})
const listTransactionsOutput = z.object({ transactions: z.array(transactionItem) })
const listDividendsOutput = z.object({ dividends: z.array(dividendItem) })
const priceHistoryOutput = z.object({ symbol: z.string(), interval: z.string(), data: z.array(pricePoint) })

/** 前後の空白を除いて大文字にそろえる */
function normalizeSymbol(symbol: string) {
  const normalized = symbol.trim().toUpperCase()
  if (!normalized) throw new ToolError("symbolには空白以外の文字を指定してください")
  return normalized
}

/** 値の無い銘柄を末尾に置き、同じ値は銘柄コード順に並べる */
function sortHoldings<T extends z.infer<typeof holdingListItem>>(
  holdings: T[],
  sortBy: (typeof SORT_FIELDS)[number],
  order: "asc" | "desc"
) {
  const bySymbol = holdings.toSorted((a, b) => compareText(a.symbol, b.symbol))
  const sign = order === "desc" ? -1 : 1
  const withValue = bySymbol
    .filter((h) => h[sortBy] !== null)
    .sort((a, b) => sign * ((a[sortBy] as number) - (b[sortBy] as number)))
  return [...withValue, ...bySymbol.filter((h) => h[sortBy] === null)]
}

/**
 * 出力を schema で絞ってツールの結果にする。失敗はAIに返す文言へ変える
 */
async function respond<Schema extends z.ZodType>(tool: string, schema: Schema, run: () => Promise<unknown>) {
  try {
    const structuredContent = schema.parse(await run()) as Record<string, unknown>
    return {
      content: [{ type: "text" as const, text: JSON.stringify(structuredContent) }],
      structuredContent,
    }
  } catch (error) {
    const isNotFound = error instanceof AccountNotFoundError
    const known = error instanceof ToolError || error instanceof InvalidRequestError || isNotFound
    if (!known)
      logger.error("MCPツールが失敗しました", { action: "mcp_tool", tool, error: errorMessage(error) })
    const text = isNotFound
      ? "指定された口座が見つかりません"
      : known
        ? error.message
        : "ツールの実行に失敗しました"
    return { content: [{ type: "text" as const, text }], isError: true }
  }
}

/** 認証済みの利用者に束縛したツールを登録する（リクエストごとにサーバーを作る） */
export function registerTools(server: McpServer, user: User) {
  const inUserTransaction = <T>(fn: (tx: Tx) => Promise<T>) => withUserTransaction(user.user_id, fn)

  server.registerTool(
    "list_accounts",
    {
      description: "利用者が管理している証券口座の一覧を取得する。",
      inputSchema: {},
      outputSchema: listAccountsOutput,
      annotations: READ_ONLY,
    },
    () =>
      respond("list_accounts", listAccountsOutput, async () => {
        const accounts = await inUserTransaction((tx) => listAccounts(tx, user.user_id))
        return { accounts }
      })
  )

  server.registerTool(
    "list_holdings",
    {
      description: "現在保有中の全銘柄を、評価額または損益で並べて取得する。",
      inputSchema: {
        sort_by: z.enum(SORT_FIELDS).default("market_value").describe("一覧を並べる評価額または損益指標"),
        order: z.enum(["asc", "desc"]).default("desc").describe("並び順。ascは昇順、descは降順"),
        account_id: accountIdInput,
      },
      outputSchema: listHoldingsOutput,
      annotations: READ_ONLY,
    },
    ({ sort_by, order, account_id }) =>
      respond("list_holdings", listHoldingsOutput, async () => {
        const holdings = await inUserTransaction((tx) =>
          listHoldings(tx, user.user_id, { accountId: account_id ?? undefined, activeOnly: true })
        )
        return { account_id: account_id ?? null, holdings: sortHoldings(holdings, sort_by, order) }
      })
  )

  server.registerTool(
    "get_holding",
    {
      description: "現在保有中の指定した1銘柄について、評価額、損益、口座内訳などの詳細を取得する。",
      inputSchema: { symbol: symbolInput, account_id: accountIdInput },
      outputSchema: holdingDetail,
      annotations: READ_ONLY,
    },
    ({ symbol, account_id }) =>
      respond("get_holding", holdingDetail, async () => {
        const normalized = normalizeSymbol(symbol)
        const [holding] = await inUserTransaction((tx) =>
          listHoldings(tx, user.user_id, {
            symbol: normalized,
            accountId: account_id ?? undefined,
            activeOnly: true,
          })
        )
        if (!holding) throw new ToolError(`現在保有している銘柄が見つかりません: ${normalized}`)
        return holding
      })
  )

  server.registerTool(
    "list_transactions",
    {
      description: "最近の取引履歴を取得する。usd_priceはUSD、それ以外の金額はJPY。",
      inputSchema: historyInput,
      outputSchema: listTransactionsOutput,
      annotations: READ_ONLY,
    },
    ({ limit, symbol, account_id }) =>
      respond("list_transactions", listTransactionsOutput, async () => {
        const filter = symbol === null ? undefined : normalizeSymbol(symbol)
        const transactions = await inUserTransaction((tx) =>
          listTransactions(tx, user.user_id, { symbol: filter, accountId: account_id ?? undefined, limit })
        )
        return { transactions }
      })
  )

  server.registerTool(
    "list_dividends",
    {
      description: "最近の配当履歴を取得する。金額はすべてJPY。",
      inputSchema: historyInput,
      outputSchema: listDividendsOutput,
      annotations: READ_ONLY,
    },
    ({ limit, symbol, account_id }) =>
      respond("list_dividends", listDividendsOutput, async () => {
        const filter = symbol === null ? undefined : normalizeSymbol(symbol)
        const dividends = await inUserTransaction((tx) =>
          listDividends(tx, user.user_id, { symbol: filter, accountId: account_id ?? undefined, limit })
        )
        return {
          dividends: dividends.map((d) => ({
            ...d,
            net_amount: d.total_amount - (d.tax ?? 0) - (d.fee ?? 0),
          })),
        }
      })
  )

  server.registerTool(
    "get_price_history",
    {
      description:
        "株・ETFの調整済み株価の推移を古い順に取得する。日本株はJPY、米国株はUSD。投資信託は非対応。",
      inputSchema: {
        symbol: symbolInput,
        interval: z
          .enum(PRICE_INTERVALS)
          .default("daily")
          .describe("データ間隔。dailyは日足、weeklyは週足、monthlyは月足"),
        limit: z.number().int().min(1).max(500).default(80).describe("取得件数。monthlyは60件まで"),
      },
      outputSchema: priceHistoryOutput,
      annotations: READ_ONLY,
    },
    ({ symbol, interval, limit }) =>
      // 銘柄マスタと外部APIだけを読むため、利用者のトランザクションは要らない
      respond("get_price_history", priceHistoryOutput, () =>
        getPriceHistory(db, normalizeSymbol(symbol), interval, limit)
      )
  )
}
