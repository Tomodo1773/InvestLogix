/**
 * SBI証券からエクスポートした約定履歴CSVをパースし、既存の取引履歴との差分を検出する
 */
import { accountType } from "../db/schema.ts"
import { logger } from "../logger.ts"
import { addDays, epochMicros, jstDate } from "../utils/datetime.ts"
import { roundHalfEven } from "../utils/number.ts"
import { compareText } from "../utils/text.ts"
import {
  type CsvRecord,
  decodeCsvLines,
  parseDate,
  parseQuantity,
  readCsvRecords,
  requiredJstDate,
  requiredNumber,
  resolveSymbol,
  skipReason,
  subtractByKey,
  toNumber,
} from "./csv-utils.ts"
import { InvalidRequestError } from "./errors.ts"

type AccountType = (typeof accountType.enumValues)[number]
const isAccountType = (value: string): value is AccountType =>
  (accountType.enumValues as readonly string[]).includes(value)

/**
 * CSVからパースされた取引データ
 * - price: ドル決済の外貨建ては為替で補完するまで null。applyUsdjpyRates を通すと必ず入る
 */
export type ParsedTransaction<Price extends number | null = number | null> = {
  symbol: string
  name: string
  transaction_type: "買付" | "売却"
  quantity: number
  price: Price
  usd_price: number | null
  account_type: AccountType
  fee: number
  tax: number
  /** JSTの日時（ISO 8601） */
  transaction_date: string
  settlement_date: string | null
  settlement_currency: string | null
}

/** 差分検出で比較する既存取引（DBの transactions 行） */
type ExistingTransaction = {
  symbol: string
  transaction_type: "buy" | "sell"
  quantity: number
  price: number
  usd_price: number | null
  account_type: string
  transaction_date: string
}

const BUY_TYPES = ["株式現物買", "投信金額買付", "買付"]
const SELL_TYPES = ["株式現物売", "投信金額解約", "投信口数解約", "売却"]
const CUSTODY_ALIASES: Record<string, string> = {
  "NISA(成)": "NISA(成長投資枠)",
  "NISA(つ)": "NISA(つみたて投資枠)",
  NISA: "NISA(成長投資枠)",
}
const DOMESTIC_COLUMNS = [
  "約定日",
  "銘柄",
  "銘柄コード",
  "取引",
  "預り",
  "約定数量",
  "約定単価",
  "手数料/諸経費等",
  "税額",
]
const FOREIGN_REQUIRED_COLUMNS = [
  "国内約定日",
  "通貨",
  "銘柄名",
  "取引",
  "預り区分",
  "約定数量",
  "約定単価",
  "受渡金額",
]
// 外貨建てCSVの列名を円建てCSVに揃える
const FOREIGN_COLUMNS: Record<string, string> = {
  国内約定日: "約定日",
  銘柄名: "銘柄",
  預り区分: "預り",
  国内受渡日: "受渡日",
  受渡金額: "受渡金額/決済損益",
}

/** 差分検出用のキー */
function transactionKey(tx: {
  symbol: string
  transaction_type: string
  transaction_date: string
  account_type: string
  quantity: number
  price: number | null
  usd_price: number | null
}): string {
  // 外貨建て（usd_priceあり）の場合はUSD単価で比較する。
  // 円建てpriceは受渡金額/数量で計算されるためエクスポート時の為替レートに依存し変動する。
  const priceKey = tx.usd_price !== null ? roundHalfEven(tx.usd_price, 4) : roundHalfEven(tx.price ?? 0, 2)
  return JSON.stringify([
    tx.symbol,
    tx.transaction_type,
    jstDate(tx.transaction_date),
    tx.account_type,
    roundHalfEven(tx.quantity, 4),
    priceKey,
  ])
}

/** 外貨建ての銘柄名（例: "マイクロソフト MSFT / NASDAQ"）からティッカーを取り出す */
function extractTicker(name: string): string {
  return /\s([A-Z]+)\s*\/\s*/.exec(name)?.[1] ?? ""
}

function normalizeTradeType(raw: string | undefined): "買付" | "売却" | "形式外" {
  if (raw !== undefined && BUY_TYPES.includes(raw)) return "買付"
  if (raw !== undefined && SELL_TYPES.includes(raw)) return "売却"
  return "形式外"
}

/**
 * 約定履歴CSVのバイト列をパースする
 * - 戻り値の errors はスキップした行の理由（形式外の取引・シンボル不明・不正な数値や日付）
 * - 文字コード・ヘッダー・必要な列が不正なときは CSV 全体を拒否する（InvalidRequestError）
 */
export function parseCsvContent(content: Uint8Array): {
  transactions: ParsedTransaction[]
  errors: string[]
} {
  const lines = decodeCsvLines(content)
  const headerIndex = lines.findIndex((line) => line.startsWith("約定日") || line.startsWith("国内約定日"))
  if (headerIndex === -1) {
    logger.error("CSVヘッダー検出エラー", { action: "parse_csv", error: "header_not_found" })
    throw new InvalidRequestError("CSV内に約定日または国内約定日ヘッダが見つかりませんでした")
  }
  // 外貨建てCSVか円建てCSVかを判定
  const isForeign = lines[headerIndex].startsWith("国内約定日")
  const records = readCsvRecords(lines, headerIndex, isForeign ? FOREIGN_REQUIRED_COLUMNS : DOMESTIC_COLUMNS)

  const transactions: ParsedTransaction[] = []
  const errors: string[] = []
  let zeroQuantityRows = 0
  for (const raw of records) {
    const row = isForeign
      ? Object.fromEntries(Object.entries(raw).map(([k, v]) => [FOREIGN_COLUMNS[k] ?? k, v]))
      : raw
    const name = row.銘柄 ?? ""
    try {
      // 約定数量が0の外貨建て行は取引として扱わない（ゼロ除算も防ぐ）
      if (isForeign && toNumber(row.約定数量) === 0) {
        zeroQuantityRows += 1
        continue
      }
      const result = parseTransactionRow(row, isForeign)
      if (typeof result === "string") errors.push(`スキップ: ${result} - ${name}`)
      else transactions.push(result)
    } catch (error) {
      errors.push(skipReason(error, name))
    }
  }

  if (zeroQuantityRows) {
    logger.warning(`約定数量が0の外貨建て取引を${zeroQuantityRows}件スキップします`, { action: "parse_csv" })
  }
  logger.info("CSVパースが完了しました", {
    action: "parse_csv",
    parsed_count: transactions.length,
    skipped_count: errors.length,
  })
  return { transactions, errors }
}

