/** CSVインポート（約定履歴）のテスト */
import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import {
  applyUsdjpyRates,
  detectNewTransactions,
  type ParsedTransaction,
  parseCsvContent,
} from "../../src/services/csv-import.ts"
import expected from "./fixtures/sbi-samples-expected.json" with { type: "json" }

const SAMPLES_DIR = new URL("../../../../samples/sbi_export_file/", import.meta.url)
const encode = (text: string) => new TextEncoder().encode(text)

function parsedTransaction(overrides: Partial<ParsedTransaction>): ParsedTransaction {
  return {
    symbol: "TEST",
    name: "テスト株式 TEST / NASDAQ",
    transaction_type: "買付",
    quantity: 10.0,
    price: null,
    usd_price: 100.0,
    account_type: "NISA(成長投資枠)",
    fee: 0.0,
    tax: 0.0,
    transaction_date: "2024-01-30T00:00:00+09:00",
    settlement_date: null,
    settlement_currency: null,
    ...overrides,
  }
}

/** 既存取引（DBの transactions 行） */
function existingTransaction(tx: ParsedTransaction) {
  return {
    ...tx,
    price: tx.price ?? 0,
    transaction_type: tx.transaction_type === "買付" ? ("buy" as const) : ("sell" as const),
  }
}

describe("parseCsvContent", () => {
  it("円建てCSVをパースできる", () => {
    const csv = `約定日,銘柄,銘柄コード,市場,取引,預り,課税,約定数量,約定単価,手数料/諸経費等,税額,受渡日,受渡金額/決済損益
2024/01/30,テスト株式,1234,東証,株式現物買,NISA(成),--,100,1000,0,0,2024/02/01,100000`

    const { transactions, errors } = parseCsvContent(encode(csv))

    expect(errors).toEqual([])
    expect(transactions).toHaveLength(1)
    expect(transactions[0]).toMatchObject({
      symbol: "1234",
      name: "テスト株式",
      transaction_type: "買付",
      quantity: 100.0,
      price: 1000.0,
      usd_price: null,
      account_type: "NISA(成長投資枠)",
      fee: 0.0,
      tax: 0.0,
      transaction_date: "2024-01-30T00:00:00+09:00",
      settlement_date: "2024-02-01",
    })
  })

  it("外貨建てCSV（実際のSBI証券フォーマット: YYYY年MM月DD日形式）をパースできる", () => {
    const csv = `国内約定日,通貨,銘柄名,取引,預り区分,約定数量,約定単価,国内受渡日,受渡金額
"2024年01月30日",日本円,テスト株式 TEST / NASDAQ,買付,NISA,10,100,24/02/01,15000`

    const { transactions, errors } = parseCsvContent(encode(csv))

    expect(errors).toEqual([])
    expect(transactions).toHaveLength(1)
    expect(transactions[0]).toMatchObject({
      symbol: "TEST",
      transaction_type: "買付",
      quantity: 10.0,
      price: 1500.0,
      usd_price: 100.0,
      account_type: "NISA(成長投資枠)",
      transaction_date: "2024-01-30T00:00:00+09:00",
      settlement_date: "2024-02-01",
    })
  })

  it("外貨決済の米国株CSVはUSD単価を保持し、円建て単価は未補完にする", () => {
    const csv = `国内約定日,通貨,銘柄名,取引,預り区分,約定数量,約定単価,国内受渡日,受渡金額
"2024年01月30日",米国ドル,テスト株式 TEST / NASDAQ,買付,NISA,10,100,24/02/01,1000`

    const { transactions, errors } = parseCsvContent(encode(csv))

    expect(errors).toEqual([])
    expect(transactions).toHaveLength(1)
    expect(transactions[0]).toMatchObject({
      symbol: "TEST",
      quantity: 10.0,
      price: null,
      usd_price: 100.0,
      settlement_currency: "米国ドル",
    })
  })

  it("未対応通貨の外貨建てCSVは約定単価を円単価として扱わない", () => {
    const csv = `国内約定日,通貨,銘柄名,取引,預り区分,約定数量,約定単価,国内受渡日,受渡金額
"2024年01月30日",ユーロ,テスト株式 TEST / NASDAQ,買付,NISA,10,100,24/02/01,1000`

    const { transactions, errors } = parseCsvContent(encode(csv))
    const converted = applyUsdjpyRates(transactions, new Map())

    expect(errors).toEqual([])
    expect(converted.transactions).toEqual([])
    expect(converted.errors).toHaveLength(1)
    expect(converted.errors[0]).toContain("円建て単価を計算できません")
  })

  it("投資信託CSVの口数を1万口単位に直す", () => {
    const csv = `約定日,銘柄,銘柄コード,市場,取引,預り,課税,約定数量,約定単価,手数料/諸経費等,税額,受渡日,受渡金額/決済損益
2024/01/30,eMAXIS Slim 全世界株式(オール・カントリー),--,--,投信金額買付,NISA(つ),--,50000,20000,0,0,2024/02/01,100000000`

    const { transactions } = parseCsvContent(encode(csv))

    expect(transactions).toHaveLength(1)
    expect(transactions[0].symbol).toBe("JP90C000H1T1")
    expect(transactions[0].quantity).toBe(5.0) // 50000口 / 10000 = 5口
  })

  it("形式外の取引をスキップする", () => {
    const csv = `約定日,銘柄,銘柄コード,市場,取引,預り,課税,約定数量,約定単価,手数料/諸経費等,税額,受渡日,受渡金額/決済損益
2024/01/30,テスト株式,1234,東証,配当金受取,特定,--,0,0,0,0,2024/02/01,1000`

    const { transactions, errors } = parseCsvContent(encode(csv))

    expect(transactions).toEqual([])
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain("形式外の取引")
  })

  it("取引として登録できない預り区分の行をスキップする", () => {
    const csv = `約定日,銘柄,銘柄コード,市場,取引,預り,課税,約定数量,約定単価,手数料/諸経費等,税額,受渡日,受渡金額/決済損益
2024/01/30,テスト株式,1234,東証,株式現物買,一般,--,100,1000,0,0,2024/02/01,100000`

    const { transactions, errors } = parseCsvContent(encode(csv))

    expect(transactions).toEqual([])
    expect(errors).toEqual(["スキップ: 預り区分不明（一般） - テスト株式"])
  })

  describe("不正な値の行は取り込まず、理由を記録する", () => {
    const header =
      "約定日,銘柄,銘柄コード,市場,取引,預り,課税,約定数量,約定単価,手数料/諸経費等,税額,受渡日,受渡金額/決済損益"
    it.each([
      [
        "数量が数値でない",
        "2024/01/30,テスト株式,1234,東証,株式現物買,特定,--,abc,1000,0,0,2024/02/01,1",
        "数値として解釈できません: abc",
      ],
      [
        "数量が空",
        "2024/01/30,テスト株式,1234,東証,株式現物買,特定,--,,1000,0,0,2024/02/01,1",
        "数量が空です",
      ],
      [
        "単価が空",
        "2024/01/30,テスト株式,1234,東証,株式現物買,特定,--,100,--,0,0,2024/02/01,1",
        "約定単価が空です",
      ],
      ["約定日が空", ",テスト株式,1234,東証,株式現物買,特定,--,100,1000,0,0,2024/02/01,1", "約定日が空です"],
      [
        "約定日が日付でない",
        "2024/13/40,テスト株式,1234,東証,株式現物買,特定,--,100,1000,0,0,2024/02/01,1",
        "日付として解釈できません",
      ],
      [
        "手数料が数値でない",
        "2024/01/30,テスト株式,1234,東証,株式現物買,特定,--,100,1000,x,0,2024/02/01,1",
        "数値として解釈できません: x",
      ],
    ])("%s", (_, row, reason) => {
      const ok = "2024/01/30,正常株式,5678,東証,株式現物買,特定,--,100,1000,0,0,2024/02/01,100000"

      const { transactions, errors } = parseCsvContent(encode(`${header}\n${row}\n${ok}`))

      expect(transactions.map((tx) => tx.symbol)).toEqual(["5678"])
      expect(errors).toHaveLength(1)
      expect(errors[0]).toContain(reason)
      expect(errors[0]).toContain("テスト株式")
    })

    it("外貨建ての円決済で受渡金額が空", () => {
      const csv = `国内約定日,通貨,銘柄名,取引,預り区分,約定数量,約定単価,国内受渡日,受渡金額
"2024年01月30日",日本円,テスト株式 TEST / NASDAQ,買付,NISA,10,100,24/02/01,`

      const { transactions, errors } = parseCsvContent(encode(csv))

      expect(transactions).toEqual([])
      expect(errors).toEqual(["スキップ: 受渡金額が空です - テスト株式 TEST / NASDAQ"])
    })
  })

  it("必要な列が欠けたCSVは全体を拒否する（欠けた列を0として取り込まない）", () => {
    const csv = `約定日,銘柄,銘柄コード,市場,取引,預り,課税,約定単価,手数料/諸経費等,税額,受渡日,受渡金額/決済損益
2024/01/30,テスト株式,1234,東証,株式現物買,特定,--,1000,0,0,2024/02/01,100000`

    expect(() => parseCsvContent(encode(csv))).toThrow("CSVに必要な列がありません: 約定数量")
  })

  it("UTF-8でもCP932でもデコードできないバイト列はエラー", () => {
    expect(() => parseCsvContent(Uint8Array.from([0x80, 0x81, 0xc0, 0xc1, 0xfe, 0xff]))).toThrow(
      "CSVの文字コード"
    )
  })

  it("ヘッダーが無ければエラー", () => {
    expect(() => parseCsvContent(encode("2024/01/30,テスト株式,1234"))).toThrow(
      "ヘッダが見つかりませんでした"
    )
  })

  // SBI証券からエクスポートした実サンプル（CP932）。期待値は現行のPython実装の出力
  it.each([
    ["円建て口座", "SaveFile_000001_000137.csv", 15],
    ["外貨建て口座", "yakujo20260201135112.csv", 13],
  ] as const)("SBI証券の%sの実サンプル（CP932）を、現行実装と同じ結果にパースできる", (_, file, count) => {
    const result = parseCsvContent(readFileSync(new URL(file, SAMPLES_DIR)))

    expect(result.errors).toEqual([])
    expect(result.transactions).toHaveLength(count)
    expect(result).toEqual(expected[file])
  })

  it("外貨建て口座の実サンプルには外貨決済の取引が含まれる", () => {
    const { transactions } = parseCsvContent(readFileSync(new URL("yakujo20260201135112.csv", SAMPLES_DIR)))

    expect(transactions.some((tx) => tx.settlement_currency === "米国ドル")).toBe(true)
  })
})

