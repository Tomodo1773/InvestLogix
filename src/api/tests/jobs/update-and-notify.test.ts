/** 週次ジョブ update_and_notify のテスト（現行 tests/jobs/test_update_and_notify.py の移植） */
import { eq } from "drizzle-orm"
import { afterAll, beforeEach, expect, it } from "vitest"
import { config } from "../../src/config.ts"
import { priceHistory } from "../../src/db/schema.ts"
import { updateAndNotifyUser } from "../../src/jobs/update-and-notify.ts"
import { authUser, call, external, setupJapaneseStock, useExternalApis } from "../api/fixtures.ts"
import { ownerDatabase, resetDatabase } from "../helpers.ts"

const owner = ownerDatabase()
useExternalApis()
beforeEach(() => resetDatabase(owner))
afterAll(() => owner.client.end())

async function setupNotificationUser() {
  const { user, accountId } = await authUser()
  await setupJapaneseStock(accountId)
  await call("PUT", "/api/v1/users/me/slack-user-id", { slack_user_id: "U123" })
  return user
}

it.each([true, false])("通知を送れたかどうかを利用者の成否にすること（送信 %s）", async (sent) => {
  const user = await setupNotificationUser()
  if (!sent) config.SLACK_BOT_TOKEN = ""

  expect(await updateAndNotifyUser(user)).toEqual({ succeeded: sent, failedSymbols: [] })
})

it("SlackがHTTP 200でも ok:false なら失敗にすること", async () => {
  const user = await setupNotificationUser()
  external.slackError = "channel_not_found"

  expect(await updateAndNotifyUser(user)).toEqual({ succeeded: false, failedSymbols: [] })
  expect(external.calls.slack.map((c) => c.method)).toEqual(["conversations.open"])
})

it("現在値を取れなかった銘柄を返し、通知できても週次ジョブの失敗として数えさせること", async () => {
  const user = await setupNotificationUser()
  await owner.db.delete(priceHistory).where(eq(priceHistory.symbol, "8058"))

  expect(await updateAndNotifyUser(user)).toEqual({ succeeded: true, failedSymbols: ["8058"] })
})
