// APIの日時はJSTの `+09:00` 付きISO 8601文字列で統一する（Pythonのisoformatと同じ表記）
// Dateはミリ秒までしか持てないため、秒未満の桁は文字列のまま引き継ぐ

const JST_OFFSET_MS = 9 * 60 * 60 * 1000
const TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\.(\d+))?)?(Z|[+-]\d{2}(?::?\d{2})?)?$/

type Instant = { utcSeconds: number; micros: number }

function parseInstant(text: string, naiveOffsetMs: number): Instant {
  const m = TIMESTAMP.exec(text.trim())
  if (!m) throw new Error(`日時として解釈できません: ${text}`)
  const [, y, mo, d, h = "00", mi = "00", s = "00", fraction = "", offset] = m
  const wallMs = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s))
  const offsetMs = offset === undefined ? naiveOffsetMs : parseOffset(offset)
  return { utcSeconds: (wallMs - offsetMs) / 1000, micros: Number(fraction.slice(0, 6).padEnd(6, "0")) }
}

function parseOffset(offset: string): number {
  if (offset === "Z") return 0
  const sign = offset.startsWith("-") ? -1 : 1
  const digits = offset.slice(1).replace(":", "")
  return sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2) || "0")) * 60 * 1000
}

function formatJst({ utcSeconds, micros }: Instant): string {
  const wall = new Date(utcSeconds * 1000 + JST_OFFSET_MS).toISOString().slice(0, 19)
  return `${wall}${micros ? `.${String(micros).padStart(6, "0")}` : ""}+09:00`
}

/** 任意の日時をJSTへ変える。タイムゾーンが無いものはUTCとして扱う（DBの値はすべてタイムゾーン付き） */
export function toJstIso(text: string): string {
  return formatJst(parseInstant(text, 0))
}

/** リクエストの日時入力をJSTとして解釈する。タイムゾーンが無いものはJSTの壁時計として扱う */
export function fromJstInput(text: string): string {
  return formatJst(parseInstant(text, JST_OFFSET_MS))
}

/** 現在のJST時刻 */
export function nowJst(): string {
  const ms = Date.now()
  return formatJst({ utcSeconds: Math.floor(ms / 1000), micros: (ms % 1000) * 1000 })
}

/** 並べ替え用の比較値（マイクロ秒）。タイムゾーンが無いものはJSTとして扱う */
export function epochMicros(text: string): number {
  const { utcSeconds, micros } = parseInstant(text, JST_OFFSET_MS)
  return utcSeconds * 1_000_000 + micros
}

/**
 * JSTでの日付（YYYY-MM-DD）
 * - タイムゾーンが無いものは、書かれている日付をそのまま使う（CSVの日付やテストの入力）
 */
export function jstDate(text: string): string {
  return fromJstInput(text).slice(0, 10)
}

/** JSTの今日（YYYY-MM-DD） */
export function todayJst(): string {
  return nowJst().slice(0, 10)
}

/** 日付（YYYY-MM-DD）に日数を足す。負数で遡る */
export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number)
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10)
}

/** 外部API用の日付範囲（JSTの今日と days_back 日前） */
export function getDateRangeForApi(daysBack = 7): [start: string, end: string] {
  const end = todayJst()
  return [addDays(end, -daysBack), end]
}
