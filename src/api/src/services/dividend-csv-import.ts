/**
 * SBI証券からエクスポートした配当金・分配金CSVをパースし、既存の配当金データとの差分を検出する
 */
import { logger } from "../logger.ts"
import { epochMicros } from "../utils/datetime.ts"
import { roundHalfEven } from "../utils/number.ts"
import { compareText } from "./csv-import.ts"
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
    dateKey(d.payment_date),
    roundHalfEven(d.shares_owned, 4),
    roundHalfEven(d.total_amount, 2),
  ])
}

function extractSymbol(name: string, productType: string): string {
  if (productType === "投資信託") return getFundSymbol(name) ?? ""
  // 株式/ETFは "銘柄名 TICKER" の形式を想定
  const normalized = name.normalize("NFKC")
  return normalized.includes(" ") ? normalized.slice(normalized.lastIndexOf(" ") + 1) : ""
}

/**
 * 配当金CSVのバイト列をパースする
 * - 戻り値の errors はスキップした行の理由。CSV全体が不正なときは例外
 */
export function parseDividendCsvContent(content: Uint8Array): {
  dividends: ParsedDividend[]
  errors: string[]
} {
  const errors: string[] = []
  const lines = splitLines(decodeCsvContent(content))

  // 配当金CSV特有のヘッダー
  const headerIndex = lines.findIndex((line) => line.trim().startsWith('"受渡日","口座"'))
  if (headerIndex === -1) {
    logger.error("CSVヘッダー検出エラー", { action: "parse_dividend_csv", error: "header_not_found" })
    throw new Error("CSV内に配当金データのヘッダ行が見つかりませんでした")
  }

  const records = readCsvRecords(lines, headerIndex)
  logger.info(`配当金CSVから${records.length}件のデータを読み込みました`, { action: "parse_dividend_csv" })

  const dividends: ParsedDividend[] = []
  for (const row of records) {
    const name = row.銘柄名 ?? ""
    // 野村MRFは預り金の運用で、配当として扱わない
    if (name.normalize("NFKC") === "野村MRF") continue

    const productType = row.商品 ?? ""
    const symbol = extractSymbol(name, productType)
    const rawQuantity = row.数量
    const quantity = isEmpty(rawQuantity) ? 0 : Number((rawQuantity as string).replaceAll(",", ""))
    const paymentDate = parseDate(row.受渡日)

    if (!symbol) {
      errors.push(`スキップ: シンボル不明 - ${name}`)
      continue
    }
    dividends.push({
      symbol,
      name,
      // SBI CSVの日付は日本時間の日付として扱う
      payment_date: `${paymentDate}T00:00:00+09:00`,
      shares_owned: productType === "投資信託" ? quantity / 10000 : quantity,
      total_amount: Math.trunc(toNumber(row["受取額(税引後・円)"])),
    })
  }

  logger.info("配当金CSVパースが完了しました", {
    action: "parse_dividend_csv",
    parsed_count: dividends.length,
    skipped_count: errors.length,
  })
  return { dividends, errors }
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
