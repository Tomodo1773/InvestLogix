import { expect, it } from "vitest"
import { fetchUsdjpyDailyRates } from "../../src/services/alphavantage.ts"
import { httpMock } from "../helpers.ts"

const fxDaily = () =>
  httpMock()
    .get("https://www.alphavantage.co")
    .intercept({ path: (path) => path.startsWith("/query?") && path.includes("function=FX_DAILY") })

it("日次為替取得の失敗結果はキャッシュしない", async () => {
  fetchUsdjpyDailyRates.clear()
  fxDaily().reply(200, {})
  fxDaily().reply(200, { "Time Series FX (Daily)": { "2024-01-30": { "4. close": "150.25" } } })

  await expect(fetchUsdjpyDailyRates()).rejects.toThrow()

  const rates = await fetchUsdjpyDailyRates()

  expect(rates).toEqual(new Map([["2024-01-30", 150.25]]))
})
