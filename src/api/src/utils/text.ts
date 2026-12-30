/** 文字列をコード単位順で比べる（基本多言語面の文字ではPythonの文字列比較と同じ順） */
export function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}
