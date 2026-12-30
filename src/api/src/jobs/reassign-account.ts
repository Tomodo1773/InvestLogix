/**
 * 口座の作成・既存ジュニアNISAデータの移行・誤取込の口座訂正を行う運用ジョブ
 *
 * 実行例:
 *   node src/jobs/reassign-account.ts --user-id 1 --create-account "長男:minor" --create-account "次男:minor" --apply
 *   node src/jobs/reassign-account.ts --user-id 1 --move-junior-nisa-to 2
 *   node src/jobs/reassign-account.ts --user-id 1 --transaction-ids 10,11 --dividend-ids 5 --to-account-id 3 --apply
 *
 * 既定は dry-run（変更内容・違反・前後差分を出してロールバックする）。--apply のときだけコミットする
 */
import { parseArgs } from "node:util"
import { and, asc, eq, inArray, ne } from "drizzle-orm"
import { TransactionRollbackError } from "drizzle-orm/errors"
import { client, type Tx, withUserTransaction } from "../db/index.ts"
import { accounts, dividends, holdings, nisaType, transactions } from "../db/schema.ts"
import { logger } from "../logger.ts"
import { ensureAccountExists } from "../services/account-service.ts"
import { InsufficientHoldingQuantityError } from "../services/errors.ts"
import { rebuildPosition } from "../services/holding-service.ts"
import { compareText } from "../utils/text.ts"

type NisaType = (typeof nisaType.enumValues)[number]
type Dividend = typeof dividends.$inferSelect

export type ReassignOptions = {
  createAccounts?: [name: string, nisaType: NisaType][]
  moveJuniorNisaTo?: number
  transactionIds?: number[]
  dividendIds?: number[]
  toAccountId?: number
}

type HoldingDiff = {
  symbol: string
  before_avg_cost: number
  after_avg_cost: number
  before_realized_pl: number
  after_realized_pl: number
}

/** 実行結果。dry-run でもこの内容を出力して確認する */
export type ReassignReport = {
  createdAccounts: [accountId: number, name: string, nisaType: NisaType][]
  movedTransactionIds: number[]
  movedDividendIds: number[]
  // 親と子の両方で取引のある銘柄の配当は、どちらの口座のものか自動では決められない
  ambiguousDividends: Pick<
    Dividend,
    "dividend_id" | "symbol" | "payment_date" | "shares_owned" | "total_amount" | "account_id"
  >[]
  violations: [symbol: string, message: string][]
  holdingDiffs: HoldingDiff[]
}

const JUNIOR_NISA = "ジュニアNISA"

/** 口座を作る。同じ名前の口座があれば作らない */
async function createAccounts(
  tx: Tx,
  userId: number,
  specs: ReassignOptions["createAccounts"],
  report: ReassignReport
) {
  for (const [name, nisa_type] of specs ?? []) {
    const [existing] = await tx
      .select()
      .from(accounts)
      .where(and(eq(accounts.user_id, userId), eq(accounts.name, name)))
    if (existing) {
      logger.info("口座は既に存在するためスキップします", { name, account_id: existing.account_id })
      continue
    }
    const [created] = await tx.insert(accounts).values({ user_id: userId, name, nisa_type }).returning()
    report.createdAccounts.push([created.account_id, created.name, created.nisa_type])
  }
}

/** 口座の付け替え。すでにその口座なら何もしない。付け替えたIDを返す */
async function moveTransactions(tx: Tx, userId: number, ids: number[], toAccountId: number) {
  if (!ids.length) return []
  const moved = await tx
    .update(transactions)
    .set({ account_id: toAccountId })
    .where(
      and(
        eq(transactions.user_id, userId),
        inArray(transactions.transaction_id, ids),
        ne(transactions.account_id, toAccountId)
      )
    )
    .returning({ id: transactions.transaction_id })
  return moved.map((row) => row.id).sort((a, b) => a - b)
}

async function moveDividends(tx: Tx, userId: number, ids: number[], toAccountId: number) {
  if (!ids.length) return []
  const moved = await tx
    .update(dividends)
    .set({ account_id: toAccountId })
    .where(
      and(
        eq(dividends.user_id, userId),
        inArray(dividends.dividend_id, ids),
        ne(dividends.account_id, toAccountId)
      )
    )
    .returning({ id: dividends.dividend_id })
  return moved.map((row) => row.id).sort((a, b) => a - b)
}

/**
 * ジュニアNISAの取引と、ジュニアNISAでしか取引のない銘柄の配当を移す
 * NOTE: 初回の本番ジュニアNISA移行用の使い捨てオプション。本番移行の完了後に削除してよい
 */
