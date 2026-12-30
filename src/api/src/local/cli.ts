/**
 * 鍵なしで画面・API・MCPを起動し、手元で確かめるためのコマンド（docs/adr/0005-offline-verification.md）
 * - `node src/local/cli.ts dev [--built]`: 使い捨てのDBを作り、検証用データを入れて起動する。止めるとデータも消える
 * - `node src/local/cli.ts job <recalc_holdings|update_and_notify>`: 起動中のDBに対して定時ジョブを実行する
 * - `node src/local/cli.ts verify`: PR前の一括検証
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { connect } from "node:net"
import { join } from "node:path"
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql"
import postgres from "postgres"
import {
  API_ROOT,
  APP_ROLE,
  blockedRequests,
  childEnvironment,
  type DatabaseTarget,
  jobScript,
  LOCAL_EMAIL,
  localSettings,
  nodeCommand,
  OWNER_ROLE,
  runNode,
} from "./environment.ts"
import { LOOPBACK_HOSTS } from "./fakes.ts"

// Windows では localhost が IPv6 に解決され、コンテナへの接続待ちで止まるため先に固定する
process.env.TC_HOST ??= "127.0.0.1"
const { PostgreSqlContainer } = await import("@testcontainers/postgresql")

const ROOT = join(API_ROOT, "../..")
const WEB_ROOT = join(API_ROOT, "../web")
const WORK_DIR = join(API_ROOT, ".local")
const OUTBOX = join(WORK_DIR, "outbox.jsonl")
const STATE = join(WORK_DIR, "environment.json")
const DB_NAME = "investlogix"
const [WEB_PORT, API_PORT, MCP_PORT] = [5180, 8010, 8011]
const url = (port: number) => `http://127.0.0.1:${port}`
const STARTUP_TIMEOUT_MS = 60_000
const JOBS = ["recalc_holdings", "update_and_notify"]
const JOB_TIMEOUT_MS = 600_000
type Settings = Record<string, string>

/** 検証環境を止める理由。process.exit で片付けを飛ばさないよう例外にして、共通の終了処理へ集める */
class LocalError extends Error {}
const fail = (message: string): never => {
  throw new LocalError(message)
}

const isListening = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = connect(port, "127.0.0.1")
    socket.once("connect", () => {
      socket.destroy()
      resolve(true)
    })
    socket.once("error", () => resolve(false))
  })

/** 別のAPIが動いていると、検証用の取引をそちらへ書き込んでしまうため、先に確かめる */
async function ensurePortsAreFree() {
  for (const port of [WEB_PORT, API_PORT, MCP_PORT]) {
    if (await isListening(port)) fail(`ポート ${port} が使用中です。起動中の検証環境などを止めてください`)
  }
}

function runNodeOrFail(settings: Settings, ...args: string[]) {
  const result = runNode(settings, args)
  if (result.status !== 0) fail(`${args.join(" ")} に失敗しました\n${result.stderr}`)
}

/** Supabaseと同じ役割のロールとDBを作り、マイグレーション・利用者・口座を用意する */
async function createDatabase(container: StartedPostgreSqlContainer) {
  const [host, port] = [container.getHost(), container.getPort()]
  // 管理者の接続より前に確かめる。子プロセスでは preload.ts が同じ確認をする
  if (!LOOPBACK_HOSTS.has(host)) fail(`検証用のDBがローカルではないため中止しました: ${host}`)
  const admin = postgres(container.getConnectionUri(), { max: 1, onnotice: () => {} })
  try {
    return await prepareDatabase(admin, host, port)
  } finally {
    await admin.end()
  }
}

async function prepareDatabase(admin: postgres.Sql, host: string, port: number) {
  await admin.unsafe(
    `CREATE ROLE ${OWNER_ROLE} LOGIN PASSWORD '${OWNER_ROLE}' NOSUPERUSER CREATEDB CREATEROLE BYPASSRLS`
  )
  await admin.unsafe(`CREATE DATABASE ${DB_NAME} OWNER ${OWNER_ROLE}`)
  const as = (role: string): DatabaseTarget => ({ host, port, user: role, password: role, database: DB_NAME })

  runNodeOrFail(localSettings(as(OWNER_ROLE), OUTBOX), "src/db/migrate.ts")
  // マイグレーションが作ったアプリ用ロールに、ログインを許可する。本番では手で行う作業
  await admin.unsafe(`ALTER ROLE ${APP_ROLE} LOGIN PASSWORD '${APP_ROLE}'`)
  const settings = localSettings(as(APP_ROLE), OUTBOX)
  runNodeOrFail(settings, "src/local/child.ts", "create-user", "local", LOCAL_EMAIL)
  runNodeOrFail(
    settings,
    jobScript("reassign_account"),
    "--user-id=1",
    "--create-account=長男:minor",
    "--apply"
  )
  return settings
}

