/** 日次ジョブ recalc_holdings のテスト（現行 tests/jobs/test_recalc_holdings.py の移植） */
import { afterAll, beforeEach, expect, it } from "vitest"
import { db } from "../../src/db/index.ts"
import { recalcHoldings } from "../../src/jobs/recalc-holdings.ts"
import { getRecentPrices } from "../../src/services/price-history-repo.ts"
import { authUser, external, setupJapaneseStock, useExternalApis } from "../api/fixtures.ts"
import { ownerDatabase, resetDatabase } from "../helpers.ts"

const owner = ownerDatabase()
useExternalApis()
beforeEach(() => resetDatabase(owner))
afterAll(() => owner.client.end())

it("保有銘柄の price_history に複数日の株価を入れること", async () => {
  const { user, accountId } = await authUser()
  await setupJapaneseStock(accountId)
  await owner.client.unsafe("DELETE FROM price_history")

  const result = await recalcHoldings(user)

  expect(result).toEqual({ failedSymbols: [] })
  // 外部APIの代替応答は7日分
  expect(await getRecentPrices(db, "8058", 30)).toHaveLength(7)
})

it("外部APIで失敗した銘柄を失敗銘柄に含めること", async () => {
  const { user, accountId } = await authUser()
  await setupJapaneseStock(accountId)
  // 終値の欠けた応答は保存せずに例外にする
  external.jpPrices = [{ Date: "2024-01-01" }] as typeof external.jpPrices

  const result = await recalcHoldings(user)

  expect(result.failedSymbols).toContain("8058")
})
