/** MCPサーバーの結合テスト（現行 tests/mcp/test_mcp_server.py の移植） */
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { eq } from "drizzle-orm"
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest"
import { accounts, priceHistory } from "../../src/db/schema.ts"
import mcpApp from "../../src/mcp/app.ts"
import { authUser, call, createTransaction, useExternalApis } from "../api/fixtures.ts"
import { authenticateAs, ownerDatabase, resetDatabase } from "../helpers.ts"

const owner = ownerDatabase()
useExternalApis()
beforeEach(() => resetDatabase(owner))
afterAll(() => owner.client.end())

const ACCOUNT_FIELDS = ["account_id", "name", "nisa_type"]
const TRANSACTION_FIELDS = [
  "account_id",
  "account_name",
  "account_type",
  "adjusted_price",
  "adjusted_quantity",
  "fee",
  "price",
  "quantity",
  "realized_pl",
  "settlement_date",
  "stock_name",
  "symbol",
  "tax",
  "transaction_date",
  "transaction_type",
  "usd_price",
]
const DIVIDEND_FIELDS = [
  "account_id",
  "account_name",
  "fee",
  "net_amount",
  "payment_date",
  "shares_owned",
  "stock_name",
  "symbol",
  "tax",
  "total_amount",
]
const LIST_FIELDS = [
  "market_value",
  "stock_name",
  "symbol",
  "total_pl",
  "total_pl_percentage",
  "unrealized_pl",
  "unrealized_pl_percentage",
]
const DETAIL_FIELDS = [
  ...LIST_FIELDS,
  "account_holdings",
  "average_cost",
  "country",
  "currency",
  "current_price",
  "current_price_usd",
  "last_updated",
  "market_value_usd",
  "note",
  "quantity",
  "realized_pl",
  "sector_name",
  "security_type",
  "total_cost",
  "total_dividend",
].sort()

const keys = (value: object) => Object.keys(value).sort()
// biome-ignore lint/suspicious/noExplicitAny: ツールの構造化出力を自由にたどる
type Structured = any

let client: Client | undefined
afterEach(async () => {
  await client?.close()
  client = undefined
})

/** アプリを直接呼ぶMCPクライアント（HTTPサーバーは立てない） */
async function connect() {
  client = new Client({ name: "test", version: "1.0.0" })
  const transport = new StreamableHTTPClientTransport(new URL("http://test/mcp"), {
    fetch: async (url, init) => mcpApp.request(String(url), init),
  })
  await client.connect(transport)
  return client
}

async function callTool(name: string, args: Record<string, unknown> = {}) {
  const result = (await client!.callTool({ name, arguments: args })) as CallToolResult
  return { ...result, structured: result.structuredContent as Structured }
}

const errorText = (result: { content: unknown }) => (result.content as { text: string }[])[0].text

describe("/mcp の認証", () => {
  const initialize = () =>
    mcpApp.request("/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    })

  it("Access JWTの無い要求は401を返すこと", async () => {
    authenticateAs("")

    const res = await initialize()

    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ detail: "認証が必要です" })
  })

  it("Accessで認証済みでもアプリ未登録なら403を返すこと", async () => {
    authenticateAs("unknown@example.com")

    const res = await initialize()

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ detail: "このアカウントはInvestLogixに登録されていません" })
  })
})

