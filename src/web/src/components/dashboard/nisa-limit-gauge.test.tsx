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
  },
]

describe("NisaLimitGauge", () => {
  it("全口座選択時は成人NISAとこどもNISAのゲージをすべて並べて表示すること", () => {
    render(<NisaLimitGauge summaries={mockSummaries} selectedAccountId={null} isLoading={false} />)

    expect(screen.getByText("NISA投資枠（2027年・受渡日基準）")).toBeInTheDocument()
    expect(screen.getByText("自分")).toBeInTheDocument()
    expect(screen.getByText("長男")).toBeInTheDocument()
    expect(screen.getByText("次男")).toBeInTheDocument()

    // 成人NISA: 成長投資枠(240万) + つみたて投資枠(120万)
    expect(screen.getByText("成長投資枠")).toBeInTheDocument()
    expect(screen.getByText("¥1,500,000 / ¥2,400,000")).toBeInTheDocument()
    expect(screen.getByText("¥500,000 / ¥1,200,000")).toBeInTheDocument()

    // こどもNISA: つみたて投資枠(60万)のみ
    expect(screen.getByText("¥300,000 / ¥600,000")).toBeInTheDocument()
    expect(screen.getByText("¥120,000 / ¥600,000")).toBeInTheDocument()
  })

  it("個別口座（こどもNISA）選択時は該当口座のみ表示し成長投資枠を出さないこと", () => {
    render(<NisaLimitGauge summaries={mockSummaries} selectedAccountId={2} isLoading={false} />)

    expect(screen.getByText("長男")).toBeInTheDocument()
    expect(screen.queryByText("自分")).not.toBeInTheDocument()
    expect(screen.queryByText("次男")).not.toBeInTheDocument()
    expect(screen.queryByText("成長投資枠")).not.toBeInTheDocument()
    expect(screen.getByText("こどもNISA つみたて投資枠")).toBeInTheDocument()
    expect(screen.getByText("¥300,000 / ¥600,000")).toBeInTheDocument()
    expect(screen.getByText("50.0%")).toBeInTheDocument()
    expect(screen.getByText("残り ¥300,000")).toBeInTheDocument()
  })

  it("データが空配列の場合に空メッセージを表示すること", () => {
    render(<NisaLimitGauge summaries={[]} selectedAccountId={null} isLoading={false} />)

    expect(screen.getByText("表示できる口座がありません")).toBeInTheDocument()
  })
})
