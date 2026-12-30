import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { config } from "../../src/config.ts"
import {
  formatPerformersForPrompt,
  generateChangeReasons,
  parseSections,
  stripCitations,
  trimToMaxChars,
} from "../../src/services/change-reason.ts"
import type { StockWeeklyPerformance } from "../../src/types.ts"
import { mockOpenaiResponses, openaiResponse } from "./openai.ts"

function makePerf(symbol: string, name: string, change_rate: number): StockWeeklyPerformance {
  return { symbol, name, latest_price: 100.0, old_price: 100.0, change_rate }
}

const makeMarkerText = (market: string, top: string, bottom: string) =>
  `===市場概況===\n${market}\n\n===上昇解説===\n${top}\n\n===下落解説===\n${bottom}\n`

beforeEach(() => {
  config.OPENAI_API_KEY = "test-key"
})
afterEach(() => {
  config.OPENAI_API_KEY = ""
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
  it("3セクションに分解する", () => {
    expect(parseSections(makeMarkerText("地合いの解説", "上昇の解説", "下落の解説"))).toEqual({
      market_overview: "地合いの解説",
      top_commentary: "上昇の解説",
      bottom_commentary: "下落の解説",
    })
  })

  it("マーカーが欠けていれば null", () => {
    expect(parseSections("===市場概況===\n本文\n===上昇解説===\n上昇")).toBeNull()
  })

  it("空のセクションがあれば null", () => {
    expect(parseSections(makeMarkerText("", "上昇", "下落"))).toBeNull()
  })
})

describe("formatPerformersForPrompt", () => {
  it("銘柄名・コード・騰落率を含む", () => {
    const result = formatPerformersForPrompt(
      [makePerf("7203", "トヨタ自動車", 8.42)],
      [makePerf("NVDA", "NVIDIA", -5.12)]
    )

    for (const expected of [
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

  it("応答を3セクションに分けて返す", async () => {
    mockOpenaiResponses(
      200,
      openaiResponse(
        makeMarkerText(
          "今週は地合い改善。",
          "トヨタは好決算で買われた。",
          "任天堂はガイダンス下方修正で売られた。"
        )
      )
    )

    expect(await generateChangeReasons(top, bottom)).toEqual({
      market_overview: "今週は地合い改善。",
      top_commentary: "トヨタは好決算で買われた。",
      bottom_commentary: "任天堂はガイダンス下方修正で売られた。",
    })
  })

  it("APIキー未設定なら呼び出さずに null", async () => {
    config.OPENAI_API_KEY = ""
    const fetchSpy = vi.spyOn(globalThis, "fetch")

    expect(await generateChangeReasons(top, bottom)).toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()
    fetchSpy.mockRestore()
  })

  it("API呼び出し失敗時は null", async () => {
    mockOpenaiResponses(400, { error: { message: "API Error" } })

    expect(await generateChangeReasons(top, bottom)).toBeNull()
  })
})
