/** 日時のJST変換のテスト */
import { describe, expect, expectTypeOf, it } from "vitest"
import { fromJstInput, getDateRangeForApi, nowJst, toJstIso } from "../../src/utils/datetime.ts"
import { jstDateTime } from "../../src/validation.ts"

const hourOf = (iso: string) => Number(iso.slice(11, 13))

describe("toJstIso", () => {
  it("UTC日時をJSTに変換できること", () => {
    expect(toJstIso("2024-01-01T00:00:00+00:00")).toBe("2024-01-01T09:00:00+09:00")
  })

  it("タイムゾーンなしはUTCとして解釈されJSTに変換されること", () => {
    const jst = toJstIso("2024-01-01T00:00:00")
    expect(jst.endsWith("+09:00")).toBe(true)
    expect(hourOf(jst)).toBe(9)
  })

  it("JST日時はそのまま返されること", () => {
    expect(toJstIso("2024-01-01T09:00:00+09:00")).toBe("2024-01-01T09:00:00+09:00")
  })

  it("null は受け付けないこと（型で排除する）", () => {
    expectTypeOf<null>().not.toExtend<Parameters<typeof toJstIso>[0]>()
  })

  it("DBの値（UTC）のマイクロ秒を残す", () => {
    expect(toJstIso("2026-12-30 15:30:00.123456+00")).toBe("2026-12-31T00:30:00.123456+09:00")
  })

  it("秒未満が無ければ付けない", () => {
    expect(toJstIso("2026-12-30 09:00:00+09")).toBe("2026-12-30T09:00:00+09:00")
  })
})

describe("fromJstInput", () => {
  it("タイムゾーンなしの文字列はJSTとして解釈されること", () => {
    expect(fromJstInput("2024-01-01T00:00:00")).toBe("2024-01-01T00:00:00+09:00")
  })

  it("UTCの文字列はJSTに変換されること", () => {
    expect(fromJstInput("2024-01-01T00:00:00Z")).toBe("2024-01-01T09:00:00+09:00")
  })

  it("null は受け付けないこと（型で排除する）", () => {
    expectTypeOf<null>().not.toExtend<Parameters<typeof fromJstInput>[0]>()
  })
})

describe("jstDateTime（取引・配当の入力）", () => {
  it("取引日時のタイムゾーンなし入力をJSTとして解釈すること", () => {
    const value = jstDateTime.parse("2024-01-01T09:00:00")
    expect(value).toBe("2024-01-01T09:00:00+09:00")
    expect(hourOf(value)).toBe(9)
  })

  it("支払日のタイムゾーンなし入力をJSTとして解釈すること", () => {
    const value = jstDateTime.parse("2024-03-15T00:00:00")
    expect(value).toBe("2024-03-15T00:00:00+09:00")
    expect(hourOf(value)).toBe(0)
  })

  it("日時として読めない入力は検証エラーにすること", () => {
    expect(jstDateTime.safeParse("2024/03/15").success).toBe(false)
  })
})

describe("JSTタイムゾーン境界", () => {
  it("JST 0:00 が正しく変換されること（UTC 前日15:00）", () => {
    expect(new Date("2024-01-01T00:00:00+09:00").toISOString()).toBe("2023-12-31T15:00:00.000Z")
  })

  it("月をまたぐJST境界が正しく処理されること", () => {
    const utc = new Date("2024-12-01T00:00:00+09:00").toISOString()
    expect(utc.slice(0, 10)).toBe("2024-11-30")
    // toJstIsoで戻すと元の12月1日になる
    expect(toJstIso(utc).slice(0, 10)).toBe("2024-12-01")
  })

  it("年をまたぐJST境界が正しく処理されること", () => {
    const utc = new Date("2024-01-01T00:00:00+09:00").toISOString()
    expect(utc.slice(0, 10)).toBe("2023-12-31")
    expect(toJstIso(utc).slice(0, 10)).toBe("2024-01-01")
  })
})

describe("nowJst", () => {
  it("JSTのオフセット付きの日時を返すこと", () => {
    expect(nowJst()).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{6})?\+09:00$/)
  })
})

describe("getDateRangeForApi", () => {
  const daysBetween = (start: string, end: string) => (Date.parse(end) - Date.parse(start)) / 86_400_000

  it("デフォルトで7日間の日付範囲を返すこと", () => {
    const [start, end] = getDateRangeForApi()
    expect(start).toHaveLength(10)
    expect(end).toHaveLength(10)
    expect([start[4], start[7], end[4], end[7]]).toEqual(["-", "-", "-", "-"])
    expect(daysBetween(start, end)).toBe(7)
  })

  it("指定した日数の日付範囲を返すこと", () => {
    const [start, end] = getDateRangeForApi(14)
    expect(daysBetween(start, end)).toBe(14)
  })

  it("YYYY-MM-DD形式で日付を返すこと", () => {
    const [start, end] = getDateRangeForApi(1)
    expect(start).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(end).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })
})
