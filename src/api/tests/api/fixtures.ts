/**
 * APIの結合テストの共通部品
 * - データはAPIから作る。DBへ直接入れると、保有株の自動更新などを通らない
 * - 外部APIはHTTPの層で差し替える（現行の conftest.py の mock_external_apis と同じ応答）
 * - 株価は取引登録時に外部APIから補填され price_history に入る。「更新後の株価」はDBを書き換えて再現する
 */
import { afterEach, beforeEach } from "vitest"
import app from "../../src/app.ts"
import { config } from "../../src/config.ts"
import { fetchUsdjpyDailyRates, fetchUsdjpyRate } from "../../src/services/alphavantage.ts"
import { GEMINI_MODEL } from "../../src/services/change-reason.ts"
import { createUser } from "../../src/services/user-service.ts"
import { addDays, todayJst } from "../../src/utils/datetime.ts"
import { authenticateAs, httpMock } from "../helpers.ts"
import { geminiResponse } from "../services/gemini.ts"

const JP_PRICE = 3000
const US_PRICE = 240
export const USDJPY = 150

const OVERVIEW = {
  Symbol: "AAPL",
  Name: "Apple Inc",
  Exchange: "NASDAQ",
  Sector: "Technology",
  Industry: "Consumer Electronics",
}
const SYMBOL_SEARCH = {
  bestMatches: [
    {
      "1. symbol": "SPYD",
      "2. name": "SPDR(R) PORTFOLIO S&P 500 HIGH DIVIDEND ETF",
      "3. type": "ETF",
      "4. region": "United States",
      "8. currency": "USD",
    },
  ],
}
const FX_DAILY = { "Time Series FX (Daily)": { "2024-01-30": { "4. close": "147.5" } } }
const COMPANY = {
  CoName: "三菱商事",
  CoNameEn: "Mitsubishi Corporation",
  S17: "60",
  S17Nm: "商社・卸売",
  S33: "6050",
  S33Nm: "商社・卸売業",
  MktNm: "プライム",
  ScaleCat: "PRIME",
  MarginCode: "1",
}

/** 直近7日分の日付（古い順） */
const recentDates = () => [6, 5, 4, 3, 2, 1, 0].map((days) => addDays(todayJst(), -days))
const jquantsBars = (close: number) =>
  recentDates().map((date) => ({
    Date: date,
    AdjO: close,
    AdjH: close,
    AdjL: close,
    AdjC: close,
    AdjVo: 1_000_000,
  }))
const tiingoBars = (close: number) =>
  recentDates().map((date) => ({
    date: `${date}T00:00:00.000Z`,
    adjOpen: close,
    adjHigh: close,
    adjLow: close,
    adjClose: close,
    adjVolume: 50_000_000,
  }))

/** Slackへ送った要求（conversations.open / chat.postMessage） */
type SlackCall = { method: string; body: Record<string, unknown> }

// 週次レポートの変動理由（change-reason.ts の構造化JSON）
const CHANGE_REASONS = JSON.stringify({
  market_overview: "代替の市場概況",
  top_commentary: "代替の上昇解説",
  bottom_commentary: "代替の下落解説",
})

/** テストから書き換える外部APIの応答と、呼び出しの記録 */
export const external = {
  overview: OVERVIEW as object,
  jpPrices: jquantsBars(JP_PRICE),
  usPrices: tiingoBars(US_PRICE),
  fxDaily: FX_DAILY as object,
  // 設定するとSlackがHTTP 200のまま ok:false とこのエラーを返す
  slackError: null as string | null,
  // 設定するとGeminiがこのHTTPステータスでエラーを返す
  geminiErrorStatus: null as number | null,
  calls: { overview: [] as string[], search: [] as string[], slack: [] as SlackCall[], gemini: 0 },
}

const json = (data: unknown) => ({
  statusCode: 200,
  data: JSON.stringify(data),
  responseOptions: { headers: { "content-type": "application/json" } },
})

function alphavantage(path: string) {
  const params = new URL(path, "https://www.alphavantage.co").searchParams
  switch (params.get("function")) {
    case "OVERVIEW":
      external.calls.overview.push(params.get("symbol") ?? "")
      return json(external.overview)
    case "SYMBOL_SEARCH":
      external.calls.search.push(params.get("keywords") ?? "")
      return json(SYMBOL_SEARCH)
    case "CURRENCY_EXCHANGE_RATE":
      return json({ "Realtime Currency Exchange Rate": { "5. Exchange Rate": String(USDJPY) } })
    default:
      return json(external.fxDaily)
  }
}

/** fetchの要求本文は非同期に読み出す列で届く */
async function readBody(body: unknown): Promise<string> {
  if (!body) return ""
  if (typeof body === "string") return body
  let text = ""
  for await (const chunk of body as AsyncIterable<Uint8Array>) text += Buffer.from(chunk).toString()
  return text
}

