/**
 * SBI証券からエクスポートしたCSVをパースする際の共通関数・定数
 */
import { parse } from "csv-parse/sync"
import { parseFiniteNumber } from "../utils/number.ts"
import { InvalidRequestError } from "./errors.ts"

// 既知の投資信託の正本（ISIN・主要投資対象の通貨エクスポージャー・SBI証券CSV上のファンド名）
// 全角/半角の表記揺れは下の NFKC 正規化で吸収する
const FUND_DEFINITIONS: readonly [symbol: string, currency: string, name: string][] = [
  ["JP90C000H1T1", "USD", "eMAXIS Slim 全世界株式(オール・カントリー)"],
  ["JP90C000F7H5", "USD", "eMAXIS Slim 新興国株式インデックス"],
  ["JP90C000PZX1", "INR", "SBI・iシェアーズ・インド株式インデックス・ファンド"],
  ["JP90C000J569", "USD", "SBI・V・S&P500インデックス・ファンド"],
  ["JP90C000Q3K5", "USD", "EXE-i グローバルサウス株式ファンド"],
  ["JP90C000ENA9", "JPY", "eMAXIS Slim 国内株式(TOPIX)"],
  ["JP90C000REE2", "USD", "SBI・S・米国高配当株式ファンド(年4回決算型)"],
  ["JP90C000HR52", "USD", "eMAXIS Neo 自動運転"],
  ["JP90C000TE61", "USD", "SBI・ゼロ・オールカントリー・インデックス・ファンド"],
]

const NORMALIZED_FUND_MAP = new Map(
  FUND_DEFINITIONS.map(([symbol, , name]) => [name.normalize("NFKC"), symbol])
)
const FUND_CURRENCY_MAP = new Map(FUND_DEFINITIONS.map(([symbol, currency]) => [symbol, currency]))

/** 値が空かどうか（SBIのCSVは空欄を "--" で表す） */
export function isEmpty(val: unknown): boolean {
  if (val === null || val === undefined || Number.isNaN(val)) return true
  return ["", "--", "nan", "None"].includes(String(val).trim())
}

/** 桁区切りのカンマを含む数値を読む。空なら default、数値でなければ例外 */
export function toNumber(val: unknown, defaultValue = 0): number {
  return isEmpty(val) ? defaultValue : parseFiniteNumber(val)
}

/** 必須の数値を読む。空や数値でなければ例外 */
export function requiredNumber(val: unknown, label: string): number {
  if (isEmpty(val)) throw new Error(`${label}が空です`)
  return parseFiniteNumber(val)
}

/** 数量を読む。投資信託は万口単位なので口数（÷10000）にする。正の数でなければ例外 */
export function parseQuantity(val: unknown, isFund: boolean): number {
  const quantity = requiredNumber(val, "数量")
  if (quantity <= 0) throw new Error(`数量が正の数ではありません: ${quantity}`)
  return isFund ? quantity / 10000 : quantity
}

/** ファンド名からシンボルを取得する。見つからなければ null */
export function getFundSymbol(fundName: string | null | undefined): string | null {
  return NORMALIZED_FUND_MAP.get((fundName ?? "").normalize("NFKC")) ?? null
}

/** 投資信託のISINから通貨エクスポージャーを取得する。未登録なら null */
export function getFundCurrency(symbol: string): string | null {
  return FUND_CURRENCY_MAP.get(symbol) ?? null
}

/** 銘柄コードを決める。空ならファンド名から補完し、見つからなければ空文字 */
export function resolveSymbol(code: string | null | undefined, name: string): string {
  if (isEmpty(code)) return getFundSymbol(name) ?? ""
  return (code as string).replace(/\.0$/, "")
}

/**
 * SBI証券CSVの日付を YYYY-MM-DD にする。空なら null、日付でなければ例外
 * - YYYY年MM月DD日（外貨建て 約定日） / YYYY/MM/DD（円建て） / YY/MM/DD（外貨建て 国内受渡日）
 */
