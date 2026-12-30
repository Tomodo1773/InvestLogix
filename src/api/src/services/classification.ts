import { zodTextFormat } from "openai/helpers/zod"
import { z } from "zod"
import { config } from "../config.ts"
import { errorMessage, logger } from "../logger.ts"
import { openaiClient } from "./openai-client.ts"

const SYSTEM_PROMPT =
  "投資信託のファンド名から、主要な投資対象の通貨エクスポージャーを判定してください。" +
  "ISO 4217の3文字通貨コードで回答してください。" +
  "複数通貨に分散している場合は、最も比率の高い通貨を選んでください。" +
  "全世界株式など特定通貨に偏らない場合はUSDとしてください。"

/** AI分類の構造化出力スキーマ */
const currencyClassification = z.object({ currency: z.string() })

/**
 * 投資信託のファンド名から通貨エクスポージャー（ISO 4217。例: "USD"）を分類する
 * - API未設定・エラー時は "JPY"
 */
export async function classifyFundCurrency(fundName: string): Promise<string> {
  if (!config.OPENAI_API_KEY) {
    logger.warning("OPENAI_API_KEYが未設定のため通貨分類をスキップします", {
      action: "external_io",
      fund_name: fundName,
    })
    return "JPY"
  }

  try {
    logger.info("OpenAIに通貨分類リクエストを送信します", { action: "external_io", fund_name: fundName })
    const response = await openaiClient().responses.parse({
      model: "gpt-5.4-mini",
      instructions: SYSTEM_PROMPT,
      input: fundName,
      text: { format: zodTextFormat(currencyClassification, "currency_classification") },
    })
    const currency = response.output_parsed?.currency
    if (!currency) throw new Error("構造化出力が空でした")
    logger.info("通貨分類完了", { action: "external_io", fund_name: fundName, currency })
    return currency
  } catch (error) {
    logger.error("通貨分類失敗、JPYにフォールバック", {
      action: "external_io",
      fund_name: fundName,
      error: errorMessage(error),
    })
    return "JPY"
  }
}
