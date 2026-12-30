import { afterEach, beforeEach, expect, it } from "vitest"
import { config } from "../../src/config.ts"
import { classifyFundCurrency } from "../../src/services/classification.ts"
import { mockOpenaiResponses, openaiResponse } from "./openai.ts"

beforeEach(() => {
  config.OPENAI_API_KEY = "test-key"
})
afterEach(() => {
  config.OPENAI_API_KEY = ""
})

it("米国株ファンドがUSDに分類されること", async () => {
  mockOpenaiResponses(200, openaiResponse(JSON.stringify({ currency: "USD" })))

  expect(await classifyFundCurrency("eMAXIS Slim 米国株式(S&P500)")).toBe("USD")
})

it("API呼び出し失敗時にJPYにフォールバックすること", async () => {
  mockOpenaiResponses(400, { error: { message: "API Error" } })

  expect(await classifyFundCurrency("テストファンド")).toBe("JPY")
})

it("APIキー未設定時にJPYを返すこと", async () => {
  config.OPENAI_API_KEY = ""

  expect(await classifyFundCurrency("eMAXIS Slim 米国株式(S&P500)")).toBe("JPY")
})
