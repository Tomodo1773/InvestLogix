/**
 * 銘柄マスター（stocks と日米の詳細）の登録・更新・削除
 * 銘柄の属性は外部APIから取る（日本株: J-Quants、米国株: Alpha Vantage、投資信託: 運用会社API）
 */
import { eq } from "drizzle-orm"
import type { Executor, Tx } from "../db/index.ts"
import { stockJpxDetails, stocks, stockUsDetails } from "../db/schema.ts"
import { errorMessage, logger } from "../logger.ts"
import { fetchUsStockOverview, fetchUsStockSearch } from "./alphavantage.ts"
import { getFundCurrency } from "./csv-utils.ts"
import { StockNotFoundError } from "./errors.ts"
import { fetchInvestmentTrustDetails } from "./investment-trust.ts"
import { getCompanyInfo } from "./jquants.ts"

type Stock = typeof stocks.$inferSelect
type StockValues = Omit<typeof stocks.$inferInsert, "symbol" | "last_updated">
type JpxValues = Omit<typeof stockJpxDetails.$inferInsert, "symbol" | "last_updated">
type UsValues = Omit<typeof stockUsDetails.$inferInsert, "symbol">

/** 外部APIから取った銘柄の属性。詳細は日本株・米国株（個別株）だけが持つ */
type StockAttributes = { stock: StockValues; jpx?: JpxValues; us?: UsValues }

// Alpha Vantage 無料枠の「1秒に1リクエスト」を超えないよう、続けて呼ぶ前に待つ
const ALPHAVANTAGE_INTERVAL_MS = 1200

const isInvestmentTrust = (symbol: string) => /^JP[0-9A-Z]{10}$/.test(symbol)
const isJapaneseStock = (symbol: string) => /^[0-9]{4}$/.test(symbol)
const isUsStock = (symbol: string) => /^[A-Z]{1,5}$/.test(symbol)

async function fetchInvestmentTrustAttributes(
  symbol: string,
  fallbackCurrency = "JPY"
): Promise<StockAttributes> {
  const { name } = await fetchInvestmentTrustDetails(symbol)
  const mappedCurrency = getFundCurrency(symbol)
  if (!mappedCurrency) {
    logger.warning("未登録の投資信託のため通貨をフォールバックします", {
      action: "external_io",
      symbol,
      fund_name: name,
      currency: fallbackCurrency,
    })
  }
  const currency = mappedCurrency ?? fallbackCurrency
  return { stock: { name, name_en: "", market: "JPX", security_type: "FUND", currency } }
}

async function fetchJapaneseStockAttributes(symbol: string): Promise<StockAttributes> {
  const company = await getCompanyInfo(symbol)
  if (!company?.CoName) {
    logger.error("企業情報が取得できませんでした", { action: "external_io", symbol })
    throw new StockNotFoundError(`Company information not found for symbol: ${symbol}`)
  }
  const text = (value: string | number | null | undefined) => (value == null ? null : String(value))
  return {
    stock: {
      name: String(company.CoName),
      name_en: text(company.CoNameEn),
      market: "JPX",
      security_type: "STOCK",
      currency: "JPY",
    },
    jpx: {
      sector_17_code: text(company.S17),
      sector_17_name: text(company.S17Nm),
      sector_33_code: text(company.S33),
      sector_33_name: text(company.S33Nm),
      market_segment: String(company.MktNm),
      market_code: text(company.ScaleCat),
      market_name: text(company.MktNm),
      margin_trading: company.MarginCode === "1",
    },
  }
}

/** 個別株はOVERVIEWで取れる。取れないもの（ETF）は銘柄検索の先頭で代える */
async function fetchUsStockAttributes(symbol: string): Promise<StockAttributes> {
  const overview = await fetchUsStockOverview(symbol)
  if (Object.keys(overview).length) {
    const name = String(overview.Name)
    const market = String(overview.Exchange)
    const sector = String(overview.Sector ?? "")
    return {
      stock: { name, name_en: name, market, security_type: "STOCK", currency: "USD" },
      us: { gics_sector: sector, gics_industry: sector, sp500_component: false, market },
    }
  }

  await new Promise((resolve) => setTimeout(resolve, ALPHAVANTAGE_INTERVAL_MS))
  const [match] = ((await fetchUsStockSearch(symbol)).bestMatches ?? []) as Record<string, string>[]
  if (!match) {
    logger.error("Stock情報が見つかりませんでした", { action: "external_io", symbol })
    throw new StockNotFoundError(`Stock information not found for symbol: ${symbol}`)
  }
  const name = match["2. name"].trimEnd()
  return { stock: { name, name_en: name, market: match["4. region"], security_type: "ETF", currency: "USD" } }
}