describe("参照系ツール", () => {
  it("固定のスキーマで公開し、自分の保有・取引・配当・株価だけを返すこと", async () => {
    const { accountId } = await authUser()
    await createTransaction(accountId, {
      symbol: "8058",
      transaction_type: "buy",
      quantity: 100,
      price: 3000,
      account_type: "NISA(成長投資枠)",
      fee: 0,
      tax: 0,
      transaction_date: "2024-01-01T00:00:00+09:00",
    })
    await createTransaction(accountId, {
      symbol: "AAPL",
      transaction_type: "buy",
      quantity: 10,
      price: 36000,
      usd_price: 240,
      account_type: "特定",
      fee: 0,
      tax: 0,
      transaction_date: "2024-01-01T00:00:00+09:00",
    })
    expect(
      (await call("POST", "/api/v1/dividends/", dividend(accountId, "8058", 15000, 4000, 1000))).status
    ).toBe(200)

    // AAPLは245ドルに上がった状態（評価額と含み損益はAAPL、配当を足した全体損益は8058が大きい）
    await owner.db.update(priceHistory).set({ close: 245 }).where(eq(priceHistory.symbol, "AAPL"))
    await call("POST", "/api/v1/holdings/AAPL/recalculate")

    // 別の利用者のAAPLと配当は見えないこと
    const other = await authUser("other-user", "other@example.com")
    await createTransaction(other.accountId, {
      symbol: "AAPL",
      transaction_type: "buy",
      quantity: 1000,
      price: 36000,
      usd_price: 240,
      account_type: "NISA(成長投資枠)",
      fee: 0,
      tax: 0,
      transaction_date: "2024-01-01T00:00:00+09:00",
    })
    expect(
      (await call("POST", "/api/v1/dividends/", dividend(other.accountId, "AAPL", 99999, 0, 0))).status
    ).toBe(200)
    authenticateAs("test@example.com")

    const mcp = await connect()
    const { tools } = await mcp.listTools()
    const toolsByName = Object.fromEntries(tools.map((tool) => [tool.name, tool]))
    expect(keys(toolsByName)).toEqual([
      "get_holding",
      "get_price_history",
      "list_accounts",
      "list_dividends",
      "list_holdings",
      "list_transactions",
    ])
    for (const tool of tools)
      expect(tool.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false })

    // 入力と出力のスキーマ
    const accountsTool: Structured = toolsByName.list_accounts
    expect(keys(accountsTool.outputSchema.properties)).toEqual(["accounts"])
    expect(keys(accountsTool.outputSchema.properties.accounts.items.properties)).toEqual(ACCOUNT_FIELDS)

    const listTool: Structured = toolsByName.list_holdings
    expect(keys(listTool.inputSchema.properties)).toEqual(["account_id", "order", "sort_by"])
    expect(listTool.inputSchema.properties.sort_by).toMatchObject({
      default: "market_value",
      enum: ["market_value", "unrealized_pl", "unrealized_pl_percentage", "total_pl", "total_pl_percentage"],
    })
    expect(listTool.inputSchema.properties.order).toMatchObject({ default: "desc", enum: ["asc", "desc"] })
    expect(keys(listTool.outputSchema.properties)).toEqual(["account_id", "holdings"])
    expect(keys(listTool.outputSchema.properties.holdings.items.properties)).toEqual(LIST_FIELDS)

    for (const [name, collection, fields] of [
      ["list_transactions", "transactions", TRANSACTION_FIELDS],
      ["list_dividends", "dividends", DIVIDEND_FIELDS],
    ] as const) {
      const tool: Structured = toolsByName[name]
      expect(keys(tool.inputSchema.properties)).toEqual(["account_id", "limit", "symbol"])
      expect(tool.inputSchema.properties.limit).toMatchObject({ default: 20, minimum: 1, maximum: 100 })
      expect(tool.inputSchema.properties.symbol.default).toBeNull()
      expect(tool.inputSchema.properties.account_id.default).toBeNull()
      expect(keys(tool.outputSchema.properties)).toEqual([collection])
      const item = tool.outputSchema.properties[collection].items
      expect(keys(item.properties)).toEqual(fields)
      expect(item.required.toSorted()).toEqual(fields)
    }
    expect(keys((toolsByName.get_holding as Structured).inputSchema.properties)).toEqual([
      "account_id",
      "symbol",
    ])
    expect(keys((toolsByName.get_holding as Structured).outputSchema.properties)).toEqual(DETAIL_FIELDS)

    // 並び替え
    const descending = {
      market_value: ["AAPL", "8058"],
      unrealized_pl: ["AAPL", "8058"],
      unrealized_pl_percentage: ["AAPL", "8058"],
      total_pl: ["8058", "AAPL"],
      total_pl_percentage: ["8058", "AAPL"],
    }
    for (const [sort_by, expected] of Object.entries(descending)) {
      const desc = await callTool("list_holdings", { sort_by, order: "desc" })
      const asc = await callTool("list_holdings", { sort_by, order: "asc" })
      expect(
        desc.structured.holdings.map((h: { symbol: string }) => h.symbol),
        sort_by
      ).toEqual(expected)
      expect(
        asc.structured.holdings.map((h: { symbol: string }) => h.symbol),
        sort_by
      ).toEqual(expected.toReversed())
      expect(keys(desc.structured.holdings[0])).toEqual(LIST_FIELDS)
      expect(desc.structured).not.toHaveProperty("result")
    }

    const detail = (await callTool("get_holding", { symbol: " aapl " })).structured
    expect(keys(detail)).toEqual(DETAIL_FIELDS)
    expect(detail).toMatchObject({ symbol: "AAPL", quantity: 10 })
    expect(detail.account_holdings).toEqual([
      { account_id: accountId, account_name: "自分", account_type: "特定", quantity: 10 },
    ])
    expect(detail.last_updated).toMatch(/\+09:00$/)

    const transactions = (await callTool("list_transactions", { limit: 1 })).structured.transactions
    expect(transactions).toHaveLength(1)
    expect(keys(transactions[0])).toEqual(TRANSACTION_FIELDS)
    expect(transactions[0]).toMatchObject({ symbol: "AAPL", quantity: 10 })
    expect(transactions[0].transaction_date).toMatch(/\+09:00$/)
    const filtered = (await callTool("list_transactions", { symbol: " 8058 " })).structured.transactions
    expect(filtered.map((t: { symbol: string }) => t.symbol)).toEqual(["8058"])

    const dividends = (await callTool("list_dividends", { limit: 1 })).structured.dividends
    expect(dividends).toHaveLength(1)
    expect(keys(dividends[0])).toEqual(DIVIDEND_FIELDS)
    expect(dividends[0]).toMatchObject({ symbol: "8058", net_amount: 10000 })
    expect(dividends[0].payment_date).toMatch(/\+09:00$/)
    expect((await callTool("list_dividends", { symbol: " aapl " })).structured).toEqual({ dividends: [] })

    const prices = (await callTool("get_price_history", { symbol: " 8058 ", limit: 3 })).structured
    expect(prices).toMatchObject({ symbol: "8058", interval: "daily" })
    expect(prices.data).toHaveLength(3)
    expect(keys(prices.data[0])).toEqual(["close", "date", "high", "low", "open", "volume"])
    const dates = prices.data.map((p: { date: string }) => p.date)
    expect(dates).toEqual(dates.toSorted())

    const overLimit = await callTool("get_price_history", { symbol: "8058", interval: "monthly", limit: 61 })
    expect(overLimit.isError).toBe(true)
    expect(errorText(overLimit)).toContain("60")

    // 全部売ると一覧から消え、詳細は見つからないこと（別の利用者のAAPLも返さない）
    await createTransaction(accountId, {
      symbol: "8058",
      transaction_type: "sell",
      quantity: 100,
      price: 3200,
      account_type: "NISA(成長投資枠)",
      fee: 0,
      tax: 0,
      transaction_date: "2024-04-01T00:00:00+09:00",
    })
    await createTransaction(accountId, {
      symbol: "AAPL",
      transaction_type: "sell",
      quantity: 10,
      price: 40000,
      usd_price: 260,
      account_type: "特定",
      fee: 0,
      tax: 0,
      transaction_date: "2024-04-01T00:00:00+09:00",
    })
    expect((await callTool("list_holdings")).structured).toEqual({ account_id: null, holdings: [] })
    for (const symbol of ["8058", "AAPL"]) {
      const result = await callTool("get_holding", { symbol })
      expect(result.isError).toBe(true)
      expect(errorText(result)).toContain("見つかりません")
    }
  })

  it("口座一覧を取得し、口座IDで絞り込み、他人の口座IDはエラーで返すこと", async () => {
    const { user, accountId } = await authUser()
    const [child] = await owner.db
      .insert(accounts)
      .values({ user_id: user.user_id, name: "長男", nisa_type: "minor" })
      .returning()
    await createTransaction(accountId, {
      symbol: "8058",
      transaction_type: "buy",
      quantity: 100,
      price: 3000,
      account_type: "NISA(成長投資枠)",
      fee: 0,
      tax: 0,
      transaction_date: "2024-01-01T00:00:00+09:00",
    })
    await createTransaction(child.account_id, {
      symbol: "AAPL",
      transaction_type: "buy",
      quantity: 10,
      price: 36000,
      usd_price: 240,
      account_type: "NISA(つみたて投資枠)",
      fee: 0,
      tax: 0,
      transaction_date: "2024-01-01T00:00:00+09:00",
    })
    expect(
      (await call("POST", "/api/v1/dividends/", dividend(child.account_id, "AAPL", 5000, 0, 0))).status
    ).toBe(200)
    const other = await authUser("other-user", "other@example.com")
    authenticateAs("test@example.com")

    await connect()
    expect((await callTool("list_accounts")).structured.accounts).toEqual([
      { account_id: accountId, name: "自分", nisa_type: "adult" },
      { account_id: child.account_id, name: "長男", nisa_type: "minor" },
    ])
    expect((await callTool("list_holdings", { account_id: child.account_id })).structured).toMatchObject({
      account_id: child.account_id,
      holdings: [{ symbol: "AAPL" }],
    })
    expect(
      (await callTool("get_holding", { symbol: "AAPL", account_id: child.account_id })).structured
        .account_holdings
    ).toEqual([
      {
        account_id: child.account_id,
        account_name: "長男",
        account_type: "NISA(つみたて投資枠)",
        quantity: 10,
      },
    ])
    expect(
      (await callTool("list_transactions", { account_id: accountId })).structured.transactions
    ).toMatchObject([{ account_id: accountId, account_name: "自分", symbol: "8058" }])
    expect(
      (await callTool("list_dividends", { account_id: child.account_id })).structured.dividends
    ).toMatchObject([{ account_id: child.account_id, account_name: "長男", symbol: "AAPL" }])
    expect((await callTool("list_dividends", { account_id: accountId })).structured).toEqual({
      dividends: [],
    })

    const foreign = await callTool("list_holdings", { account_id: other.accountId })
    expect(foreign.isError).toBe(true)
    expect(errorText(foreign)).toBe("指定された口座が見つかりません")

    const overflow = await callTool("list_holdings", { account_id: 2_147_483_648 })
    expect(overflow.isError).toBe(true)
  })

  it("空白だけの銘柄コードは理由を添えて失敗すること", async () => {
    await authUser()
    await connect()

    const result = await callTool("get_holding", { symbol: "  " })

    expect(result.isError).toBe(true)
    expect(errorText(result)).toBe("symbolには空白以外の文字を指定してください")
  })
})

function dividend(accountId: number, symbol: string, total: number, tax: number, fee: number) {
  return {
    symbol,
    account_id: accountId,
    payment_date: "2024-03-01T00:00:00+09:00",
    shares_owned: 100,
    total_amount: total,
    tax,
    fee,
  }
}