describe("applyUsdjpyRates", () => {
  const usdSettled = parsedTransaction({ settlement_currency: "米国ドル" })

  it("外貨決済の米国株取引に約定日の為替で円建て単価を補完する", () => {
    const { transactions, errors } = applyUsdjpyRates([usdSettled], new Map([["2024-01-30", 150.25]]))

    expect(errors).toEqual([])
    expect(transactions[0].price).toBe(15025.0)
  })

  it("約定日の為替がない場合は直前日の為替で円建て単価を補完する", () => {
    const { transactions, errors } = applyUsdjpyRates([usdSettled], new Map([["2024-01-29", 149.5]]))

    expect(errors).toEqual([])
    expect(transactions[0].price).toBe(14950.0)
  })

  it("為替が取れない外貨決済行はスキップする", () => {
    const { transactions, errors } = applyUsdjpyRates([usdSettled], new Map())

    expect(transactions).toEqual([])
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain("為替レート不明")
  })
})

describe("detectNewTransactions", () => {
  it("登録済みの取引を除いた新規取引だけを返す", () => {
    const parsed = [
      parsedTransaction({
        symbol: "1234",
        name: "テスト株式",
        quantity: 100.0,
        price: 1000.0,
        usd_price: null,
      }),
      parsedTransaction({
        symbol: "5678",
        name: "テスト株式2",
        quantity: 50.0,
        price: 2000.0,
        usd_price: null,
        account_type: "特定",
        fee: 100.0,
        tax: 10.0,
        transaction_date: "2024-02-01T00:00:00+09:00",
      }),
    ]
    const existing = [existingTransaction(parsed[0])]

    const newTransactions = detectNewTransactions(parsed, existing)

    // 1234は既存なので除外され、5678のみ新規として検出される
    expect(newTransactions.map((tx) => tx.symbol)).toEqual(["5678"])
  })

  it("取引が無ければ新規も無い", () => {
    expect(detectNewTransactions([], [])).toEqual([])
  })

  it("外貨建て取引で円建てpriceが変わっても、USD単価が同じなら登録済みと判断する", () => {
    // 外貨建てCSVの円建てprice（受渡金額/数量）はエクスポートごとに為替で変わる
    const parsed = [
      parsedTransaction({
        symbol: "MSFT",
        name: "マイクロソフト",
        quantity: 1.0,
        price: 73063.0,
        usd_price: 477.535,
        transaction_date: "2026-01-28T00:00:00+09:00",
      }),
    ]
    // DBには以前の為替レートで計算されたpriceで保存済み
    const existing = [existingTransaction({ ...parsed[0], price: 72000.0 })]

    expect(detectNewTransactions(parsed, existing)).toEqual([])
  })

  it("同口座・同日・同銘柄・同額の2回約定が差分で潰れず保持されること", () => {
    const tx = parsedTransaction({
      symbol: "1234",
      name: "テスト株式",
      price: 1000.0,
      usd_price: null,
      account_type: "NISA(つみたて投資枠)",
      transaction_date: "2027-01-15T00:00:00+09:00",
      settlement_date: "2027-01-19",
    })

    // 既存0件なら2件とも新規
    expect(detectNewTransactions([tx, { ...tx }], [])).toHaveLength(2)
    // 既存1件なら残り1件が新規
    expect(detectNewTransactions([tx, { ...tx }], [existingTransaction(tx)])).toHaveLength(1)
  })

  it("同日・同銘柄の売買は、預り区分にかかわらず買付→売却の順に並べる", () => {
    // 現行のPython実装は "buy" と比較していたため、文字コード順で預り区分が先に効き、
    // 「NISA(成長投資枠)」の売却が「特定」の買付より前に並んでいた
    const buy = parsedTransaction({ symbol: "1234", account_type: "特定", price: 1000.0, usd_price: null })
    const sell = parsedTransaction({
      symbol: "1234",
      transaction_type: "売却",
      account_type: "NISA(成長投資枠)",
      price: 1200.0,
      usd_price: null,
    })

    const ordered = detectNewTransactions([sell, buy], [])

    expect(ordered.map((tx) => tx.transaction_type)).toEqual(["買付", "売却"])
  })
})