/** このファイルのテストで外部APIの代替応答を使う。テストごとに応答と記録を初期状態へ戻す */
export function useExternalApis() {
  const agent = httpMock()
  const route = (
    origin: string,
    prefix: string,
    reply: (path: string, body: string) => ReturnType<typeof json>
  ) =>
    agent
      .get(origin)
      .intercept({ path: (path) => path.startsWith(prefix), method: /.*/ })
      .reply(async ({ path, body }) => reply(path, await readBody(body)))
      .persist()

  route("https://www.alphavantage.co", "/query", alphavantage)
  route("https://api.jquants.com", "/v2/equities/master", () => json({ data: [COMPANY] }))
  route("https://api.jquants.com", "/v2/equities/bars/daily", () => json({ data: external.jpPrices }))
  route("https://api.tiingo.com", "/tiingo/daily/", () => json(external.usPrices))
  route("https://developer.am.mufg.jp", "/fund_information_latest/", () =>
    json({ datasets: [{ fund_name: "テスト投資信託", nav: 10000 }] })
  )
  route("https://generativelanguage.googleapis.com", `/v1/models/${GEMINI_MODEL}:generateContent`, () => {
    external.calls.gemini += 1
    if (external.geminiErrorStatus) {
      return {
        statusCode: external.geminiErrorStatus,
        data: JSON.stringify({ error: { message: "Gemini API Error" } }),
        responseOptions: { headers: { "content-type": "application/json" } },
      }
    }
    return json(
      geminiResponse(CHANGE_REASONS, {
        groundingMetadata: {
          webSearchQueries: ["日経平均 週間 動向"],
          groundingChunks: [{ web: { title: "example.com", uri: "https://example.com/market" } }],
        },
      })
    )
  })
  route("https://slack.com", "/api/", (path, body) => {
    const call = { method: path.replace("/api/", ""), body: JSON.parse(body) }
    external.calls.slack.push(call)
    if (external.slackError) return json({ ok: false, error: external.slackError })
    return json({ ok: true, channel: { id: `D_${call.body.users}` }, ts: "1" })
  })

  beforeEach(() => {
    Object.assign(external, {
      overview: OVERVIEW,
      jpPrices: jquantsBars(JP_PRICE),
      usPrices: tiingoBars(US_PRICE),
      fxDaily: FX_DAILY,
      slackError: null,
      geminiErrorStatus: null,
      calls: { overview: [], search: [], slack: [], gemini: 0 },
    })
    Object.assign(config, {
      JQUANTS_API_KEY: "test",
      ALPHAVANTAGE_API_KEY: "test",
      TIINGO_API_KEY: "test",
      GEMINI_API_KEY: "test",
      SLACK_BOT_TOKEN: "test",
    })
    fetchUsdjpyRate.clear()
    fetchUsdjpyDailyRates.clear()
  })
  afterEach(() => {
    Object.assign(config, {
      JQUANTS_API_KEY: "",
      ALPHAVANTAGE_API_KEY: "",
      TIINGO_API_KEY: "",
      GEMINI_API_KEY: "",
      SLACK_BOT_TOKEN: "",
    })
    authenticateAs("")
  })
}

// 応答の型はテストで検査するので、ここでは任意のJSONとして扱う
// biome-ignore lint/suspicious/noExplicitAny: テストの応答本文
export const body = async (res: Response): Promise<any> => res.json()

/** JSONを送ってAPIを呼ぶ */
export function call(method: string, path: string, json?: unknown) {
  return app.request(path, {
    method,
    ...(json === undefined
      ? {}
      : { body: JSON.stringify(json), headers: { "Content-Type": "application/json" } }),
  })
}

/** 一般利用者を登録してログインし、デフォルト口座のIDを返す */
export async function authUser(username = "testuser", email = "test@example.com") {
  const user = await createUser({ username, email })
  authenticateAs(email)
  const accounts = await body(await call("GET", "/api/v1/accounts/"))
  return { user, accountId: accounts[0].account_id as number }
}

type TransactionData = Record<string, unknown>

/** 取引を登録する。口座を省くとデフォルト口座 */
export async function createTransaction(accountId: number, data: TransactionData) {
  const res = await call("POST", "/api/v1/transactions/", { account_id: accountId, ...data })
  if (res.status !== 200) throw new Error(`取引の登録に失敗しました: ${res.status} ${await res.text()}`)
  return body(res)
}

/** 日本株（8058を100株 @ 3000円、NISA成長投資枠） */
export const setupJapaneseStock = (accountId: number) =>
  createTransaction(accountId, {
    symbol: "8058",
    transaction_type: "buy",
    quantity: "100.0",
    price: "3000.0",
    account_type: "NISA(成長投資枠)",
    fee: "0.0",
    tax: "0.0",
    transaction_date: "2024-01-01T00:00:00",
  })

/** 米国株（AAPLを10株 @ 36054円 / 240.36ドル、NISA成長投資枠） */
export const setupUsStock = (accountId: number) =>
  createTransaction(accountId, {
    symbol: "AAPL",
    transaction_type: "buy",
    quantity: "10.0",
    price: "36054",
    usd_price: "240.36",
    account_type: "NISA(成長投資枠)",
    fee: "0.0",
    tax: "0.0",
    transaction_date: "2024-01-01T00:00:00",
  })

/** 取引の入力（現行テストと同じく数値は文字列で送る） */
export const trade = (
  symbol: string,
  transaction_type: "buy" | "sell",
  quantity: number,
  price: number,
  transaction_date: string,
  account_type = "NISA(成長投資枠)"
) => ({
  symbol,
  transaction_type,
  quantity: String(quantity),
  price: String(price),
  account_type,
  fee: "0.0",
  tax: "0.0",
  transaction_date,
})

/** CSVを口座IDと一緒にアップロードする（取引・配当の取込プレビュー） */
export function uploadCsv(path: string, accountId: number, csv: string | Uint8Array<ArrayBuffer>) {
  const form = new FormData()
  form.append("account_id", String(accountId))
  form.append("file", new File([csv], "import.csv", { type: "text/csv" }))
  return app.request(path, { method: "POST", body: form })
}
