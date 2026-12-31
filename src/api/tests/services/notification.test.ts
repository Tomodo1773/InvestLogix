/** 週次レポートのBlock Kit組み立てのテスト */
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { ChangeReasonSections } from "../../src/services/change-reason.ts"
import {
  AI_UNAVAILABLE_NOTICE,
  buildWeeklyReportBlocks,
  EMOJI_DOWN,
  EMOJI_UP,
  fallbackText,
  HEADER_EMOJI_DOWN,
  HEADER_EMOJI_UP,
  type WeeklyPortfolioSummary,
} from "../../src/services/notification.ts"
import type { StockWeeklyPerformance } from "../../src/types.ts"

// biome-ignore lint/suspicious/noExplicitAny: Block Kit のJSONを自由にたどる
type Block = any

function makePerf(symbol: string, name: string, change_rate: number): StockWeeklyPerformance {
  return { symbol, name, latest_price: 100.0, old_price: 100.0, change_rate }
}

function portfolioData(overrides: Partial<WeeklyPortfolioSummary> = {}): WeeklyPortfolioSummary {
  return {
    total_cost: 5_000_000,
    total_market_value: 5_432_100,
    total_pl: 432_100,
    total_pl_percentage: 8.64,
    total_realized_pl: 12_000,
    total_dividend: 34_500,
    weekly_change: 123_456,
    previous_date: "2026-08-12T00:00:00+09:00",
    ...overrides,
  }
}

const sections: ChangeReasonSections = {
  market_overview: "今週の地合いはこう。",
  top_commentary: "上げた理由はこう。",
  bottom_commentary: "下げた理由はこう。",
  search_queries: [],
  sources: [],
}
const topPerformers = [makePerf("7203", "トヨタ自動車", 5.2), makePerf("6758", "ソニーグループ", 3.81)]
const bottomPerformers = [makePerf("9984", "ソフトバンクグループ", -4.12)]

const blocksOfType = (blocks: Block[], type: string) => blocks.filter((block) => block.type === type)
const tables = (blocks: Block[]) => blocksOfType(blocks, "table")

// 対象期間の表示は当日を基準にするため、テスト中は日付を固定する
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(new Date("2026-08-19T12:00:00+09:00"))
})
afterEach(() => vi.useRealTimers())

it("サマリは項目名と値の対の表になること", () => {
  const blocks = buildWeeklyReportBlocks(portfolioData(), topPerformers, bottomPerformers, sections)

  const summary = tables(blocks)[0]

  expect(summary.column_settings).toEqual([{ align: "left" }, { align: "right" }])
  expect(summary.rows.map((row: Block[]) => row.map((cell) => cell.text))).toEqual([
    ["時価総額", "5,432,100円"],
    ["取得価格", "5,000,000円"],
    ["総損益", "+432,100円 (+8.64%)"],
    ["実現損益", "+12,000円"],
    ["配当総額", "34,500円"],
  ])
})

it("口座別内訳があればサマリの下に表で出し、無ければ出さないこと", () => {
  const withoutAccounts = buildWeeklyReportBlocks(portfolioData(), topPerformers, bottomPerformers, sections)
  expect(JSON.stringify(withoutAccounts)).not.toContain("口座別内訳")

  const withAccounts = buildWeeklyReportBlocks(
    portfolioData({
      account_summaries: [
        {
          account_name: "自分",
          total_market_value: 4_000_000,
          total_pl: 300_000,
          weekly_change: 100_000,
        },
        {
          account_name: "長男",
          total_market_value: 1_432_100,
          total_pl: 132_100,
          weekly_change: null,
        },
      ],
    }),
    topPerformers,
    bottomPerformers,
    sections
  )
  const breakdown = tables(withAccounts)[1]
  expect(breakdown.column_settings[0]).toEqual({ align: "left", is_wrapped: true })
  expect(breakdown.rows.map((row: Block[]) => row.map((cell) => cell.text))).toEqual([
    ["口座", "時価総額", "総損益", "前週比"],
    ["自分", "4,000,000円", "+300,000円", "+100,000円"],
    ["長男", "1,432,100円", "+132,100円", "-"],
  ])

  const older: Block[] = buildWeeklyReportBlocks(
    portfolioData({
      previous_date: "2026-07-01T00:00:00+09:00",
      account_summaries: [
        {
          account_name: "自分",
          total_market_value: 4_000_000,
          total_pl: 300_000,
          weekly_change: 100_000,
        },
      ],
    }),
    topPerformers,
    bottomPerformers,
    sections
  )
  expect(older[2].text.text).toContain("前回比")
  expect(tables(older)[1].rows[0][3].text).toBe("前回比")
})