function startNode(settings: Settings, script: string, ...args: string[]) {
  const [command, commandArgs] = nodeCommand(script, ...args)
  return spawn(command, commandArgs, { env: childEnvironment(settings), cwd: API_ROOT, stdio: "inherit" })
}

function startWeb(settings: Settings, built: boolean) {
  // pnpm（とSocket Firewall）を挟むと終了の合図がサーバーへ届かないことがあるため、直接起動する
  const args = built
    ? ["node_modules/wrangler/bin/wrangler.js", "dev", "--ip=127.0.0.1", `--port=${WEB_PORT}`]
    : ["node_modules/vite/bin/vite.js", "--host=127.0.0.1", `--port=${WEB_PORT}`, "--strictPort"]
  // .dev.vars があっても、--var で渡した宛先が優先される
  if (built) args.push("--var", `API_ORIGIN:${url(API_PORT)}`, "--var", `MCP_ORIGIN:${url(MCP_PORT)}`)
  return spawn(process.execPath, args, {
    env: { ...childEnvironment(settings), API_PROXY_TARGET: url(API_PORT) },
    cwd: WEB_ROOT,
    stdio: "inherit",
  })
}

async function waitUntilReady(servers: ChildProcess[], ports: number[]) {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS
  for (const port of ports) {
    while (!(await isListening(port))) {
      if (servers.some((s) => s.exitCode !== null)) fail("サーバーが起動中に終了しました")
      if (Date.now() > deadline) fail(`ポート ${port} のサーバーが起動しませんでした`)
      await new Promise((r) => setTimeout(r, 100))
    }
  }
}

