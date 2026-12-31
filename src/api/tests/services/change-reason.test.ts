import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { config } from "../../src/config.ts"
import {
  extractGrounding,
  formatPerformersForPrompt,
  generateChangeReasons,
  parseSections,
  stripCitations,
  trimToMaxChars,
} from "../../src/services/change-reason.ts"
import type { StockWeeklyPerformance } from "../../src/types.ts"
import { geminiResponse, mockGeminiGenerateContent } from "./gemini.ts"

function makePerf(symbol: string, name: string, change_rate: number): StockWeeklyPerformance {
  return { symbol, name, latest_price: 100.0, old_price: 100.0, change_rate }
}

const makeSectionsJson = (market: string, top: string, bottom: string) =>
  JSON.stringify({ market_overview: market, top_commentary: top, bottom_commentary: bottom })

beforeEach(() => {
  config.GEMINI_API_KEY = "test-key"
})
afterEach(() => {
  config.GEMINI_API_KEY = ""
})

describe("trimToMaxChars", () => {
  it("上限以下ならそのまま返す", () => {
    const text = "あ".repeat(300)
    expect(trimToMaxChars(text, 400)).toBe(text)
  })

  it("上限を超えたら … を付けて切り詰める", () => {
    const result = trimToMaxChars("あ".repeat(600), 400)
    expect([...result].length).toBeLessThanOrEqual(400)
    expect(result.endsWith("…")).toBe(true)
  })
})

describe("stripCitations", () => {
  it("括弧で囲まれたMarkdownリンクを取り除く", () => {
    expect(stripCitations("本文 ([diamond.jp](https://diamond.jp/a?x=1)) 続き")).toBe("本文 続き")
  })

  it("裸のURLを取り除く", () => {
    expect(stripCitations("aaa https://example.com/x bbb")).toBe("aaa bbb")
  })
})

describe("parseSections", () => {
  it("JSON応答を3セクションに整形する", () => {
    expect(parseSections(makeSectionsJson("地合いの解説", "上昇の解説", "下落の解説"))).toEqual({
      market_overview: "地合いの解説",
      top_commentary: "上昇の解説",
      bottom_commentary: "下落の解説",
      search_queries: [],
      sources: [],
    })
  })

  it("不正なJSONやフィールド欠損なら null", () => {
    expect(parseSections("not json")).toBeNull()
    expect(parseSections(JSON.stringify({ market_overview: "本文", top_commentary: "上昇" }))).toBeNull()
  })

  it("空のセクションがあれば null", () => {
    expect(parseSections(makeSectionsJson("", "上昇", "下落"))).toBeNull()
  })
})

describe("extractGrounding", () => {
  it("重複・空・非HTTPスキームを除き上限件数で返す", () => {
    const result = extractGrounding({
      webSearchQueries: ["トヨタ 決算", " ", "トヨタ 決算", "任天堂", "q3", "q4", "q5", "q6"],
      groundingChunks: [
        { web: { title: "nikkei.com", uri: "https://nikkei.com/1" } },
        { web: { title: "nikkei.com", uri: "https://nikkei.com/2" } },
        { web: { title: "evil", uri: "javascript:alert(1)" } },
        { web: { uri: "https://kabutan.jp/news/1" } },
        { web: { title: "s3", uri: "https://s3.example.com" } },
        { web: { title: "s4", uri: "https://s4.example.com" } },
        { web: { title: "s5", uri: "https://s5.example.com" } },
        { web: { title: "s6", uri: "https://s6.example.com" } },
        { web: { title: "s7", uri: "https://s7.example.com" } },
      ],
    })

    expect(result.search_queries).toEqual(["トヨタ 決算", "任天堂", "q3", "q4", "q5"])
    expect(result.sources).toEqual([
      { title: "nikkei.com", uri: "https://nikkei.com/1" },
      { title: "kabutan.jp", uri: "https://kabutan.jp/news/1" },
      { title: "s3", uri: "https://s3.example.com" },
      { title: "s4", uri: "https://s4.example.com" },
      { title: "s5", uri: "https://s5.example.com" },
      { title: "s6", uri: "https://s6.example.com" },
    ])
  })
})