async function moveJuniorNisa(tx: Tx, userId: number, toAccountId: number, report: ReassignReport) {
  await ensureAccountExists(tx, userId, toAccountId)
  const userTxs = await tx
    .select({
      id: transactions.transaction_id,
      symbol: transactions.symbol,
      account_type: transactions.account_type,
    })
    .from(transactions)
    .where(eq(transactions.user_id, userId))
  const junior = userTxs.filter((t) => t.account_type === JUNIOR_NISA)
  report.movedTransactionIds.push(
    ...(await moveTransactions(
      tx,
      userId,
      junior.map((t) => t.id),
      toAccountId
    ))
  )

  const juniorSymbols = new Set(junior.map((t) => t.symbol))
  if (!juniorSymbols.size) return
  const sharedSymbols = new Set(
    userTxs.filter((t) => t.account_type !== JUNIOR_NISA && juniorSymbols.has(t.symbol)).map((t) => t.symbol)
  )
  const juniorDividends = await tx
    .select()
    .from(dividends)
    .where(and(eq(dividends.user_id, userId), inArray(dividends.symbol, [...juniorSymbols])))
    .orderBy(asc(dividends.payment_date), asc(dividends.dividend_id))

  const juniorOnly = juniorDividends.filter((d) => !sharedSymbols.has(d.symbol))
  report.movedDividendIds.push(
    ...(await moveDividends(
      tx,
      userId,
      juniorOnly.map((d) => d.dividend_id),
      toAccountId
    ))
  )
  report.ambiguousDividends.push(
    ...juniorDividends
      .filter((d) => sharedSymbols.has(d.symbol))
      .map(({ dividend_id, symbol, payment_date, shares_owned, total_amount, account_id }) => ({
        dividend_id,
        symbol,
        payment_date,
        shares_owned,
        total_amount,
        account_id,
      }))
  )
}

/** 利用者の全銘柄のポジションと実現損益を作り直し、前後の差分と数量不足の違反を集める */
async function rebuildAll(tx: Tx, userId: number, report: ReassignReport) {
  const positionOf = async () =>
    new Map(
      (
        await tx
          .select({ symbol: holdings.symbol, avg: holdings.average_cost, rpl: holdings.realized_pl })
          .from(holdings)
          .where(eq(holdings.user_id, userId))
      ).map((h) => [h.symbol, { avg: h.avg ?? 0, rpl: h.rpl ?? 0 }])
    )
  const before = await positionOf()
  const txSymbols = await tx
    .selectDistinct({ symbol: transactions.symbol })
    .from(transactions)
    .where(eq(transactions.user_id, userId))
  const symbols = [...new Set([...before.keys(), ...txSymbols.map((t) => t.symbol)])].sort(compareText)

  for (const symbol of symbols) {
    try {
      // 違反した銘柄だけを取り消し、残りの銘柄は作り直す
      await tx.transaction((savepoint) => rebuildPosition(savepoint, userId, symbol))
    } catch (error) {
      if (!(error instanceof InsufficientHoldingQuantityError)) throw error
      report.violations.push([symbol, error.message])
    }
  }

  const after = await positionOf()
  for (const symbol of symbols) {
    const b = before.get(symbol) ?? { avg: 0, rpl: 0 }
    const a = after.get(symbol)
    if (!a || report.violations.some(([s]) => s === symbol)) continue
    if (Math.abs(b.avg - a.avg) > 1e-6 || Math.abs(b.rpl - a.rpl) > 1e-6) {
      report.holdingDiffs.push({
        symbol,
        before_avg_cost: b.avg,
        after_avg_cost: a.avg,
        before_realized_pl: b.rpl,
        after_realized_pl: a.rpl,
      })
    }
  }
}

/**
 * 口座作成・取引と配当の口座付け替え・利用者の全銘柄の作り直しを実行する
 * 呼び出し元が dry-run ならロールバック、apply ならコミットする
 */
export async function runReassign(tx: Tx, userId: number, options: ReassignOptions): Promise<ReassignReport> {
  const report: ReassignReport = {
    createdAccounts: [],
    movedTransactionIds: [],
    movedDividendIds: [],
    ambiguousDividends: [],
    violations: [],
    holdingDiffs: [],
  }
  await createAccounts(tx, userId, options.createAccounts, report)
  if (options.moveJuniorNisaTo !== undefined)
    await moveJuniorNisa(tx, userId, options.moveJuniorNisaTo, report)

  const { transactionIds = [], dividendIds = [], toAccountId } = options
  if (transactionIds.length || dividendIds.length) {
    if (toAccountId === undefined) {
      throw new Error("--transaction-ids / --dividend-ids を指定する場合は --to-account-id が必須です")
    }
    await ensureAccountExists(tx, userId, toAccountId)
    report.movedTransactionIds.push(...(await moveTransactions(tx, userId, transactionIds, toAccountId)))
    report.movedDividendIds.push(...(await moveDividends(tx, userId, dividendIds, toAccountId)))
  }

  await rebuildAll(tx, userId, report)
  return report
}

