type Severity = "DEBUG" | "INFO" | "WARNING" | "ERROR"
type Fields = Record<string, unknown>

/**
 * Cloud Run Logging が解釈する1行JSONで出す
 * - severity / message はCloud Loggingの予約キー。action などの項目は検索用にそのまま並べる
 * - 外部由来の文字列もJSON.stringifyでエスケープされるため、偽のログ行は作れない
 */
function write(severity: Severity, message: string, fields: Fields = {}) {
  const line = JSON.stringify({ severity, message, ...fields })
  if (severity === "ERROR" || severity === "WARNING") console.error(line)
  else console.log(line)
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export const logger = {
  debug: (message: string, fields?: Fields) => write("DEBUG", message, fields),
  info: (message: string, fields?: Fields) => write("INFO", message, fields),
  warning: (message: string, fields?: Fields) => write("WARNING", message, fields),
  error: (message: string, fields?: Fields) => write("ERROR", message, fields),
}
