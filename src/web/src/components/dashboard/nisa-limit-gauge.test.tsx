import { render, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import type { AccountNisaSummary } from "@/lib/api/types"
import { NisaLimitGauge } from "./nisa-limit-gauge"

const mockSummaries: AccountNisaSummary[] = [
  {
    account_id: 1,
    account_name: "自分",
    nisa_type: "adult",
    year: 2027,
    growth_used: 1_500_000,
    accumulation_used: 500_000,
    growth_limit: 2_400_000,
    accumulation_limit: 1_200_000,
    lifetime_used: 4_500_000,
    lifetime_limit: 18_000_000,
    lifetime_growth_used: 3_000_000,
    lifetime_growth_limit: 12_000_000,
    lifetime_pending_release: 200_000,
    lifetime_growth_pending_release: 150_000,
    warnings: [],
  },
  {
    account_id: 2,
    account_name: "長男",
    nisa_type: "minor",
    year: 2027,
    growth_used: 0,
    accumulation_used: 300_000,
    growth_limit: 0,
    accumulation_limit: 600_000,
    lifetime_used: 600_000,
    lifetime_limit: 6_000_000,
    lifetime_growth_used: 0,
    lifetime_growth_limit: 0,
    lifetime_pending_release: 0,
    lifetime_growth_pending_release: 0,
    warnings: [],
  },
  {
    account_id: 3,
    account_name: "次男",
    nisa_type: "minor",
    year: 2027,
    growth_used: 0,
    accumulation_used: 120_000,
    growth_limit: 0,
    accumulation_limit: 600_000,
    lifetime_used: 120_000,
    lifetime_limit: 6_000_000,
    lifetime_growth_used: 0,
    lifetime_growth_limit: 0,
    lifetime_pending_release: 0,
    lifetime_growth_pending_release: 0,
    warnings: [],
  },
]

describe("NisaLimitGauge", () => {
  it("全口座選択時は成人NISAとこどもNISAの年間・生涯ゲージをすべて並べて表示すること", () => {
    render(<NisaLimitGauge summaries={mockSummaries} selectedAccountId={null} isLoading={false} />)

    expect(screen.getByText("NISA投資枠（2027年・概算・受渡日基準）")).toBeInTheDocument()
    expect(screen.getByText("自分")).toBeInTheDocument()
    expect(screen.getByText("長男")).toBeInTheDocument()
    expect(screen.getByText("次男")).toBeInTheDocument()
    expect(screen.getByText("買付可能目安: ¥1,600,000（うち成長枠 ¥900,000）")).toBeInTheDocument()

    // 成人NISA: 成長投資枠(240万) + つみたて投資枠(120万) + 生涯枠(1800万/うち成長1200万)
    expect(screen.getByText("成長投資枠")).toBeInTheDocument()
    expect(screen.getByText("¥1,500,000 / ¥2,400,000")).toBeInTheDocument()
    expect(screen.getByText("¥500,000 / ¥1,200,000")).toBeInTheDocument()
    expect(screen.getByText("¥4,500,000 / ¥18,000,000")).toBeInTheDocument()
    expect(screen.getByText("¥3,000,000 / ¥12,000,000")).toBeInTheDocument()
    expect(screen.getByText("※ うち ¥200,000 は翌年枠復活予定")).toBeInTheDocument()
    expect(screen.getByText("※ うち ¥150,000 は翌年枠復活予定")).toBeInTheDocument()

    // こどもNISA: つみたて投資枠(60万) + 生涯枠(600万)
    expect(screen.getByText("¥300,000 / ¥600,000")).toBeInTheDocument()
    expect(screen.getByText("¥120,000 / ¥600,000")).toBeInTheDocument()
    expect(screen.getByText("¥600,000 / ¥6,000,000")).toBeInTheDocument()
    expect(screen.getByText("¥120,000 / ¥6,000,000")).toBeInTheDocument()
  })

  it("個別口座（こどもNISA）選択時は該当口座のみ表示し成長投資枠を出さないこと", () => {
    render(<NisaLimitGauge summaries={mockSummaries} selectedAccountId={2} isLoading={false} />)

    expect(screen.getByText("長男")).toBeInTheDocument()
    expect(screen.queryByText("自分")).not.toBeInTheDocument()
    expect(screen.queryByText("次男")).not.toBeInTheDocument()
    expect(screen.queryByText("成長投資枠")).not.toBeInTheDocument()
    expect(screen.queryByText("うち成長投資枠（生涯）")).not.toBeInTheDocument()
    expect(screen.getByText("こどもNISA つみたて投資枠")).toBeInTheDocument()
    expect(screen.getByText("¥300,000 / ¥600,000")).toBeInTheDocument()
    expect(screen.getByText("50.0%")).toBeInTheDocument()
    expect(screen.getByText("残り ¥300,000")).toBeInTheDocument()
    expect(screen.getByText("¥600,000 / ¥6,000,000")).toBeInTheDocument()
    expect(screen.queryByText(/翌年枠復活予定/)).not.toBeInTheDocument()
  })

  it("制度開始前のこどもNISAと警告を表示すること", () => {
    render(
      <NisaLimitGauge
        summaries={[
          {
            ...mockSummaries[1],
            year: 2026,
            growth_limit: 0,
            accumulation_limit: 0,
            lifetime_limit: 0,
            warnings: ["こどもNISA口座に成長投資枠の取引があるため集計から除外しました"],
          },
        ]}
        selectedAccountId={null}
        isLoading={false}
      />
    )

    expect(screen.getByText("制度開始前（こどもNISAは2027年1月開始）")).toBeInTheDocument()
    expect(
      screen.getByText("こどもNISA口座に成長投資枠の取引があるため集計から除外しました")
    ).toBeInTheDocument()
  })

  it("生涯成長枠を使い切った場合はつみたて投資枠の年間残額だけを上限とし、年間超過が別枠を削らないこと", () => {
    render(
      <NisaLimitGauge
        summaries={[
          {
            ...mockSummaries[0],
            growth_used: 0,
            accumulation_used: 0,
            lifetime_used: 12_000_000,
            lifetime_growth_used: 12_000_000,
            lifetime_pending_release: 0,
            lifetime_growth_pending_release: 0,
          },
          {
            ...mockSummaries[0],
            account_id: 9,
            account_name: "超過テスト",
            growth_used: 3_000_000,
            accumulation_used: 0,
            lifetime_used: 3_000_000,
            lifetime_growth_used: 3_000_000,
            lifetime_pending_release: 0,
            lifetime_growth_pending_release: 0,
          },
        ]}
        selectedAccountId={null}
        isLoading={false}
      />
    )

    expect(screen.getAllByText("買付可能目安: ¥1,200,000（うち成長枠 ¥0）")).toHaveLength(2)
  })

  it("データが空配列の場合に空メッセージを表示すること", () => {
    render(<NisaLimitGauge summaries={[]} selectedAccountId={null} isLoading={false} />)

    expect(screen.getByText("表示できる口座がありません")).toBeInTheDocument()
  })
})
