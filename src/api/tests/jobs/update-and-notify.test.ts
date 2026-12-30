/** 週次ジョブ update_and_notify のテスト（現行 tests/jobs/test_update_and_notify.py の移植） */
import { afterAll, beforeEach, expect, it } from "vitest"
import { config } from "../../src/config.ts"
import { updateAndNotifyUser } from "../../src/jobs/update-and-notify.ts"
import { authUser, call, setupJapaneseStock, useExternalApis } from "../api/fixtures.ts"
import { ownerDatabase, resetDatabase } from "../helpers.ts"

const owner = ownerDatabase()
useExternalApis()
beforeEach(() => resetDatabase(owner))
afterAll(() => owner.client.end())

it.each([true, false])("通知を送れたかどうかを利用者の成否にすること（送信 %s）", async (sent) => {
  const { user, accountId } = await authUser()
  await setupJapaneseStock(accountId)
  await call("PUT", "/api/v1/users/me/slack-user-id", { slack_user_id: "U123" })
  if (!sent) config.SLACK_BOT_TOKEN = ""

  expect(await updateAndNotifyUser(user)).toEqual({ succeeded: sent })
})