export function parseDate(val: unknown): string | null {
  if (isEmpty(val)) return null
  const text = String(val).trim()
  const m = /^(\d{4})年(\d{2})月(\d{2})日$/.exec(text) ?? /^(\d{2}|\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(text)
  if (!m) throw new Error(`日付として解釈できません: ${text}`)
  const [, y, mo, d] = m
  // 2桁の年は strptime の %y と同じく 69〜99 を1900年代、00〜68 を2000年代とする
  const year = y.length === 2 ? (Number(y) >= 69 ? 1900 : 2000) + Number(y) : Number(y)
  const date = new Date(Date.UTC(year, Number(mo) - 1, Number(d)))
  if (date.getUTCMonth() !== Number(mo) - 1 || date.getUTCDate() !== Number(d)) {
    throw new Error(`日付として解釈できません: ${text}`)
  }
  return date.toISOString().slice(0, 10)
}

/** 必須の日付を、日本時間の0時（JSTのISO 8601）として読む。空なら例外 */
export function requiredJstDate(val: unknown, label: string): string {
  const date = parseDate(val)
  if (date === null) throw new Error(`${label}が空です`)
  return `${date}T00:00:00+09:00`
}

/**
 * CSVのバイト列を行に分ける。UTF-8でなければCP932（WHATWGのShift_JIS）として読む
 * - UTF-8は fatal で厳格に判定する。不正なバイトを置換文字にして通すと、CP932のCSVが文字化けしたまま取り込まれる
 */
export function decodeCsvLines(content: Uint8Array): string[] {
  for (const encoding of ["utf-8", "shift_jis"]) {
    try {
      return new TextDecoder(encoding, { fatal: true }).decode(content).split(/\r\n|\r|\n/)
    } catch {}
  }
  throw new InvalidRequestError("CSVの文字コードがutf-8でもcp932でもありません")
}

export type CsvRecord = Record<string, string | undefined>

/**
 * ヘッダー行から下をCSVとして読み、列名→値の行にする
 * - 必要な列がヘッダーに無ければ、CSV全体を拒否する（欠けた列を0や空として取り込まない）
 * - 値はすべて文字列のまま（数値・日付の解釈は呼び出し側で行う）。列数が足りない行の欠けた値は undefined
 */
export function readCsvRecords(lines: string[], headerIndex: number, requiredColumns: string[]): CsvRecord[] {
  let header: string[] = []
  const records: CsvRecord[] = parse(lines.slice(headerIndex).join("\n"), {
    columns: (names: string[]) => {
      header = names
      return names
    },
    skip_empty_lines: true,
    relax_column_count: true,
  })
  const missing = requiredColumns.filter((column) => !header.includes(column))
  if (missing.length) throw new InvalidRequestError(`CSVに必要な列がありません: ${missing.join(", ")}`)
  return records
}

/**
 * 差分検出のための多重集合の差。parsed から existing と同じキーを件数分だけ取り除く
 * - Pythonの Counter の差と同じく、キーごとに最初に現れた要素を残り件数ぶん返す
 */
export function subtractByKey<T>(parsed: T[], existingKeys: string[], keyOf: (item: T) => string): T[] {
  const groups = new Map<string, { first: T; count: number }>()
  for (const item of parsed) {
    const key = keyOf(item)
    const group = groups.get(key)
    if (group) group.count += 1
    else groups.set(key, { first: item, count: 1 })
  }
  for (const key of existingKeys) {
    const group = groups.get(key)
    if (group) group.count -= 1
  }
  return [...groups.values()].flatMap(({ first, count }) =>
    Array.from({ length: Math.max(count, 0) }, () => first)
  )
}

/** 行の解析に失敗した理由をエラー一覧の文言にする */
export function skipReason(error: unknown, name: string): string {
  return `スキップ: ${error instanceof Error ? error.message : String(error)} - ${name}`
}
