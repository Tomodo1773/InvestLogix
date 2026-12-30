import { describe, expect, it } from "vitest"
import { parseFiniteNumber, roundHalfEven } from "../../src/utils/number.ts"

describe("roundHalfEven（Pythonの round と同じ結果）", () => {
  // 期待値は Python の round(value, digits) の出力
  it.each([
    [2.675, 2, 2.67], // 2進では 2.67499… なので切り捨て
    [1.005, 2, 1.0], // 1.00499…
    [0.125, 2, 0.12], // ちょうど半分は偶数へ
    [0.375, 2, 0.38],
    [2.5, 0, 2],
    [3.5, 0, 4],
    [-2.675, 2, -2.67],
    [-0.125, 2, -0.12],
    [1.23455, 4, 1.2346], // 1.234550000…01
    [1.00005, 4, 1.0001],
    [477.535, 4, 477.535],
    [73063.0, 2, 73063.0],
    [0.1 + 0.2, 2, 0.3],
  ])("round(%d, %d) == %d", (value, digits, expected) => {
    expect(roundHalfEven(value, digits)).toBe(expected)
  })
})

describe("parseFiniteNumber", () => {
  it.each([
    ["123", 123],
    ["1,234.56", 1234.56],
    [" -5 ", -5],
    ["1e3", 1000],
    [42, 42],
  ])("%j を数値として読む", (value, expected) => {
    expect(parseFiniteNumber(value)).toBe(expected)
  })

  it.each([
    null,
    undefined,
    "",
    "abc",
    "0x10",
    "1.2.3",
    "Infinity",
    Number.NaN,
    Number.POSITIVE_INFINITY,
    true,
  ])("%j は数値として読まない", (value) => {
    expect(() => parseFiniteNumber(value)).toThrow("数値として解釈できません")
  })
})
