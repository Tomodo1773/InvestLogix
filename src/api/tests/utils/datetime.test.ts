import { describe, expect, it } from "vitest"
import { toJstIso } from "../../src/utils/datetime.ts"

describe("toJstIso", () => {
  it("UTCの時刻をJSTへ変え、マイクロ秒を残す", () => {
    expect(toJstIso("2026-12-30 15:30:00.123456+00")).toBe("2026-12-31T00:30:00.123456+09:00")
  })

  it("JSTの時刻はそのまま、秒未満が無ければ付けない", () => {
    expect(toJstIso("2026-12-30 09:00:00+09")).toBe("2026-12-30T09:00:00+09:00")
  })
})
