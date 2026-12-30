/**
 * Pythonの round(value, digits) と同じ結果を返す
 * - 浮動小数点数が表す正確な10進値を、最も近い digits 桁の10進数へ丸める（2.675 は 2.67499… なので 2.67）
 * - 正確にちょうど半分のときだけ偶数へ寄せる（0.125 → 0.12）
 * 既存データとのCSV差分検出キーを一致させるため、Math.round や「10^n 倍して丸める」方式は使わない
 */
export function roundHalfEven(value: number, digits: number): number {
  if (!Number.isFinite(value) || Math.abs(value) >= 1e21) return value
  // toFixed は正確な10進値を丸める。100桁あれば、ちょうど半分になりうる値の展開はすべて収まる
  const [integer, fraction] = Math.abs(value).toFixed(100).split(".")
  const rest = fraction.slice(digits)
  const isTie = rest[0] === "5" && /^0*$/.test(rest.slice(1))
  if (!isTie) return Number(value.toFixed(digits))

  // toFixed はちょうど半分を0から遠い側へ丸めるので、切り捨てた末尾が偶数なら切り捨てを採る
  const truncated = `${integer}.${fraction.slice(0, digits)}`
  const lastDigit = Number((digits ? fraction.slice(0, digits) : integer).at(-1))
  if (lastDigit % 2 === 0) return Math.sign(value) * Number(truncated)
  return Number(value.toFixed(digits))
}

const DECIMAL = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/

/**
 * 外部の値（CSVのセル・APIの応答）を有限の数値として読む。読めなければ例外
 * - Pythonの float() と同じく、null・空文字・"abc"・"0x10" などを0として通さない
 * - 桁区切りのカンマは取り除く
 */
export function parseFiniteNumber(value: unknown): number {
  const num =
    typeof value === "number"
      ? value
      : typeof value === "string" && DECIMAL.test(value.replaceAll(",", "").trim())
        ? Number(value.replaceAll(",", "").trim())
        : Number.NaN
  if (!Number.isFinite(num)) throw new Error(`数値として解釈できません: ${String(value)}`)
  return num
}
