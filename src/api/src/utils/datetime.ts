const JST_OFFSET_MS = 9 * 60 * 60 * 1000
const PG_TIMESTAMPTZ = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d+)?([+-]\d{2})(?::?(\d{2}))?$/

/**
 * PostgreSQLのtimestamptzの文字列表現を、JSTの `+09:00` 付きISO 8601へ変える
 * - 接続のTimeZone設定に依らず同じ結果にする
 * - Dateはミリ秒までしか持てないため、秒未満の桁は元の文字列から引き継ぐ（Pythonのisoformatと同じ表記）
 */
export function toJstIso(pgText: string): string {
  const m = PG_TIMESTAMPTZ.exec(pgText)
  if (!m) throw new Error(`timestamptzとして解釈できません: ${pgText}`)
  const [, day, time, fraction, offsetHour, offsetMinute = "00"] = m
  const utcMs = Date.parse(`${day}T${time}Z`) - offsetToMs(offsetHour, offsetMinute)
  const jst = new Date(utcMs + JST_OFFSET_MS).toISOString().slice(0, 19)
  // Pythonのisoformatと同じく、秒未満があれば6桁で書く
  return `${jst}${fraction?.padEnd(7, "0") ?? ""}+09:00`
}

function offsetToMs(hour: string, minute: string): number {
  const sign = hour.startsWith("-") ? -1 : 1
  return sign * (Math.abs(Number(hour)) * 60 + Number(minute)) * 60 * 1000
}
