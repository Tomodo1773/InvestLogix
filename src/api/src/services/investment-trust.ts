/**
 * 投資信託の銘柄名と基準価額を取得する
 *
 * 投信総合検索ライブラリーは自動取得を禁止しているため、公式APIがある三菱UFJアセットマネジメントの
 * ファンドはAPIから取得する。それ以外のファンドは代替の取得元が無いため、当面ライブラリーから取得する。
 */
import { type HTMLElement, parse } from "node-html-parser"
import { errorMessage, logger } from "../logger.ts"
import { ensureOk } from "./http.ts"

const MUFG_FUND_API_URL = "https://developer.am.mufg.jp/fund_information_latest/isin_cd/"
const TOUSHIN_LIB_URL = "https://toushin-lib.fwg.ne.jp/FdsWeb/FDST030000?isinCd="
const TIMEOUT_MS = 30_000

type MufgFund = { fund_name?: string; nav?: number | string | null }

const request = (url: string) => fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) })

/**
 * 三菱UFJアセットマネジメントの公式「投信情報API」からファンド情報を取得する
 * - 同社のファンド以外はHTTP 200のまま datasets が null で返るため null
 * - APIの障害で同社以外のファンドの取得まで止めないよう、取得失敗もログを残して null
 */
async function fetchMufgFund(symbol: string): Promise<MufgFund | null> {
  try {
    const body = await ensureOk(await request(`${MUFG_FUND_API_URL}${symbol}`), "三菱UFJ投信情報API").json()
    if (!body || typeof body !== "object" || !("datasets" in body)) throw new Error("datasets がありません")
    const datasets = (body as { datasets: MufgFund[] | null }).datasets
    return datasets?.[0] ?? null
  } catch (error) {
    logger.warning("三菱UFJ投信情報APIの取得に失敗しました", {
      action: "external_io",
      symbol,
      error: errorMessage(error),
    })
    return null
  }
}

/** 投信総合検索ライブラリーのファンド詳細ページを取得する */
async function fetchToushinLibPage(symbol: string): Promise<HTMLElement> {
  return parse(
    await ensureOk(await request(`${TOUSHIN_LIB_URL}${symbol}`), "投信総合検索ライブラリー").text()
  )
}

/** 投資信託の詳細情報。名前が取れなければ例外 */
export async function fetchInvestmentTrustDetails(symbol: string) {
  const fund = await fetchMufgFund(symbol)
  let name: string | null | undefined
  if (fund) {
    name = fund.fund_name
  } else {
    const page = await fetchToushinLibPage(symbol)
    name = page
      .querySelector("body > div:nth-of-type(4) > div > div > div:nth-of-type(1) > div:nth-of-type(1) > h3")
      ?.text.trim()
  }

  if (!name) {
    logger.error("投資信託の名前が取得できませんでした", { action: "external_io", symbol })
    throw new Error(`投資信託の名前が取得できませんでした: ${symbol}`)
  }
  return { name, market: null, industry: null }
}

/** 投資信託の基準価額。取得できなければ0 */
export async function getFundPrice(symbol: string): Promise<number> {
  try {
    const fund = await fetchMufgFund(symbol)
    if (fund && fund.nav !== null && fund.nav !== undefined) return Number(fund.nav)

    const priceSpan = (await fetchToushinLibPage(symbol)).querySelector("span.h3.font-weight-bold")
    if (!priceSpan?.text) throw new Error("基準価額の要素がページに見つかりません")
    const price = Number(priceSpan.text.replaceAll(",", "").replace("円", "").trim())
    if (Number.isNaN(price)) throw new Error(`基準価額を数値にできません: ${priceSpan.text}`)
    return price
  } catch (error) {
    logger.error("投資信託の基準価額取得に失敗しました", {
      action: "external_io",
      symbol,
      error: errorMessage(error),
    })
    return 0
  }
}
