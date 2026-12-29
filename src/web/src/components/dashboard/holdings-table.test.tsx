import { render, screen } from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { MemoryRouter } from "react-router"
import { describe, expect, it } from "vitest"
import { createHolding } from "@/test/factories"
import { HoldingsTable } from "./holdings-table"

function renderTable(holdings = [createHolding()], showAccountBadges = false) {
  return render(
    <MemoryRouter>
      <HoldingsTable holdings={holdings} isLoading={false} showAccountBadges={showAccountBadges} />
    </MemoryRouter>
  )
}

describe("HoldingsTable", () => {
  it("同一口座内の数量を合算して単元ありをアイコンで表示する", () => {
    renderTable([
      createHolding({
        symbol: "8058",
        stock_name: "三菱商事",
        country: "JP",
        security_type: "STOCK",
        account_holdings: [
          { account_id: 1, account_name: "自分", account_type: "NISA(成長投資枠)", quantity: 80 },
          { account_id: 1, account_name: "自分", account_type: "特定", quantity: 20 },
        ],
      }),
    ])

    expect(screen.getByLabelText("単元あり。自分: 100株")).toBeInTheDocument()
  })

  it("別口座の数量は合算せずに単元判定し、全口座表示時は口座バッジを表示する", () => {
    renderTable(
      [
        createHolding({
          symbol: "8058",
          stock_name: "三菱商事",
          country: "JP",
          security_type: "STOCK",
          account_holdings: [
            { account_id: 1, account_name: "自分", account_type: "特定", quantity: 50 },
            { account_id: 2, account_name: "長男", account_type: "ジュニアNISA", quantity: 50 },
          ],
        }),
      ],
      true
    )

    expect(screen.getByLabelText("単元未満。自分: 50株 / 長男: 50株")).toBeInTheDocument()
    expect(screen.getByText("自分")).toBeInTheDocument()
    expect(screen.getByText("長男")).toBeInTheDocument()
  })

  it("単元列で単元ありの日本株を上位に並び替えられる", async () => {
    const user = userEvent.setup()
    renderTable([
      createHolding({
        symbol: "LESS",
        stock_name: "単元未満",
        country: "JP",
        security_type: "STOCK",
        market_value: 300000,
        account_holdings: [{ account_id: 1, account_name: "自分", account_type: "特定", quantity: 99 }],
      }),
      createHolding({
        symbol: "FULL",
        stock_name: "単元あり",
        country: "JP",
        security_type: "STOCK",
        market_value: 200000,
        account_holdings: [
          { account_id: 1, account_name: "自分", account_type: "NISA(成長投資枠)", quantity: 80 },
          { account_id: 1, account_name: "自分", account_type: "特定", quantity: 20 },
        ],
      }),
      createHolding({
        symbol: "AAPL",
        stock_name: "Apple",
        country: "US",
        security_type: "STOCK",
        market_value: 100000,
        account_holdings: [{ account_id: 1, account_name: "自分", account_type: "特定", quantity: 10 }],
      }),
    ])

    await user.click(screen.getByText("単元"))

    const rows = screen.getAllByRole("row").slice(1)
    expect(rows[0]).toHaveTextContent("単元あり")
    expect(rows[1]).toHaveTextContent("単元未満")
    expect(rows[2]).toHaveTextContent("Apple")
  })
})
