/**
 * 小数点以下 digits 桁に丸める。ちょうど半分のときは偶数へ寄せる（numpy / Python の round と同じ）
 * Math.round は常に切り上げるため、CSVの差分検出キーが現行とずれないようにここで揃える
 */
export function roundHalfEven(value: number, digits: number): number {
  const scale = 10 ** digits
  const scaled = value * scale
  const floor = Math.floor(scaled)
  const diff = scaled - floor
  const rounded = diff > 0.5 || (diff === 0.5 && floor % 2 !== 0) ? floor + 1 : floor
  return rounded / scale
}
