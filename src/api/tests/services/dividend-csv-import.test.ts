/** 配当金CSVインポートのテスト */
import { describe, expect, it } from "vitest"
import {
  detectNewDividends,
  type ParsedDividend,
  parseDividendCsvContent,
} from "../../src/services/dividend-csv-import.ts"

const encode = (text: string) => new TextEncoder().encode(text)
const HEADER = `"受渡日","口座","商品","銘柄名","数量","受取額(税引後・円)"`

describe("parseDividendCsvContent", () => {
  it("株式配当金CSVをパースできる", () => {
    const { dividends, errors } = parseDividendCsvContent(
      encode(`${HEADER}\n"2024/03/15","特定","株式","三菱商事 8058","100","25000"`)
    )

    expect(errors).toEqual([])
    expect(dividends).toHaveLength(1)
    expect(dividends[0]).toMatchObject({
      symbol: "8058",
      name: "三菱商事 8058",
      shares_owned: 100.0,
      total_amount: 25000.0,
      payment_date: "2024-03-15T00:00:00+09:00",
    })
  })

  it("投資信託分配金CSVの口数を1万口単位に直す", () => {
    const { dividends, errors } = parseDividendCsvContent(
      encode(
        `${HEADER}\n"2024/06/15","NISA","投資信託","eMAXIS Slim 全世界株式(オール・カントリー)","50000","1500"`
      )
    )

    expect(errors).toEqual([])
    expect(dividends).toHaveLength(1)
    expect(dividends[0]).toMatchObject({
      symbol: "JP90C000H1T1",
      shares_owned: 5.0, // 50000口 / 10000 = 5口
      payment_date: "2024-06-15T00:00:00+09:00",
    })
  })

  it("野村MRFを除外する", () => {
    const { dividends } = parseDividendCsvContent(
      encode(`${HEADER}\n"2024/03/15","特定","株式","野村MRF","100","10"`)
    )

    expect(dividends).toEqual([])
  })

  it("シンボル不明の銘柄をスキップする", () => {
    const { dividends, errors } = parseDividendCsvContent(
      encode(`${HEADER}\n"2024/03/15","特定","投資信託","未知のファンド","100","1000"`)
    )

    expect(dividends).toEqual([])
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain("シンボル不明")
  })

  it.each([
    [
      "数量が数値でない",
      `"2024/03/15","特定","株式","テスト 1234","abc","100"`,
      "数値として解釈できません: abc",
    ],
    ["数量が空", `"2024/03/15","特定","株式","テスト 1234","","100"`, "数量が空です"],
    ["受渡日が空", `"","特定","株式","テスト 1234","100","100"`, "受渡日が空です"],
    ["受取額が空", `"2024/03/15","特定","株式","テスト 1234","100","--"`, "受取額が空です"],
  ])("不正な値の行は取り込まず、理由を記録する（%s）", (_, row, reason) => {
    const ok = `"2024/03/15","特定","株式","三菱商事 8058","100","25000"`

    const { dividends, errors } = parseDividendCsvContent(encode(`${HEADER}\n${row}\n${ok}`))

    expect(dividends.map((d) => d.symbol)).toEqual(["8058"])
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain(reason)
  })

  it("必要な列が欠けたCSVは全体を拒否する", () => {
    const csv = `"受渡日","口座","商品","銘柄名","受取額(税引後・円)"\n"2024/03/15","特定","株式","三菱商事 8058","25000"`

    expect(() => parseDividendCsvContent(encode(csv))).toThrow("CSVに必要な列がありません: 数量")
  })

  it("UTF-8でもCP932でもデコードできないバイト列はエラー", () => {
    expect(() => parseDividendCsvContent(Uint8Array.from([0x80, 0x81, 0xc0, 0xc1, 0xfe, 0xff]))).toThrow(
      "CSVの文字コード"
    )
  })

  it("ヘッダーが無ければエラー", () => {
    expect(() => parseDividendCsvContent(encode("2024/03/15,特定,株式,テスト株式"))).toThrow(
      "ヘッダ行が見つかりませんでした"
    )
  })
})

describe("detectNewDividends", () => {
  const dividend = (
    symbol: string,
    name: string,
    date: string,
    shares: number,
    amount: number
  ): ParsedDividend => ({
    symbol,
    name,
    payment_date: `${date}T00:00:00+09:00`,
    shares_owned: shares,
    total_amount: amount,
  })

  it("登録済みの配当を除いた新規配当だけを返す", () => {
    const parsed = [
      dividend("8058", "三菱商事", "2024-03-15", 100.0, 25000.0),
      dividend("9984", "ソフトバンクグループ", "2024-06-15", 50.0, 2200.0),
    ]
    const existing = [
      {
        symbol: "8058",
        payment_date: "2024-03-15T00:00:00+09:00",
        shares_owned: 100.0,
        total_amount: 25000.0,
      },
    ]

    // 8058は既存なので除外され、9984のみ新規として検出される
    expect(detectNewDividends(parsed, existing).map((d) => d.symbol)).toEqual(["9984"])
  })

  it("配当が無ければ新規も無い", () => {
    expect(detectNewDividends([], [])).toEqual([])
  })
})
