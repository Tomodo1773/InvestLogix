/**
 * 外部APIの代替応答（検証環境と、子プロセスで動かす結合テスト用）
 * ホストごとに応答を返す。null を返した通信は代替応答が無いものとして遮断する
 */
import { addDays, todayJst } from "../utils/datetime.ts"
import { roundHalfEven } from "../utils/number.ts"

export const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"])
const USDJPY = "150.0"
const CHANGE_REASONS =
  "===市場概況===\n代替の市場概況。\n===上昇解説===\n代替の上昇解説。\n===下落解説===\n代替の下落解説。"

type Handler = (path: string, query: URLSearchParams, body: Record<string, unknown> | null) => unknown

/** 直近2週間の平日の終値（古い順）。銘柄ごとに値と上げ下げの向きが決まる */
export function dailyCloses(symbol: string): [date: string, close: number][] {
  const seed = [...symbol.toUpperCase()].reduce((sum, ch) => sum + ch.charCodeAt(0), 0)
  const base = 1000 + (seed % 3000)
  const step = seed % 2 ? 0.01 : -0.01
  const weekdays = Array.from({ length: 15 }, (_, i) => addDays(todayJst(), i - 14)).filter((day) => {
    const weekday = new Date(`${day}T00:00:00Z`).getUTCDay()
    return weekday !== 0 && weekday !== 6
  })
  return weekdays.map((day, i) => [day, roundHalfEven(base * (1 + step * i), 2)])
}

const jquants: Handler = (path, query) => {
  const code = query.get("code") ?? ""
  if (path === "/v2/equities/master") {
    return {
      data: [
        {
          Date: todayJst(),
          Code: `${code}0`,
          CoName: `検証銘柄${code}`,
          CoNameEn: `Local ${code}`,
          S17: "13",
          S17Nm: "商社・卸売",
          S33: "6050",
          S33Nm: "卸売業",
          ScaleCat: "-",
          Mkt: "0111",
          MktNm: "プライム",
          Mrgn: "1",
          MrgnNm: "信用",
          ProdCat: "011",
        },
      ],
    }
  }
  if (path === "/v2/equities/bars/daily") {
    return {
      data: dailyCloses(code).map(([date, close]) => ({
        Date: date,
        Code: code,
        O: close,
        H: close,
        L: close,
        C: close,
        AdjO: close,
        AdjH: close,
        AdjL: close,
        AdjC: close,
        Vo: 1000,
        AdjVo: 1000,
      })),
    }
  }
  return null
}

const tiingo: Handler = (path) => {
  // /tiingo/daily/<ticker>/prices
  const ticker = path.split("/")[3] ?? ""
  return dailyCloses(ticker).map(([day, close]) => {
    const usd = roundHalfEven(close / 10, 2)
    return {
      date: `${day}T00:00:00.000Z`,
      adjOpen: usd,
      adjHigh: usd,
      adjLow: usd,
      adjClose: usd,
      adjVolume: 1000,
    }
  })
}

const alphavantage: Handler = (_, query) => {
  const symbol = query.get("symbol") ?? ""
  switch (query.get("function")) {
    case "OVERVIEW":
      return {
        Symbol: symbol,
        Name: `Local ${symbol}`,
        Exchange: "NASDAQ",
        Sector: "Technology",
        Industry: "Software",
      }
    case "CURRENCY_EXCHANGE_RATE":
      return { "Realtime Currency Exchange Rate": { "5. Exchange Rate": USDJPY } }
    case "FX_DAILY":
      return {
        "Time Series FX (Daily)": Object.fromEntries(
          Array.from({ length: 1500 }, (_, i) => [addDays(todayJst(), -i), { "4. close": USDJPY }])
        ),
      }
    default:
      return null
  }
}

const mufgFund: Handler = (path) => ({
  datasets: [{ fund_name: `検証ファンド${path.slice(path.lastIndexOf("/") + 1)}`, nav: 25000 }],
})

const slack: Handler = (path) =>
  ({
    "/api/conversations.open": { ok: true, channel: { id: "D_LOCAL" } },
    "/api/chat.postMessage": { ok: true },
  })[path] ?? null

const openai: Handler = (path, _, body) => {
  if (path !== "/v1/responses" || !body) return null
  // 出力形式（text.format）の指定があるのは投資信託の通貨判定だけ
  const text = "text" in body ? JSON.stringify({ currency: "USD" }) : CHANGE_REASONS
  return {
    id: "resp_local",
    object: "response",
    created_at: 0,
    model: body.model,
    status: "completed",
    output: [
      {
        type: "message",
        id: "msg_local",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text, annotations: [] }],
      },
    ],
    parallel_tool_calls: false,
    tool_choice: "auto",
    tools: [],
  }
}

export const HANDLERS: Record<string, Handler> = {
  "api.jquants.com": jquants,
  "api.tiingo.com": tiingo,
  "www.alphavantage.co": alphavantage,
  "developer.am.mufg.jp": mufgFund,
  "slack.com": slack,
  "api.openai.com": openai,
}
