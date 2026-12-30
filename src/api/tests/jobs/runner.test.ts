/** ジョブランナーのサマリログのテスト（現行 tests/jobs/test_runner.py の移植） */
import { afterEach, expect, it, vi } from "vitest"
import { logSummary, MAX_FAILED_SYMBOLS_IN_LOG } from "../../src/jobs/runner.ts"
import { logger } from "../../src/logger.ts"

afterEach(() => vi.restoreAllMocks())

const spyLogs = () => ({ info: vi.spyOn(logger, "info"), error: vi.spyOn(logger, "error") })

it.each([
  [0, [], "info"],
  [1, [], "error"],
  [0, ["AAPL"], "error"],
  [2, ["AAPL", "MSFT"], "error"],
] as const)("失敗の有無で info と error を切り替えること（利用者 %i 件・銘柄 %j）", (failures, symbols, level) => {
  const logs = spyLogs()

  logSummary("test_job", 1, failures, new Set(symbols))

  expect(logs[level]).toHaveBeenCalledOnce()
  expect(logs[level === "info" ? "error" : "info"]).not.toHaveBeenCalled()
})

it("失敗銘柄を並べて出すこと", () => {
  const logs = spyLogs()

  logSummary("test_job", 2, 0, new Set(["MSFT", "AAPL"]))

  expect(logs.error.mock.calls[0][1]).toMatchObject({
    failed_symbols: ["AAPL", "MSFT"],
    failed_symbols_omitted: 0,
  })
})

it("失敗銘柄が上限を超えたら切り詰めて省略件数を添えること", () => {
  const logs = spyLogs()
  const failed = Array.from(
    { length: MAX_FAILED_SYMBOLS_IN_LOG + 10 },
    (_, i) => `SYM${String(i).padStart(3, "0")}`
  )

  logSummary("test_job", 1, 0, new Set(failed))

  const fields = logs.error.mock.calls[0][1] as { failed_symbols: string[]; failed_symbols_omitted: number }
  expect(fields.failed_symbols).toHaveLength(MAX_FAILED_SYMBOLS_IN_LOG)
  expect(fields.failed_symbols_omitted).toBe(10)
  expect(fields).toMatchObject({ failed_symbol_count: MAX_FAILED_SYMBOLS_IN_LOG + 10 })
})