/** 1行を取引にする。取り込まない行は理由の文字列を返し、値が不正なら例外 */
function parseTransactionRow(row: CsvRecord, isForeign: boolean): ParsedTransaction | string {
  const name = row.銘柄 ?? ""
  const type = normalizeTradeType(row.取引)
  if (type === "形式外") return "形式外の取引"
  // 銘柄コード: 外貨建ては銘柄名のティッカー、円建ては銘柄コード列（投資信託はファンド名から補完）
  const symbol = resolveSymbol(isForeign ? extractTicker(name) : row.銘柄コード, name)
  if (!symbol) return "シンボル不明"

  const quantity = parseQuantity(row.約定数量, (row.取引 ?? "").startsWith("投信"))
  const unitPrice = requiredNumber(row.約定単価, "約定単価")
  const currency = isForeign ? (row.通貨 ?? "") : "日本円"
  // 外貨建ての約定単価はドル価格。円決済なら受渡金額から円単価を出す。ドル決済は為替で後から補完する
  const usdPrice = isForeign ? unitPrice : null
  const price = !isForeign
    ? unitPrice
    : currency === "日本円"
      ? requiredNumber(row["受渡金額/決済損益"], "受渡金額") / quantity
      : null
  const custody = (row.預り ?? "").replaceAll("/", "").trim()
  const account = CUSTODY_ALIASES[custody] ?? custody
  // 取引として登録できない預り区分は、確定時の422ではなくプレビューの時点で理由を示す
  if (!isAccountType(account)) return `預り区分不明（${custody}）`

  return {
    symbol,
    name,
    transaction_type: type,
    quantity: roundHalfEven(quantity, 4),
    price: price === null ? null : roundHalfEven(price, 2),
    usd_price: usdPrice === null ? null : roundHalfEven(usdPrice, 4),
    account_type: account,
    fee: isForeign ? 0 : toNumber(row["手数料/諸経費等"]),
    tax: isForeign ? 0 : toNumber(row.税額),
    // SBI CSVの日付は日本時間の日付として扱う
    transaction_date: requiredJstDate(row.約定日, "約定日"),
    settlement_date: parseDate(row.受渡日),
    settlement_currency: currency,
  }
}

/**
 * USD決済の外貨建て取引に円建て単価を補完する
 * - ratesByDate: 日付（YYYY-MM-DD）→ USD/JPY。約定日に無ければ7日前まで遡る
 */
export function applyUsdjpyRates(
  parsed: ParsedTransaction[],
  ratesByDate: Map<string, number>
): { transactions: ParsedTransaction<number>[]; errors: string[] } {
  const transactions: ParsedTransaction<number>[] = []
  const errors: string[] = []

  for (const tx of parsed) {
    if (tx.price !== null) {
      transactions.push({ ...tx, price: tx.price })
      continue
    }
    if (tx.settlement_currency !== "米国ドル" || tx.usd_price === null) {
      errors.push(`スキップ: 円建て単価を計算できません - ${tx.name}`)
      continue
    }
    const rate = findRateOnOrBefore(jstDate(tx.transaction_date), ratesByDate)
    if (rate === undefined) {
      errors.push(`スキップ: 為替レート不明 - ${tx.name} (${jstDate(tx.transaction_date)})`)
      continue
    }
    transactions.push({ ...tx, price: roundHalfEven(tx.usd_price * rate, 2) })
  }
  return { transactions, errors }
}

function findRateOnOrBefore(date: string, ratesByDate: Map<string, number>): number | undefined {
  for (let daysBack = 0; daysBack < 8; daysBack++) {
    const rate = ratesByDate.get(addDays(date, -daysBack))
    if (rate !== undefined) return rate
  }
  return undefined
}

/**
 * パース済み取引と既存取引を比較して新規取引を抽出する
 * - 同口座・同日・同額の複数約定を潰さないよう、件数で差し引く
 */
export function detectNewTransactions<T extends ParsedTransaction>(
  parsed: T[],
  existing: ExistingTransaction[]
): T[] {
  const existingKeys = existing.map((tx) =>
    transactionKey({
      ...tx,
      transaction_type: tx.transaction_type === "buy" ? "買付" : "売却",
    })
  )
  const diff = subtractByKey(parsed, existingKeys, transactionKey)

  // 同日売買は買付→売却の順になるよう順序を安定化（文字コード順で「売却」が先になるのを防ぐ）
  const newTransactions = diff.sort(
    (a, b) =>
      epochMicros(a.transaction_date) - epochMicros(b.transaction_date) ||
      compareText(a.symbol, b.symbol) ||
      (a.transaction_type === "買付" ? 0 : 1) - (b.transaction_type === "買付" ? 0 : 1) ||
      compareText(a.account_type, b.account_type)
  )

  logger.info("差分検出が完了しました", {
    action: "detect_new_transactions",
    new_count: newTransactions.length,
    existing_count: existing.length,
    parsed_count: parsed.length,
  })
  return newTransactions
}
