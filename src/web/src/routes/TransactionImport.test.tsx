import { render, screen, waitFor } from "@testing-library/react"
import { MemoryRouter } from "react-router"
import { SWRConfig } from "swr"
import { describe, expect, it, vi } from "vitest"
import * as apiClient from "@/lib/api/client"
import TransactionImport from "./TransactionImport"

describe("TransactionImport", () => {
  it("初期状態では口座が未選択であり、ファイル入力とプレビューボタンが無効になっていること", async () => {
    const getAccountsSpy = vi.spyOn(apiClient, "getAccounts").mockResolvedValue([
      {
        account_id: 1,
        user_id: 1,
        name: "自分",
        nisa_type: "adult",
        created_at: "2026-01-01T00:00:00+09:00",
      },
      {
        account_id: 2,
        user_id: 1,
        name: "長男",
        nisa_type: "minor",
        created_at: "2026-01-01T00:00:00+09:00",
      },
    ])

    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <MemoryRouter>
          <TransactionImport />
        </MemoryRouter>
      </SWRConfig>
    )

    await waitFor(() => {
      expect(getAccountsSpy).toHaveBeenCalled()
    })

    const txFileInput = document.getElementById("transaction-csv-file") as HTMLInputElement
    const divFileInput = document.getElementById("dividend-csv-file") as HTMLInputElement
    expect(txFileInput).toBeDisabled()
    expect(divFileInput).toBeDisabled()

    const previewButtons = screen.getAllByRole("button", { name: /プレビューを表示/ })
    for (const button of previewButtons) {
      expect(button).toBeDisabled()
    }
  })
})