function fetchStockAttributes(symbol: string, fallbackCurrency?: string): Promise<StockAttributes> {
  if (isInvestmentTrust(symbol)) return fetchInvestmentTrustAttributes(symbol, fallbackCurrency)
  if (isJapaneseStock(symbol)) return fetchJapaneseStockAttributes(symbol)
  if (isUsStock(symbol)) return fetchUsStockAttributes(symbol)
  throw new StockNotFoundError(`Invalid stock symbol format: ${symbol}`)
}

/** 銘柄と詳細を登録または上書きする */
async function saveStock(tx: Tx, symbol: string, { stock, jpx, us }: StockAttributes): Promise<Stock> {
  const [saved] = await tx
    .insert(stocks)
    .values({ symbol, ...stock })
    .onConflictDoUpdate({ target: stocks.symbol, set: stock })
    .returning()
  if (jpx) {
    await tx
      .insert(stockJpxDetails)
      .values({ symbol, ...jpx })
      .onConflictDoUpdate({ target: stockJpxDetails.symbol, set: jpx })
  }
  if (us) {
    await tx
      .insert(stockUsDetails)
      .values({ symbol, ...us })
      .onConflictDoUpdate({ target: stockUsDetails.symbol, set: us })
  }
  return saved
}

async function findStock(tx: Executor, symbol: string): Promise<Stock | undefined> {
  const [stock] = await tx.select().from(stocks).where(eq(stocks.symbol, symbol))
  return stock
}

/**
 * 銘柄を返す。未登録なら外部APIから属性を取って登録する
 * - 銘柄コードの形式が不正、または外部APIで見つからなければ StockNotFoundError
 */
export async function getOrCreateStock(tx: Tx, symbol: string): Promise<Stock> {
  const existing = await findStock(tx, symbol)
  if (existing) return existing

  // 外部APIの失敗だけを「銘柄が見つからない」として扱う。DBの失敗は500のまま返す
  let attributes: StockAttributes
  try {
    attributes = await fetchStockAttributes(symbol)
  } catch (error) {
    logger.error("Stockの作成に失敗しました", { action: "create", symbol, error: errorMessage(error) })
    if (error instanceof StockNotFoundError) throw error
    throw new StockNotFoundError(`Failed to get stock information: ${symbol}`, { cause: error })
  }
  const stock = await saveStock(tx, symbol, attributes)
  logger.info("Stockを登録しました", { action: "create", symbol, security_type: stock.security_type })
  return stock
}

/** 登録済みの銘柄を外部APIから取り直して更新する。未登録なら StockNotFoundError */
export async function refreshStock(tx: Tx, symbol: string): Promise<Stock> {
  const existing = await findStock(tx, symbol)
  if (!existing) throw new StockNotFoundError(`Stock not found: ${symbol}`)
  const stock = await saveStock(tx, symbol, await fetchStockAttributes(symbol, existing.currency))
  logger.info("Stockを更新しました", { action: "update", symbol })
  return stock
}

export function listStocks(tx: Executor, market?: string): Promise<Stock[]> {
  return tx
    .select()
    .from(stocks)
    .where(market ? eq(stocks.market, market) : undefined)
    .orderBy(stocks.symbol)
}

/** 銘柄と日米の詳細を削除する。未登録なら false */
export async function deleteStock(tx: Tx, symbol: string): Promise<boolean> {
  await tx.delete(stockJpxDetails).where(eq(stockJpxDetails.symbol, symbol))
  await tx.delete(stockUsDetails).where(eq(stockUsDetails.symbol, symbol))
  const deleted = await tx
    .delete(stocks)
    .where(eq(stocks.symbol, symbol))
    .returning({ symbol: stocks.symbol })
  if (deleted.length) logger.info("Stockを削除しました", { action: "delete", symbol })
  return deleted.length > 0
}