it("ランキングは銘柄に順位を付け、騰落率を色分けすること", () => {
  const blocks = buildWeeklyReportBlocks(portfolioData(), topPerformers, bottomPerformers, sections)

  const [topTable, bottomTable] = tables(blocks).slice(1, 3)

  expect(topTable.rows[0].map((cell: Block) => cell.text)).toEqual(["銘柄", "騰落率"])

  const [nameCell, rateCell] = topTable.rows[1]
  expect(nameCell.text).toBe("1. トヨタ自動車 (7203)")
  expect(rateCell.elements[0].elements).toEqual([
    { type: "emoji", name: EMOJI_UP },
    { type: "text", text: " +5.20%" },
  ])
  expect(topTable.rows[2][0].text).toBe("2. ソニーグループ (6758)")

  const [lossNameCell, lossRateCell] = bottomTable.rows[1]
  expect(lossNameCell.text).toBe("1. ソフトバンクグループ (9984)")
  expect(lossRateCell.elements[0].elements).toEqual([
    { type: "emoji", name: EMOJI_DOWN },
    { type: "text", text: " -4.12%" },
  ])
})

it.each([
  [123_456, HEADER_EMOJI_UP, "+123,456円"],
  [-98_765, HEADER_EMOJI_DOWN, "-98,765円"],
])("ヘッダーと前週比は騰落の方向に従うこと（%d）", (weeklyChange, expectedEmoji, expectedAmount) => {
  const blocks: Block[] = buildWeeklyReportBlocks(
    portfolioData({ weekly_change: weeklyChange }),
    topPerformers,
    bottomPerformers,
    sections
  )

  expect(blocks[0].text.text).toBe(`${expectedEmoji} InvestLogix 週次レポート`)
  expect(blocks[1].elements[0].text).toBe("2026/08/12 → 08/19")
  expect(blocks[2].text.text).toContain(expectedAmount)
})

it("前週の履歴が無ければ前週比を出さず、当日時点と表示すること", () => {
  const blocks: Block[] = buildWeeklyReportBlocks(
    portfolioData({ weekly_change: null, previous_date: null }),
    topPerformers,
    bottomPerformers,
    sections
  )

  expect(blocks[2].text?.text ?? "").not.toContain("前週比")
  expect(blocks[1].elements[0].text.endsWith("時点")).toBe(true)
})

it("AI解説の生成に失敗したら、解説の代わりにその旨を表示すること", () => {
  const blocks = buildWeeklyReportBlocks(portfolioData(), topPerformers, bottomPerformers, null)

  const notices = blocksOfType(blocks, "context")
    .flatMap((block) => block.elements)
    .filter((element: Block) => element.text === AI_UNAVAILABLE_NOTICE)
    .map((element: Block) => element.text)
  expect(notices).toEqual([AI_UNAVAILABLE_NOTICE])
})

it("ランキングが空なら、その旨のメッセージにすること", () => {
  const blocks = buildWeeklyReportBlocks(portfolioData(), [], bottomPerformers, sections)

  expect(blocks).toContainEqual({ type: "section", text: { type: "mrkdwn", text: "データなし" } })
})

it("通知の代替テキストに前週比・前回比を載せること", () => {
  expect(fallbackText(123_456)).toBe(`${HEADER_EMOJI_UP} InvestLogix 週次レポート ｜ 前週比 +123,456円`)
  expect(fallbackText(123_456, "前回比")).toBe(
    `${HEADER_EMOJI_UP} InvestLogix 週次レポート ｜ 前回比 +123,456円`
  )
  expect(fallbackText(null)).toBe(":bar_chart: InvestLogix 週次レポート")
})

it("検索根拠があるときだけ末尾に小さいフッターを添えること", () => {
  const withoutGrounding = buildWeeklyReportBlocks(portfolioData(), topPerformers, bottomPerformers, sections)
  expect(blocksOfType(withoutGrounding, "context")).toHaveLength(1)

  const withGrounding = buildWeeklyReportBlocks(portfolioData(), topPerformers, bottomPerformers, {
    ...sections,
    search_queries: ["トヨタ 決算"],
    sources: [{ title: "nikkei.com", uri: "https://nikkei.com/article" }],
  })
  const contexts = blocksOfType(withGrounding, "context")
  expect(contexts).toHaveLength(2)
  const footerText: string = contexts[1].elements[0].text
  expect(footerText).toContain(
    "<https://www.google.com/search?q=%E3%83%88%E3%83%A8%E3%82%BF%20%E6%B1%BA%E7%AE%97|トヨタ 決算>"
  )
  expect(footerText).toContain("<https://nikkei.com/article|nikkei.com>")
})

it("長大な検索クエリやリダイレクトURLでもフッターがSlackの3,000文字上限を超えないこと", () => {
  const longQuery = "日本株と米国株の週間騰落率ランキング変動要因分析".repeat(6)
  const longUri = `https://vertexaisearch.cloud.google.com/grounding-api-redirect/${"a".repeat(600)}`
  const blocks = buildWeeklyReportBlocks(portfolioData(), topPerformers, bottomPerformers, {
    ...sections,
    search_queries: Array.from({ length: 5 }, (_, i) => `${longQuery}${i}`),
    sources: Array.from({ length: 6 }, (_, i) => ({ title: `site${i}.example.com`, uri: `${longUri}${i}` })),
  })

  const footerText: string = blocksOfType(blocks, "context")[1].elements[0].text
  expect(footerText.length).toBeLessThanOrEqual(3000)
})
