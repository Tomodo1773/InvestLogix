/**
 * 外部APIの代替応答（検証環境と、子プロセスで動かす結合テスト用）
 * ホストごとに応答を返す。null を返した通信は代替応答が無いものとして遮断する
 */
import { addDays, todayJst } from "../utils/datetime.ts"
import { roundHalfEven } from "../utils/number.ts"

/** 上場廃止を想定した銘柄コード。日足が返らない（ジョブの一部失敗を確かめる） */
export const DELISTED_CODE = "9999"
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
    if (code === DELISTED_CODE) return { data: [] }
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
  const ticker = /^\/tiingo\/daily\/([^/]+)\/prices$/.exec(path)?.[1]
  if (!ticker) return null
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

const alphavantage: Handler = (path, query) => {
  if (path !== "/query") return null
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

const mufgFund: Handler = (path) => {
  const isin = /^\/fund_information_latest\/isin_cd\/([^/]+)$/.exec(path)?.[1]
  return isin ? { datasets: [{ fund_name: `検証ファンド${isin}`, nav: 25000 }] } : null
}

const slack: Handler = (path, _, body) => {
  if (path === "/api/chat.postMessage") return { ok: true }
  if (path !== "/api/conversations.open") return null
  // 実在のSlackと同じく、利用者IDの形でないものは見つからない（Uで始まる）
  return String(body?.users ?? "").startsWith("U")
    ? { ok: true, channel: { id: "D_LOCAL" } }
    : { ok: false, error: "user_not_found" }
}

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

/** 代替応答を用意する宛先。https の既定ポートと、アプリが使うメソッドだけを受け付ける */
export const HANDLERS: Record<string, { method: "GET" | "POST"; handle: Handler }> = {
  "api.jquants.com": { method: "GET", handle: jquants },
  "api.tiingo.com": { method: "GET", handle: tiingo },
  "www.alphavantage.co": { method: "GET", handle: alphavantage },
  "developer.am.mufg.jp": { method: "GET", handle: mufgFund },
  "slack.com": { method: "POST", handle: slack },
  "api.openai.com": { method: "POST", handle: openai },
}
