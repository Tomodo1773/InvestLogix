import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { config } from "../../src/config.ts"
import { getPrices } from "../../src/services/jquants.ts"
import { httpMock } from "../helpers.ts"

const barsDaily = () =>
  httpMock()
    .get("https://api.jquants.com")
    .intercept({ path: (path) => path.startsWith("/v2/equities/bars/daily") })

describe("J-Quants 429 リトライ", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    config.JQUANTS_API_KEY = "test"
  })

  afterEach(() => {
    vi.useRealTimers()
    config.JQUANTS_API_KEY = ""
  })

  it("429のあとリトライで200が返ればデータを返す", async () => {
    barsDaily().reply(429, { message: "Rate limit exceeded." })
    barsDaily().reply(200, { data: [{ Date: "2026-12-30", AdjC: 3000 }] })

    const promise = getPrices("7203", "2026-12-20")
    await vi.runAllTimersAsync()

    expect(await promise).toEqual([{ Date: "2026-12-30", AdjC: 3000 }])
  })

  it("リトライ上限を超えて429が続いたら失敗する", async () => {
    for (let i = 0; i < 4; i++) {
      barsDaily().reply(429, { message: "Rate limit exceeded." })
    }

    const assertion = expect(getPrices("7203", "2026-12-20")).rejects.toThrow("API request failed: 429")
    await vi.runAllTimersAsync()
    await assertion
  })
})
