/**
 * SBI証券からエクスポートした配当金・分配金CSVをパースし、既存の配当金データとの差分を検出する
 */
import { logger } from "../logger.ts"
import { epochMicros, jstDate } from "../utils/datetime.ts"
import { roundHalfEven } from "../utils/number.ts"
import { compareText } from "../utils/text.ts"
import {
  type CsvRecord,
  decodeCsvLines,
  getFundSymbol,
  parseQuantity,
  readCsvRecords,
  requiredJstDate,
  requiredNumber,
  skipReason,
  subtractByKey,
} from "./csv-utils.ts"
import { InvalidRequestError } from "./errors.ts"

const REQUIRED_COLUMNS = ["受渡日", "商品", "銘柄名", "数量", "受取額(税引後・円)"]

/** CSVからパースされた配当金データ */
export type ParsedDividend = {
  symbol: string
  name: string
  /** JSTの日時（ISO 8601） */
  payment_date: string
  /** 投資信託は万口→口に変換済み */
  shares_owned: number
  /** 受取額（税引後・円） */
  total_amount: number
}

type ExistingDividend = Pick<ParsedDividend, "symbol" | "payment_date" | "shares_owned" | "total_amount">

function dividendKey(d: ExistingDividend): string {
  return JSON.stringify([
    d.symbol,
    jstDate(d.payment_date),
    roundHalfEven(d.shares_owned, 4),
    roundHalfEven(d.total_amount, 2),
  ])
}

function extractSymbol(name: string, isFund: boolean): string {
  if (isFund) return getFundSymbol(name) ?? ""
  // 株式/ETFは "銘柄名 TICKER" の形式を想定
  const normalized = name.normalize("NFKC")
  return normalized.includes(" ") ? normalized.slice(normalized.lastIndexOf(" ") + 1) : ""
}

/**
 * 配当金CSVのバイト列をパースする
 * - 戻り値の errors はスキップした行の理由（シンボル不明・不正な数値や日付）
 * - 文字コード・ヘッダー・必要な列が不正なときは CSV 全体を拒否する（InvalidRequestError）
 */
export function parseDividendCsvContent(content: Uint8Array): {
  dividends: ParsedDividend[]
  errors: string[]
} {
  const lines = decodeCsvLines(content)
  // 配当金CSV特有のヘッダー
  const headerIndex = lines.findIndex((line) => line.trim().startsWith('"受渡日","口座"'))
  if (headerIndex === -1) {
    logger.error("CSVヘッダー検出エラー", { action: "parse_dividend_csv", error: "header_not_found" })
    throw new InvalidRequestError("CSV内に配当金データのヘッダ行が見つかりませんでした")
  }
  const records = readCsvRecords(lines, headerIndex, REQUIRED_COLUMNS)
  logger.info(`配当金CSVから${records.length}件のデータを読み込みました`, { action: "parse_dividend_csv" })

  const dividends: ParsedDividend[] = []
  const errors: string[] = []
  for (const row of records) {
    const name = row.銘柄名 ?? ""
    // 野村MRFは預り金の運用で、配当として扱わない
    if (name.normalize("NFKC") === "野村MRF") continue
    try {
      const result = parseDividendRow(row)
      if (typeof result === "string") errors.push(`スキップ: ${result} - ${name}`)
      else dividends.push(result)
    } catch (error) {
      errors.push(skipReason(error, name))
    }
  }

  logger.info("配当金CSVパースが完了しました", {
    action: "parse_dividend_csv",
    parsed_count: dividends.length,
    skipped_count: errors.length,
  })
  return { dividends, errors }
}

/** 1行を配当金にする。取り込まない行は理由の文字列を返し、値が不正なら例外 */
function parseDividendRow(row: CsvRecord): ParsedDividend | string {
  const name = row.銘柄名 ?? ""
  const isFund = row.商品 === "投資信託"
  const symbol = extractSymbol(name, isFund)
  if (!symbol) return "シンボル不明"
  return {
    symbol,
    name,
    // SBI CSVの日付は日本時間の日付として扱う
    payment_date: requiredJstDate(row.受渡日, "受渡日"),
    shares_owned: parseQuantity(row.数量, isFund),
    total_amount: Math.trunc(requiredNumber(row["受取額(税引後・円)"], "受取額")),
  }
}

/** パース済み配当金と既存配当金を比較して新規配当金を抽出する */
export function detectNewDividends(parsed: ParsedDividend[], existing: ExistingDividend[]): ParsedDividend[] {
  const diff = subtractByKey(parsed, existing.map(dividendKey), dividendKey)

  // UI側でのプレビュー順が毎回変わらないよう、日付等で順序を安定化
  const newDividends = diff.sort(
    (a, b) => epochMicros(a.payment_date) - epochMicros(b.payment_date) || compareText(a.symbol, b.symbol)
  )
  logger.info("配当金差分検出が完了しました", {
    action: "detect_new_dividends",
    new_count: newDividends.length,
    existing_count: existing.length,
    parsed_count: parsed.length,
  })
  return newDividends
}