function printReport(report: ReassignReport, applied: boolean) {
  const lines = [`=== reassign_account (${applied ? "APPLY" : "DRY-RUN"}) ===`]
  if (report.createdAccounts.length) {
    lines.push("作成口座:")
    for (const [id, name, type] of report.createdAccounts)
      lines.push(`  account_id=${id} name=${name} nisa_type=${type}`)
  }
  lines.push(`移動した取引件数: ${report.movedTransactionIds.length}`)
  lines.push(`移動した配当件数: ${report.movedDividendIds.length}`)
  if (report.ambiguousDividends.length) {
    lines.push(`要手動確認の重複保有銘柄配当 (${report.ambiguousDividends.length}件):`)
    for (const d of report.ambiguousDividends) {
      lines.push(
        `  dividend_id=${d.dividend_id} symbol=${d.symbol} payment_date=${d.payment_date} ` +
          `shares=${d.shares_owned} amount=${d.total_amount} current_account_id=${d.account_id}`
      )
    }
  }
  if (report.holdingDiffs.length) {
    lines.push(`計算方式切替・移行による保有差分 (${report.holdingDiffs.length}銘柄):`)
    for (const d of report.holdingDiffs) {
      lines.push(
        `  ${d.symbol}: avg_cost ${d.before_avg_cost.toFixed(2)} -> ${d.after_avg_cost.toFixed(2)}, ` +
          `realized_pl ${d.before_realized_pl.toFixed(2)} -> ${d.after_realized_pl.toFixed(2)}`
      )
    }
  }
  if (report.violations.length) {
    lines.push(`口座別の数量不足違反 (${report.violations.length}銘柄):`)
    for (const [symbol, message] of report.violations) lines.push(`  ${symbol}: ${message}`)
  }
  console.log(lines.join("\n"))
}

// IDの列は PostgreSQL の integer
const MAX_ID = 2_147_483_647

/** 正の整数のID。1e2 や 1.5 のような Number() なら通ってしまう書き方と、integer に収まらない値を拒否する */
function parseId(raw: string, option: string) {
  const id = Number(raw)
  if (!/^[1-9]\d*$/.test(raw) || id > MAX_ID)
    throw new Error(`${option} には正の整数を指定してください: ${raw}`)
  return id
}

/** カンマ区切りのID。"1,,2" のような空の要素も打ち間違いとして拒否する */
const idList = (raw: string | undefined, option: string) =>
  raw === undefined ? [] : raw.split(",").map((part) => parseId(part.trim(), option))

const optionalId = (raw: string | undefined, option: string) =>
  raw === undefined ? undefined : parseId(raw, option)

function parseAccountSpec(spec: string): [string, NisaType] {
  const separator = spec.lastIndexOf(":")
  if (separator === -1)
    throw new Error(`--create-account は '口座名:adult|minor' 形式で指定してください: ${spec}`)
  const name = spec.slice(0, separator).trim()
  const type = spec.slice(separator + 1).trim()
  if (!name) throw new Error(`口座名が空です: ${spec}`)
  if (!nisaType.enumValues.includes(type as NisaType))
    throw new Error(`nisa_type は adult か minor です: ${spec}`)
  return [name, type as NisaType]
}

/** コマンドライン引数で実行し、終了コードを返す */
export async function runCli(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      "user-id": { type: "string" },
      "create-account": { type: "string", multiple: true },
      "move-junior-nisa-to": { type: "string" },
      "transaction-ids": { type: "string" },
      "dividend-ids": { type: "string" },
      "to-account-id": { type: "string" },
      apply: { type: "boolean", default: false },
    },
  })
  if (!values["user-id"]) throw new Error("--user-id は必須です")
  const userId = parseId(values["user-id"], "--user-id")
  const options: ReassignOptions = {
    createAccounts: (values["create-account"] ?? []).map(parseAccountSpec),
    moveJuniorNisaTo: optionalId(values["move-junior-nisa-to"], "--move-junior-nisa-to"),
    transactionIds: idList(values["transaction-ids"], "--transaction-ids"),
    dividendIds: idList(values["dividend-ids"], "--dividend-ids"),
    toAccountId: optionalId(values["to-account-id"], "--to-account-id"),
  }

  let report: ReassignReport | undefined
  try {
    await withUserTransaction(userId, async (tx) => {
      report = await runReassign(tx, userId, options)
      if (!values.apply || report.violations.length) tx.rollback()
    })
  } catch (error) {
    if (!(error instanceof TransactionRollbackError)) throw error
  }
  const result = report as ReassignReport
  const applied = values.apply && !result.violations.length
  printReport(result, applied)
  if (values.apply && !applied) {
    console.log("違反が検出されたためロールバックしました。該当銘柄の取引データを確認してください。")
    return 1
  }
  return 0
}

if (import.meta.main) {
  try {
    process.exitCode = await runCli(process.argv.slice(2))
  } catch (error) {
    logger.error("reassign_accountが失敗しました", { error: String(error) })
    process.exitCode = 1
  } finally {
    await client.end()
  }
}