/** 保有・配当・NISA枠が画面に出るだけの取引を、本番と同じAPIから登録する */
async function seed() {
  // biome-ignore lint/suspicious/noExplicitAny: 検証用データの投入だけに使う応答
  const call = async (method: string, path: string, body?: unknown): Promise<any> => {
    const response = await fetch(`${url(API_PORT)}/api/v1${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (!response.ok) fail(`${method} ${path} が失敗しました: ${response.status} ${await response.text()}`)
    return response.json()
  }

  if ((await call("GET", "/users/me")).email !== LOCAL_EMAIL)
    fail("検証用ではないAPIが応答したため中止しました")
  await call("PUT", "/users/me/slack-user-id", { slack_user_id: "U_LOCAL" })
  const [parent, child] = ((await call("GET", "/accounts/")) as { account_id: number }[]).map(
    (a) => a.account_id
  )
  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString()
  const trades = [
    [parent, "8058", 100, 2000, "特定", 400],
    [child, "8058", 50, 2500, "ジュニアNISA", 380],
    [parent, "7203", 100, 1500, "NISA(成長投資枠)", 0],
    [parent, "AAPL", 10, 20000, "NISA(成長投資枠)", 300],
    [parent, "JP90C000H1T1", 5, 20000, "NISA(つみたて投資枠)", 0],
  ] as const
  for (const [account_id, symbol, quantity, price, account_type, days] of trades) {
    await call("POST", "/transactions/", {
      account_id,
      symbol,
      transaction_type: "buy",
      quantity,
      price,
      usd_price: symbol === "AAPL" ? price / 150 : null,
      account_type,
      fee: 0,
      tax: 0,
      transaction_date: daysAgo(days),
    })
  }
  for (const [account_id, amount] of [
    [parent, 5000],
    [child, 2500],
  ]) {
    await call("POST", "/dividends/", {
      account_id,
      symbol: "8058",
      payment_date: daysAgo(60),
      shares_owned: amount / 50,
      total_amount: amount,
      tax: 0,
      fee: 0,
    })
  }
  await call("POST", "/portfolio/summary")

  const blocked = blockedRequests(OUTBOX)
  if (blocked.length) fail(`代替応答の無い通信がありました: ${blocked.join(", ")}`)
}

/** 子プロセスを孫ごと止める。Windows はシグナルで子孫まで届かないため taskkill を使う */
function stop(server: ChildProcess) {
  if (server.exitCode !== null || server.pid === undefined) return
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(server.pid), "/T", "/F"])
  else server.kill("SIGTERM")
}

async function dev(built: boolean) {
  await ensurePortsAreFree()
  mkdirSync(WORK_DIR, { recursive: true })
  rmSync(OUTBOX, { force: true })
  if (built) {
    const result = spawnSync(process.execPath, ["node_modules/vite/bin/vite.js", "build"], {
      cwd: WEB_ROOT,
      stdio: "inherit",
    })
    if (result.status !== 0) fail("画面のビルドに失敗しました")
  }

  const servers: ChildProcess[] = []
  let container: StartedPostgreSqlContainer | undefined
  let stopping = false
  const shutdown = async (code: number) => {
    // 終了の合図は重ねて届くことがある。片付けの途中で中断しないよう、2回目以降は無視する
    if (stopping) return
    stopping = true
    rmSync(STATE, { force: true })
    servers.forEach(stop)
    await container?.stop()
    process.exit(code)
  }
  process.on("SIGINT", () => void shutdown(0))
  process.on("SIGTERM", () => void shutdown(0))

  try {
    container = await new PostgreSqlContainer("postgres:16-alpine").start()
    const settings = await createDatabase(container)
    servers.push(
      startNode(settings, "src/local/child.ts", "serve", "api", String(API_PORT)),
      startNode(settings, "src/local/child.ts", "serve", "mcp", String(MCP_PORT))
    )
    await waitUntilReady(servers, [API_PORT, MCP_PORT])
    await seed()
    // 画面は最後に開く。画面が応答した時点で、データもそろっている
    servers.push(startWeb(settings, built))
    await waitUntilReady(servers, [WEB_PORT])
    // 起動中の環境の情報として、検証環境固有の設定だけを残す
    writeFileSync(STATE, JSON.stringify(settings), "utf8")
    console.log(`起動しました: ${url(WEB_PORT)} (API: ${url(API_PORT)}/api/v1, MCP: ${url(MCP_PORT)}/mcp)`)
    console.log(`外部へ送るはずだった内容: ${OUTBOX}`)
    for (const server of servers) {
      server.once("exit", () => {
        // 片付けで止めたサーバーの終了は知らせない
        if (stopping) return
        console.error("サーバーが終了したため、検証環境を止めました")
        void shutdown(1)
      })
    }
  } catch (error) {
    report(error)
    await shutdown(1)
  }
}

async function job(name: string) {
  if (!JOBS.includes(name)) fail(`ジョブ名は ${JOBS.join(" / ")} のいずれかです`)
  const state = await readFile(STATE, "utf8").catch(() =>
    fail("検証環境が起動していません。先に `pnpm local:dev` を実行してください")
  )
  const [command, args] = nodeCommand(jobScript(name))
  const result = spawnSync(command, args, {
    env: childEnvironment(JSON.parse(state) as Settings),
    cwd: API_ROOT,
    stdio: "inherit",
    timeout: JOB_TIMEOUT_MS,
  })
  if (result.status !== 0) fail(`${name} が失敗しました（終了コード: ${result.status ?? result.signal}）`)
}

/** PR前の一括検証。依存を取得しうるため、パッケージマネージャーは Socket Firewall 越しに動かす */
function verify() {
  const steps: [string[], string][] = [
    [["pnpm", "run", "lint"], ROOT],
    [["pnpm", "-r", "check"], ROOT],
    [["pnpm", "-r", "test"], ROOT],
    [["pnpm", "test:e2e"], WEB_ROOT],
  ]
  for (const [command, cwd] of steps) {
    console.log(`\n▶ ${command.join(" ")}`)
    const result = spawnSync("sfw", command, { cwd, stdio: "inherit", shell: process.platform === "win32" })
    if (result.status !== 0) fail(`${command.join(" ")} が失敗しました`)
  }
}

function report(error: unknown) {
  console.error(error instanceof LocalError ? error.message : error)
}

const [command, ...args] = process.argv.slice(2)
try {
  switch (command) {
    case "dev":
      await dev(args.includes("--built"))
      break
    case "job":
      await job(args[0])
      break
    case "verify":
      verify()
      break
    default:
      fail("使い方: node src/local/cli.ts <dev [--built] | job <name> | verify>")
  }
} catch (error) {
  // dev は自分で片付けてから終える。ここに来るのは片付けるものが無い失敗だけ
  report(error)
  process.exitCode = 1
}
