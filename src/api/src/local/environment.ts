/**
 * 検証用のDBにつなぐ子プロセスの起動方法。検証環境（cli.ts）と結合テストで共有する
 * 子プロセスは必ず preload.ts を先に読み込み、外部への通信を代替応答か遮断に変える
 */
import { type SpawnSyncReturns, spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { fileURLToPath, pathToFileURL } from "node:url"

export const API_ROOT = fileURLToPath(new URL("../../", import.meta.url))
// 本番と同じ役割分担。所有者（本番はpostgres）がマイグレーションを行い、アプリはRLSを迂回できないロールでつなぐ
export const OWNER_ROLE = "owner"
export const APP_ROLE = "investlogix_app"
export const LOCAL_EMAIL = "local@example.com"
const API_KEYS = [
  "JQUANTS_API_KEY",
  "ALPHAVANTAGE_API_KEY",
  "TIINGO_API_KEY",
  "GEMINI_API_KEY",
  "SLACK_BOT_TOKEN",
]
const PRELOAD = pathToFileURL(fileURLToPath(new URL("./preload.ts", import.meta.url))).href

export type DatabaseTarget = { host: string; port: number; user: string; password: string; database: string }
type Env = Record<string, string>

/** 子プロセスの処理が終わらないときに打ち切るまでの時間 */
const CHILD_TIMEOUT_MS = 120_000

/**
 * 検証環境固有の設定。アプリが読む設定はすべてここで上書きし、本番につながる値を残さない
 * 起動中の環境の情報として保存するのもこの値だけ（親プロセスの環境変数に含まれる秘密を書き出さない）
 */
export function localSettings(target: DatabaseTarget, outbox: string): Env {
  return {
    ENVIRONMENT: "development",
    APP_TARGET: "api",
    DB_HOST: target.host,
    DB_PORT: String(target.port),
    DB_USER: target.user,
    DB_PASSWORD: target.password,
    DB_NAME: target.database,
    CF_ACCESS_TEAM_DOMAIN: "",
    CF_ACCESS_AUD: "",
    DEV_AUTH_EMAIL: LOCAL_EMAIL,
    LOCAL_OUTBOX: outbox,
    ...Object.fromEntries(API_KEYS.map((key) => [key, "local"])),
  }
}

/** 子プロセスに渡す環境変数。PATH などは引き継ぎ、プロキシ設定は外し、検証環境の設定で上書きする */
export function childEnvironment(settings: Env): Env {
  const inherited = Object.entries(process.env).filter(
    (entry): entry is [string, string] => entry[1] !== undefined && !entry[0].toLowerCase().endsWith("_proxy")
  )
  return { ...Object.fromEntries(inherited), ...settings }
}

/** 代替応答を入れてから、API配下のスクリプトを本番と同じ入口で起動するコマンド */
export function nodeCommand(script: string, ...args: string[]): [string, string[]] {
  return [process.execPath, ["--import", PRELOAD, script, ...args]]
}

/** 定時ジョブのスクリプト（Cloud Run Jobs と同じ入口） */
export const jobScript = (name: string) => `src/jobs/${name.replaceAll("_", "-")}.ts`

/**
 * 子プロセスを最後まで動かす。cwd は API 直下に固定する
 * 終わらなければ timeoutMs で打ち切る（戻り値の signal が入る）
 */
export function runNode(
  settings: Env,
  [script, ...args]: string[],
  timeoutMs = CHILD_TIMEOUT_MS
): SpawnSyncReturns<string> {
  const [command, commandArgs] = nodeCommand(script, ...args)
  return spawnSync(command, commandArgs, {
    env: childEnvironment(settings),
    cwd: API_ROOT,
    encoding: "utf8",
    timeout: timeoutMs,
  })
}

type OutboxEntry = { method: string; to: string; blocked: boolean; body?: Record<string, unknown> }

export function readOutbox(outbox: string): OutboxEntry[] {
  if (!existsSync(outbox)) return []
  return readFileSync(outbox, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as OutboxEntry)
}

export const blockedRequests = (outbox: string) =>
  readOutbox(outbox)
    .filter((entry) => entry.blocked)
    .map((entry) => entry.to)
