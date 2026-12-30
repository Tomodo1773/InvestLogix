/**
 * SBI証券からエクスポートしたCSVをパースする際の共通関数・定数
 */
import { jstDate } from "../utils/datetime.ts"

// 投資信託名からシンボルへのマッピング
const FUND_SYMBOL_MAP: Record<string, string> = {
  "eMAXIS Slim 全世界株式(オール・カントリー)": "JP90C000H1T1",
  "eMAXIS Slim 新興国株式インデックス": "JP90C000F7H5",
  "SBI・iシェアーズ・インド株式インデックス・ファンド": "JP90C000PZX1",
  "SBI・V・S&P500インデックス・ファンド": "JP90C000J569",
  "EXE-i グローバルサウス株式ファンド": "JP90C000Q3K5",
  "eMAXIS Slim 国内株式(TOPIX)": "JP90C000ENA9",
  "SBI・S・米国高配当株式ファンド(年4回決算型)": "JP90C000REE2",
  "ＳＢＩ・Ｓ・米国高配当株式ファンド(年４回決算型)": "JP90C000REE2",
  "ＳＢＩ・Ｓ・米国高配当株式ファンド（年４回決算型）": "JP90C000REE2",
  "eMAXIS Neo 自動運転": "JP90C000HR52",
}

// Unicode正規化済みのマッピング。全角/半角の表記揺れを吸収する
const NORMALIZED_FUND_MAP = new Map(Object.entries(FUND_SYMBOL_MAP).map(([k, v]) => [k.normalize("NFKC"), v]))

/** 値が空かどうか（SBIのCSVは空欄を "--" で表す） */
export function isEmpty(val: unknown): boolean {
  if (val === null || val === undefined || Number.isNaN(val)) return true
  return ["", "--", "nan", "None"].includes(String(val).trim())
}

/** 桁区切りのカンマを含む文字列を数値に変える。空なら default */
export function toNumber(val: unknown, defaultValue = 0): number {
  if (isEmpty(val)) return defaultValue
  const num = Number(String(val).replaceAll(",", "").trim())
  if (Number.isNaN(num)) throw new Error(`数値として解釈できません: ${val}`)
  return num
}

/** ファンド名からシンボルを取得する。見つからなければ null */
export function getFundSymbol(fundName: string | null | undefined): string | null {
  return NORMALIZED_FUND_MAP.get((fundName ?? "").normalize("NFKC")) ?? null
}

/**
 * SBI証券CSVの日付を YYYY-MM-DD にする。空なら null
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

/**
 * CSVのバイト列を文字列にする。UTF-8でなければCP932（WHATWGのShift_JIS）として読む
 * - UTF-8は fatal で厳格に判定する。不正なバイトを置換文字にして通すと、CP932のCSVが文字化けしたまま取り込まれる
 */
export function decodeCsvContent(content: Uint8Array): string {
  for (const encoding of ["utf-8", "shift_jis"]) {
    try {
      return new TextDecoder(encoding, { fatal: true }).decode(content)
    } catch {}
  }
  throw new Error("CSVの文字コードがutf-8でもcp932でもありません")
}

/** 行に分ける（改行コードは問わない） */
export function splitLines(text: string): string[] {
  return text.split(/\r\n|\r|\n/)
}

/** 差分検出用の日付キー。タイムゾーン付きはJSTの日付、無いものは書かれている日付 */
export function dateKey(dateTime: string): string {
  return jstDate(dateTime)
}

/** 差分検出のための多重集合の差。parsed から existing と同じキーを件数分だけ取り除く */
export function subtractByKey<T>(parsed: T[], existingKeys: string[], keyOf: (item: T) => string): T[] {
  // Pythonの Counter の差と同じく、キーごとに最初に現れた要素を残り件数ぶん返す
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
