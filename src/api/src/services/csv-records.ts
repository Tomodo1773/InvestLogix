import { parse } from "csv-parse/sync"

/**
 * ヘッダー行から下をCSVとして読み、列名→値の行にする
 * - 値はすべて文字列のまま（数値・日付の解釈は呼び出し側で行う）。空欄は "" になる
 * - 列数が足りない行も受け付ける（pandasのread_csvと同じく、欠けた列は undefined）
 */
export function readCsvRecords(lines: string[], headerIndex: number): Record<string, string | undefined>[] {
  return parse(lines.slice(headerIndex).join("\n"), {
    columns: true,
    skip_empty_lines: true,
    relax_column_count: true,
  })
}
