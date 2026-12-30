/**
 * ジョブ共通ランナー
 * - 対象の利用者ごとに処理を実行する。1人の失敗は記録して次の利用者へ進む
 * - 利用者単位の失敗、または銘柄単位の失敗が1件でもあれば終了コード1にする
 * - トランザクションは各ジョブの処理が持つ（外部APIを待つ間にDB接続を占有しないため）
 */
import { pathToFileURL } from "node:url"
import { isNotNull } from "drizzle-orm"
import type { User } from "../auth/user-context.ts"
import { client, db } from "../db/index.ts"
import { users } from "../db/schema.ts"
import { errorMessage, logger } from "../logger.ts"
import { compareText } from "../utils/text.ts"

/** 利用者単位の結果。外部通知の失敗（succeeded）と銘柄単位の失敗を分けて返す */
export type JobActionResult = { succeeded?: boolean; failedSymbols?: string[] }
type UserAction = (user: User) => Promise<JobActionResult>
type JobOptions = { notificationUsersOnly?: boolean }

// サマリログに載せる失敗銘柄の最大数。超えた分は省略件数として記録する
export const MAX_FAILED_SYMBOLS_IN_LOG = 50

/** 全利用者、またはSlack通知先を登録済みの利用者 */
function fetchTargetUsers(notificationUsersOnly: boolean) {
  return db
    .select()
    .from(users)
    .where(notificationUsersOnly ? isNotNull(users.slack_user_id) : undefined)
    .orderBy(users.user_id)
}

/** 対象の利用者全員に action を実行し、利用者単位の失敗数と失敗銘柄を返す */
export async function runForEachUser(
  jobName: string,
  action: UserAction,
  { notificationUsersOnly = false }: JobOptions = {}
) {
  const targets = await fetchTargetUsers(notificationUsersOnly)
  logger.info("ジョブを開始します", { job: jobName, target_users: targets.length })

  let failureCount = 0
  const failedSymbols = new Set<string>()
  for (const user of targets) {
    try {
      const { succeeded = true, failedSymbols: symbols = [] } = await action(user)
      for (const symbol of symbols) failedSymbols.add(symbol)
      if (succeeded) {
        logger.info("ユーザー処理が完了しました", { job: jobName, user_id: user.user_id })
        continue
      }
      failureCount += 1
      logger.error("ユーザー処理が失敗しました", { job: jobName, user_id: user.user_id })
    } catch (error) {
      failureCount += 1
      logger.error("ユーザー処理が失敗しました", {
        job: jobName,
        user_id: user.user_id,
        error: errorMessage(error),
      })
    }
  }

  logSummary(jobName, targets.length, failureCount, failedSymbols)
  return { failureCount, failedSymbols }
}

/** ジョブ末尾のサマリログ。失敗があれば error、無ければ info */
export function logSummary(
  jobName: string,
  targetUsers: number,
  failureCount: number,
  failedSymbols: Set<string>
) {
  const sorted = [...failedSymbols].sort(compareText)
  const hasFailure = failureCount > 0 || sorted.length > 0
  const log = hasFailure ? logger.error : logger.info
  log("summary", {
    action: "job_complete",
    job: jobName,
    target_users: targetUsers,
    user_failures: failureCount,
    failed_symbol_count: sorted.length,
    failed_symbols_omitted: Math.max(0, sorted.length - MAX_FAILED_SYMBOLS_IN_LOG),
    failed_symbols: sorted.slice(0, MAX_FAILED_SYMBOLS_IN_LOG),
  })
}

/** このファイルが `node src/jobs/<job>.ts` で直接起動されたか */
export function isEntryPoint(moduleUrl: string) {
  return process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === moduleUrl
}

/**
 * ジョブのエントリポイント
 * - 失敗があれば終了コード1。process.exit は使わず、ログを書き切ってから終わらせる
 * - 最後にDB接続を閉じる（開いたままだとプロセスが終わらない）
 */
export async function runJob(jobName: string, action: UserAction, options: JobOptions = {}) {
  try {
    const { failureCount, failedSymbols } = await runForEachUser(jobName, action, options)
    if (failureCount > 0 || failedSymbols.size > 0) process.exitCode = 1
  } catch (error) {
    logger.error("ジョブが失敗しました", { job: jobName, error: errorMessage(error) })
    process.exitCode = 1
  } finally {
    await client.end()
  }
}
