/**
 * 週次ジョブ: Slack通知先を登録済みの全利用者について、ポートフォリオ更新・履歴保存・通知を実行する
 * Cloud Run Jobs から `node src/api/src/jobs/update-and-notify.ts` で起動する
 */
import type { User } from "../auth/user-context.ts"
import { updateAndNotify } from "../services/portfolio-service.ts"
import { type JobActionResult, runJob } from "./runner.ts"

export async function updateAndNotifyUser(user: User): Promise<JobActionResult> {
  // 変動理由の生成（OpenAI）を待つ前に、updateAndNotify がトランザクションを閉じて接続を手放す
  const { notification_sent, failed_symbols } = await updateAndNotify(user.user_id)
  return { succeeded: notification_sent, failedSymbols: failed_symbols }
}

if (import.meta.main) {
  await runJob("update_and_notify", updateAndNotifyUser, { notificationUsersOnly: true })
}
