/** CSV共通ユーティリティのテスト */
import { describe, expect, it } from "vitest"
import {
  decodeCsvLines,
  getFundCurrency,
  getFundSymbol,
  isEmpty,
  toNumber,
} from "../../src/services/csv-utils.ts"
import { jstDate } from "../../src/utils/datetime.ts"

describe("isEmpty", () => {
  it.each([
    ["空文字", ""],
    ["空白のみ", "   "],
    ["null", null],
    ["--", "--"],
    ["nan", "nan"],
    ["None", "None"],
  ])("空とみなす: %s", (_, value) => {
    expect(isEmpty(value)).toBe(true)
  })

  it("値があれば空ではない", () => {
    expect(isEmpty("abc")).toBe(false)
  })

  it("0は空ではない", () => {
    expect(isEmpty(0)).toBe(false)
  })
})

describe("toNumber", () => {
  it("数値", () => expect(toNumber("123")).toBe(123.0))
  it("カンマ区切り", () => expect(toNumber("1,234,567")).toBe(1234567.0))
  it("小数", () => expect(toNumber("1,234.56")).toBe(1234.56))
  it("空は0", () => expect(toNumber("")).toBe(0.0))
  it("空は既定値", () => expect(toNumber("", 99.9)).toBe(99.9))
  it("nullは0", () => expect(toNumber(null)).toBe(0.0))
})

describe("getFundSymbol", () => {
  it("完全一致", () => {
    expect(getFundSymbol("eMAXIS Slim 全世界株式(オール・カントリー)")).toBe("JP90C000H1T1")
  })

  it("全角括弧のバリエーションも正規化して一致する", () => {
    expect(getFundSymbol("ＳＢＩ・Ｓ・米国高配当株式ファンド（年４回決算型）")).toBe("JP90C000REE2")
  })

  it("未知のファンドは null", () => {
    expect(getFundSymbol("未知のファンド")).toBeNull()
  })

  it("空文字は null", () => {
    expect(getFundSymbol("")).toBeNull()
  })

  it("SBI米国高配当株式ファンドの各表記が同じシンボルにマッピングされること", () => {
    const variants = [
      "SBI・S・米国高配当株式ファンド(年4回決算型)",
      "ＳＢＩ・Ｓ・米国高配当株式ファンド(年４回決算型)",
      "ＳＢＩ・Ｓ・米国高配当株式ファンド（年４回決算型）",
    ]
    for (const variant of variants) {
      expect(getFundSymbol(variant), variant).toBe("JP90C000REE2")
    }
  })
})

describe("getFundCurrency", () => {
  it("代表的なファンドの通貨が正しく取れること", () => {
    expect(getFundCurrency("JP90C000J569")).toBe("USD")
    expect(getFundCurrency("JP90C000PZX1")).toBe("INR")
    expect(getFundCurrency("JP90C000ENA9")).toBe("JPY")
  })

  it("未登録のシンボルは null", () => {
    expect(getFundCurrency("JP90C000XXXX")).toBeNull()
  })
})

describe("decodeCsvContent", () => {
  it("UTF-8", () => {
    const lines = decodeCsvLines(new TextEncoder().encode("日本語,テスト\n1,2"))
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain("日本語")
  })

  it("CP932", () => {
    // "日本語,テスト\n1,2" をCP932で表したバイト列
    const content = Uint8Array.from([
      0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea, 0x2c, 0x83, 0x65, 0x83, 0x58, 0x83, 0x67, 0x0a, 0x31, 0x2c, 0x32,
    ])
    const lines = decodeCsvLines(content)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain("日本語")
  })

  it("UTF-8でもCP932でもデコードできない不正なバイト列はエラー", () => {
    const content = Uint8Array.from([0x80, 0x81, 0xc0, 0xc1, 0xfe, 0xff])
    expect(() => decodeCsvLines(content)).toThrow("CSVの文字コード")
  })
})

describe("差分検出の日付キー（jstDate）", () => {
  it("タイムゾーンなしは書かれた日付のまま", () => {
    expect(jstDate("2024-01-15T00:00:00")).toBe("2024-01-15")
  })

  it("UTCはJSTへ変換してから日付を取る", () => {
    // UTCからJSTへ変換されるので、日付が変わる可能性がある
    expect(jstDate("2024-01-15T10:00:00+00:00").startsWith("2024-01-15")).toBe(true)
  })

  it("JSTの深夜も同じ日付", () => {
    expect(jstDate("2024-01-15T23:00:00+09:00")).toBe("2024-01-15")
  })
})