describe("formatPerformersForPrompt", () => {
  it("基準日・銘柄名・コード・騰落率を含む", () => {
    const result = formatPerformersForPrompt(
      [makePerf("7203", "トヨタ自動車", 8.42)],
      [makePerf("NVDA", "NVIDIA", -5.12)],
      "2026-12-31"
    )

    for (const expected of [
      "基準日: 2026-12-31",
      "トヨタ自動車",
      "7203",
      "+8.42%",
      "NVIDIA",
      "NVDA",
      "-5.12%",
      "【上昇トップ】",
      "【下落ワースト】",
    ]) {
      expect(result).toContain(expected)
    }
  })
})

describe("generateChangeReasons", () => {
  const top = [makePerf("7203", "トヨタ自動車", 8.42)]
  const bottom = [makePerf("7974", "任天堂", -6.5)]

  it("応答を3セクションと検索根拠に分けて返す", async () => {
    mockGeminiGenerateContent(
      200,
      geminiResponse(
        makeSectionsJson(
          "今週は地合い改善。",
          "トヨタは好決算で買われた。",
          "任天堂はガイダンス下方修正で売られた。"
        ),
        {
          groundingMetadata: {
            webSearchQueries: ["トヨタ自動車 決算 今週"],
            groundingChunks: [{ web: { title: "nikkei.com", uri: "https://nikkei.com/toyota" } }],
          },
        }
      )
    )

    expect(await generateChangeReasons(top, bottom)).toEqual({
      market_overview: "今週は地合い改善。",
      top_commentary: "トヨタは好決算で買われた。",
      bottom_commentary: "任天堂はガイダンス下方修正で売られた。",
      search_queries: ["トヨタ自動車 決算 今週"],
      sources: [{ title: "nikkei.com", uri: "https://nikkei.com/toyota" }],
    })
  })

  it("APIキー未設定なら呼び出さずに null", async () => {
    config.GEMINI_API_KEY = ""
    const fetchSpy = vi.spyOn(globalThis, "fetch")

    expect(await generateChangeReasons(top, bottom)).toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()
    fetchSpy.mockRestore()
  })

  it("API呼び出し失敗時は null", async () => {
    mockGeminiGenerateContent(400, { error: { message: "API Error" } })

    expect(await generateChangeReasons(top, bottom)).toBeNull()
  })

  it("429はリトライし、2回目が成功すれば結果を返す", async () => {
    mockGeminiGenerateContent(429, { error: { message: "Rate limit" } })
    mockGeminiGenerateContent(
      200,
      geminiResponse(makeSectionsJson("地合い回復。", "トヨタ上昇。", "任天堂下落。"), {
        groundingMetadata: {
          webSearchQueries: ["トヨタ 決算"],
        },
      })
    )

    expect(await generateChangeReasons(top, bottom)).toEqual({
      market_overview: "地合い回復。",
      top_commentary: "トヨタ上昇。",
      bottom_commentary: "任天堂下落。",
      search_queries: ["トヨタ 決算"],
      sources: [],
    })
  })

  it("検索根拠が空なら解説を採用せず null", async () => {
    mockGeminiGenerateContent(200, geminiResponse(makeSectionsJson("地合い。", "上昇。", "下落。")))

    expect(await generateChangeReasons(top, bottom)).toBeNull()
  })

  it("通常終了以外の finishReason なら null", async () => {
    mockGeminiGenerateContent(
      200,
      geminiResponse(makeSectionsJson("地合い。", "上昇。", "下落途中"), {
        finishReason: "MAX_TOKENS",
        groundingMetadata: { webSearchQueries: ["トヨタ 決算"] },
      })
    )

    expect(await generateChangeReasons(top, bottom)).toBeNull()
  })
})
