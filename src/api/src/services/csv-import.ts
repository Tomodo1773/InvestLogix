/**
 * SBI証券からエクスポートした約定履歴CSVをパースし、既存の取引履歴との差分を検出する
 */
import { logger } from "../logger.ts"
import { addDays, epochMicros, jstDate } from "../utils/datetime.ts"
import { roundHalfEven } from "../utils/number.ts"
import { readCsvRecords } from "./csv-records.ts"
import {
  dateKey,
  decodeCsvContent,
  getFundSymbol,
  isEmpty,
  parseDate,
  splitLines,
  subtractByKey,
  toNumber,
} from "./csv-utils.ts"

/** CSVからパースされた取引データ */
export type ParsedTransaction = {
  symbol: string
  name: string
  transaction_type: "買付" | "売却"
  quantity: number
  price: number | null
  usd_price: number | null
  account_type: string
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
  transaction_date: string | null
}

const BUY_TYPES = ["株式現物買", "投信金額買付", "買付"]
const SELL_TYPES = ["株式現物売", "投信金額解約", "投信口数解約", "売却"]
const CUSTODY_ALIASES: Record<string, string> = {
  "NISA(成)": "NISA(成長投資枠)",
  "NISA(つ)": "NISA(つみたて投資枠)",
  NISA: "NISA(成長投資枠)",
}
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
    dateKey(tx.transaction_date),
    tx.account_type,
    roundHalfEven(tx.quantity, 4),
    priceKey,
  ])
}

/** 外貨建ての銘柄名（例: "マイクロソフト MSFT / NASDAQ"）からティッカーを取り出す */
function extractTicker(name: string): string {
  return /\s([A-Z]+)\s*\/\s*/.exec(name)?.[1] ?? ""
}

function normalizeCode(code: string | null, name: string): string {
  if (isEmpty(code)) return getFundSymbol(name) ?? ""
  return (code as string).replace(/\.0$/, "")
}

function normalizeTradeType(raw: string | undefined): "買付" | "売却" | "形式外" {
  if (raw !== undefined && BUY_TYPES.includes(raw)) return "買付"
  if (raw !== undefined && SELL_TYPES.includes(raw)) return "売却"
  return "形式外"
}

/**
 * 約定履歴CSVのバイト列をパースする
 * - 戻り値の errors はスキップした行の理由。CSV全体が不正なときは例外
 */
export function parseCsvContent(content: Uint8Array): {
  transactions: ParsedTransaction[]
  errors: string[]
} {
  const errors: string[] = []
  const lines = splitLines(decodeCsvContent(content))

  const headerIndex = lines.findIndex((line) => line.startsWith("約定日") || line.startsWith("国内約定日"))
  if (headerIndex === -1) {
    logger.error("CSVヘッダー検出エラー", { action: "parse_csv", error: "header_not_found" })
    throw new Error("CSV内に約定日または国内約定日ヘッダが見つかりませんでした")
  }
  // 外貨建てCSVか円建てCSVかを判定
  const isForeign = lines[headerIndex].startsWith("国内約定日")

  const transactions: ParsedTransaction[] = []
  let zeroQuantityRows = 0

  for (const raw of readCsvRecords(lines, headerIndex)) {
    const row = isForeign
      ? Object.fromEntries(Object.entries(raw).map(([k, v]) => [FOREIGN_COLUMNS[k] ?? k, v]))
      : raw
    const name = row.銘柄 ?? ""
    const currency = isForeign ? (row.通貨 ?? "") : "日本円"

    // 銘柄コード: 外貨建ては銘柄名のティッカー、円建ては銘柄コード列（投資信託はファンド名から変換）
    let code: string | null
    if (isForeign) {
      code = extractTicker(name)
    } else {
      code = row.銘柄コード ?? ""
      if (code === "" || code === "--") code = getFundSymbol(name)
    }
    const symbol = normalizeCode(code, name)

    // 数量（投資信託は万口単位なので10000で割る）
    const rawQuantity = row.約定数量
    let quantity = isEmpty(rawQuantity) ? 0 : Number((rawQuantity as string).replaceAll(",", ""))
    if ((row.取引 ?? "nan").startsWith("投信")) quantity /= 10000

    const unitPrice = toNumber(row.約定単価)
    let price: number | null = unitPrice
    let usdPrice: number | null = null
    if (isForeign) {
      // 約定数量が0の行は除外（ゼロ除算防止）
      if (quantity === 0) {
        zeroQuantityRows += 1
        continue
      }
      // 外貨建ての約定単価はドル価格。円決済なら受渡金額から円単価を出す。ドル決済は為替で後から補完する
      usdPrice = unitPrice
      price = currency === "日本円" ? toNumber(row["受渡金額/決済損益"]) / quantity : null
    }

    const type = normalizeTradeType(row.取引)
    const tradeDate = parseDate(row.約定日)
    const settlementDate = "受渡日" in row ? parseDate(row.受渡日) : null
    const custody = row.預り === undefined ? "" : row.預り.replaceAll("/", "").trim()

    if (type === "形式外") {
      errors.push(`スキップ: 形式外の取引 - ${name}`)
      continue
    }
    if (!symbol) {
      errors.push(`スキップ: シンボル不明 - ${name}`)
      continue
    }

    transactions.push({
      symbol,
      name,
      transaction_type: type,
      quantity: roundHalfEven(quantity, 4),
      price: price === null ? null : roundHalfEven(price, 2),
      usd_price: usdPrice === null ? null : roundHalfEven(usdPrice, 4),
      account_type: CUSTODY_ALIASES[custody] ?? custody,
      fee: isForeign ? 0 : toNumber(row["手数料/諸経費等"], 0),
      tax: isForeign ? 0 : toNumber(row.税額, 0),
      // SBI CSVの日付は日本時間の日付として扱う
      transaction_date: `${tradeDate}T00:00:00+09:00`,
      settlement_date: settlementDate,
      settlement_currency: currency,
    })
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

/**
 * USD決済の外貨建て取引に円建て単価を補完する
 * - ratesByDate: 日付（YYYY-MM-DD）→ USD/JPY。約定日に無ければ7日前まで遡る
 */
export function applyUsdjpyRates(
  parsed: ParsedTransaction[],
  ratesByDate: Map<string, number>
): { transactions: ParsedTransaction[]; errors: string[] } {
  const transactions: ParsedTransaction[] = []
  const errors: string[] = []

  for (const tx of parsed) {
    if (tx.price !== null) {
      transactions.push(tx)
      continue
    }
    if (tx.settlement_currency !== "米国ドル" || tx.usd_price === null) {
      errors.push(`スキップ: 円建て単価を計算できません - ${tx.name}`)
      continue
    }
    const rate = findRateOnOrBefore(jstDate(tx.transaction_date), ratesByDate)
    if (rate === undefined) {
      errors.push(`スキップ: 為替レート不明 - ${tx.name} (${dateKey(tx.transaction_date)})`)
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
export function detectNewTransactions(
  parsed: ParsedTransaction[],
  existing: ExistingTransaction[]
): ParsedTransaction[] {
  const existingKeys = existing.map((tx) =>
    transactionKey({
      ...tx,
      transaction_type: tx.transaction_type === "buy" ? "買付" : "売却",
      transaction_date: tx.transaction_date ?? "",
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

/** 文字列をコード単位順で比べる（基本多言語面の文字ではPythonの文字列比較と同じ順） */
export function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}
