import { render, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { createHolding } from "@/test/factories"
import { HoldingSummarySection } from "./HoldingSummarySection"

describe("HoldingSummarySection", () => {
  it("総保有数と口座ごと・預かり区分ごとの保有数を表示する", () => {
    const holding = createHolding({
      quantity: 150,
      account_holdings: [
        { account_id: 1, account_name: "自分", account_type: "NISA(成長投資枠)", quantity: 80 },
        { account_id: 1, account_name: "自分", account_type: "特定", quantity: 20 },
        { account_id: 2, account_name: "長男", account_type: "ジュニアNISA", quantity: 50 },
      ],
    })

    render(<HoldingSummarySection holding={holding} isLoading={false} />)

    expect(screen.getByText("口座別保有数")).toBeInTheDocument()
    expect(screen.getByText("150株")).toBeInTheDocument()
    expect(screen.getByText("自分")).toBeInTheDocument()
    expect(screen.getByText("長男")).toBeInTheDocument()
    expect(screen.getByText("NISA(成長投資枠)")).toBeInTheDocument()
    expect(screen.getByText("80株")).toBeInTheDocument()
    expect(screen.getByText("特定")).toBeInTheDocument()
    expect(screen.getByText("20株")).toBeInTheDocument()
    expect(screen.getByText("ジュニアNISA")).toBeInTheDocument()
    expect(screen.getByText("50株")).toBeInTheDocument()
  })

  it("口座別保有数がない場合は空状態を表示する", () => {
    render(<HoldingSummarySection holding={createHolding()} isLoading={false} />)

    expect(screen.getByText("口座別の保有情報がありません")).toBeInTheDocument()
  })
})
