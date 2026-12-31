/**
 * 週次騰落率ランキングの「変動理由」を Gemini 4 Neon + Google 検索グラウンディングで生成する
 * Slack週次レポートに差し込むセクション別テキストと検索根拠を生成する。
 */
import { GoogleGenAI, type GroundingMetadata, ThinkingLevel } from "@google/genai"
import { z } from "zod"
import { config } from "../config.ts"
import { errorMessage, logger } from "../logger.ts"
import type { StockWeeklyPerformance } from "../types.ts"
import { todayJst } from "../utils/datetime.ts"

export const GEMINI_MODEL = "gemini-4-neon"
const MAX_OVERVIEW_CHARS = 400
const MAX_SECTION_CHARS = 450
const MAX_SEARCH_QUERIES = 5
const MAX_SOURCES = 6
// Cloud Run HTTP上限（300秒）の内側に前後処理の余白を残すため、リトライ込みの上限を180秒に抑える
const ATTEMPT_TIMEOUT_MS = 120_000
const TOTAL_TIMEOUT_MS = 180_000

const CHANGE_REASON_SCHEMA = z.object({
  market_overview: z
    .string()
    .describe(
      "その週のマーケット全体の地合い（日経平均、主要セクター、マクロ要因とポートフォリオの位置づけ）。400文字以内の散文。"
    ),
  top_commentary: z
    .string()
    .describe(
      "上昇トップ銘柄の具体的な材料（決算、格上げ、M&A、需給等）。同テーマ・セクターは束ねて描く。450文字以内の散文。"
    ),
  bottom_commentary: z
    .string()
    .describe(
      "下落ワースト銘柄の主因と、可能ならテーマローテーション等の解釈の補助線。同テーマは束ねて描く。450文字以内の散文。"
    ),
})

const CHANGE_REASON_JSON_SCHEMA = z.toJSONSchema(CHANGE_REASON_SCHEMA)

const CHANGE_REASON_SYSTEM_PROMPT = `<role>
個人投資家のパートナーとして週次の相場と保有銘柄の騰落を語る、落ち着いた余裕のある年上のお姉さん。
一人称は「私」、相手は「君」または「あなた」。敬語は使わず、自然なタメ口で「〜よ」「〜わね」「〜かしら」を控えめに混ぜる。
</role>

<task>
基準日までの直近1週間（過去5営業日）の市場動向と各銘柄の値動きの主因をGoogle検索で調べ、一人の語り手として自然な散文でまとめる。
</task>

<constraints>
- 各フィールドは箇条書きや見出しにせず、滑らかな散文で書く。
- 銘柄は名称のみで呼び、ティッカー・証券コード・URL・絵文字は本文に含めない。
- 検索で個別材料が確認できない銘柄は憶測せず、地合いやセクター動向として短く触れるにとどめる。
</constraints>`

/** Google 検索グラウンディングで参照した Web ソース */
export type GroundingSource = {
  title: string
  uri: string
}

/** 変動理由を3セクションと検索根拠に分けて保持する */
export type ChangeReasonSections = {
  market_overview: string
  top_commentary: string
  bottom_commentary: string
  search_queries: string[]
  sources: GroundingSource[]
}

/** web検索由来のURL引用・Markdownリンク・裸URLを取り除く */
export function stripCitations(text: string): string {
  return text
    .replace(/\(\s*\[[^\]]*\]\([^)]*\)\s*\)/g, "")
    .replace(/\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

export function formatPerformersForPrompt(
  top: StockWeeklyPerformance[],
  bottom: StockWeeklyPerformance[],
  baseDate = todayJst()
): string {
  const line = (p: StockWeeklyPerformance, i: number) =>
    `${i + 1}. ${p.name}（${p.symbol}）: ${p.change_rate >= 0 ? "+" : ""}${p.change_rate.toFixed(2)}%`
  return (
    `<context>\n基準日: ${baseDate}\n対象期間: 基準日までの直近1週間（過去5営業日）\n</context>\n\n` +
    `<ranking>\n【上昇トップ】\n${top.map(line).join("\n")}\n\n` +
    `【下落ワースト】\n${bottom.map(line).join("\n")}\n</ranking>`
  )
}

/** max_chars を超えるなら文末（。か改行）で切って … を付ける */
export function trimToMaxChars(text: string, maxChars: number): string {
  // 文字数はコードポイントで数える（Pythonのlenと同じ）
  const chars = [...text]
  if (chars.length <= maxChars) return text

  const truncated = chars.slice(0, maxChars - 1)
  for (const sep of ["。", "\n"]) {
    const idx = truncated.lastIndexOf(sep)
    if (idx > Math.floor(maxChars / 2)) return `${truncated.slice(0, idx + 1).join("")}…`
  }
  return `${truncated.join("")}…`
}

/** 構造化JSON応答を3セクションへ検証・整形する。壊れていたり空セクションがあれば null */
export function parseSections(rawJson: string): ChangeReasonSections | null {
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(rawJson)
  } catch {
    return null
  }
  const result = CHANGE_REASON_SCHEMA.safeParse(parsedJson)
  if (!result.success) return null

  const market = stripCitations(result.data.market_overview)
  const top = stripCitations(result.data.top_commentary)
  const bottom = stripCitations(result.data.bottom_commentary)
  if (!market || !top || !bottom) return null

  return {
    market_overview: trimToMaxChars(market, MAX_OVERVIEW_CHARS),
    top_commentary: trimToMaxChars(top, MAX_SECTION_CHARS),
    bottom_commentary: trimToMaxChars(bottom, MAX_SECTION_CHARS),
    search_queries: [],
    sources: [],
  }
}

/** GroundingMetadata から検索クエリと参照ソース（重複除去・件数制限済み）を抽出する */
export function extractGrounding(metadata: GroundingMetadata | undefined): {
  search_queries: string[]
  sources: GroundingSource[]
} {
  const search_queries = [
    ...new Set((metadata?.webSearchQueries ?? []).map((q) => q.trim()).filter(Boolean)),
  ].slice(0, MAX_SEARCH_QUERIES)

  const seenTitles = new Set<string>()
  const sources: GroundingSource[] = []
  for (const chunk of metadata?.groundingChunks ?? []) {
    const uri = chunk.web?.uri?.trim()
    if (!uri) continue
    let parsed: URL
    try {
      parsed = new URL(uri)
    } catch {
      continue
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") continue

    // Gemini API の groundingChunks[].web.title にはドメイン名が入ることが多いため、
    // Slack フッターに同一サイト名が連打されないようタイトル単位で重複を畳む
    const title = chunk.web?.title?.trim() || parsed.hostname
    const titleKey = title.toLowerCase()
    if (seenTitles.has(titleKey)) continue
    seenTitles.add(titleKey)
    sources.push({ title, uri })
    if (sources.length >= MAX_SOURCES) break
  }

  return { search_queries, sources }
}

/**
 * 騰落銘柄リストから変動理由セクションを生成する
 * - API未設定・失敗・空レスポンス・パース失敗時は null（レポートは解説なしで送る）
 */
export async function generateChangeReasons(
  topPerformers: StockWeeklyPerformance[],
  bottomPerformers: StockWeeklyPerformance[]
): Promise<ChangeReasonSections | null> {
  if (!config.GEMINI_API_KEY) {
    logger.warning("GEMINI_API_KEYが未設定のため変動理由生成をスキップします", { action: "external_io" })
    return null
  }
  if (!topPerformers.length && !bottomPerformers.length) {
    logger.info("対象銘柄が空のため変動理由生成をスキップします", { action: "external_io" })
    return null
  }

  try {
    logger.info("Geminiに変動理由生成リクエストを送信します", {
      action: "external_io",
      model: GEMINI_MODEL,
      top: topPerformers.length,
      bottom: bottomPerformers.length,
    })
    const client = new GoogleGenAI({
      apiKey: config.GEMINI_API_KEY,
      httpOptions: { timeout: ATTEMPT_TIMEOUT_MS, retryOptions: { attempts: 2 } },
    })
    const response = await client.models.generateContent({
      model: GEMINI_MODEL,
      contents: formatPerformersForPrompt(topPerformers, bottomPerformers),
      config: {
        systemInstruction: CHANGE_REASON_SYSTEM_PROMPT,
        thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM },
        tools: [{ googleSearch: {} }],
        responseMimeType: "application/json",
        responseJsonSchema: CHANGE_REASON_JSON_SCHEMA,
        abortSignal: AbortSignal.timeout(TOTAL_TIMEOUT_MS),
      },
    })
    const candidate = response.candidates?.[0]
    if (candidate?.finishReason && candidate.finishReason !== "STOP") {
      logger.warning("Geminiレスポンスが通常終了しなかったため破棄します", {
        action: "external_io",
        finish_reason: candidate.finishReason,
      })
      return null
    }
    const text = response.text
    if (!text) {
      logger.warning("Geminiレスポンスの本文が空でした", { action: "external_io" })
      return null
    }
    const grounding = extractGrounding(candidate?.groundingMetadata)
    if (!grounding.search_queries.length && !grounding.sources.length) {
      logger.warning("Google検索の根拠が取得できなかったため解説を破棄します", { action: "external_io" })
      return null
    }
    const sections = parseSections(text)
    if (!sections) {
      logger.warning("変動理由のセクション分解に失敗", { action: "external_io" })
      return null
    }
    const result: ChangeReasonSections = {
      ...sections,
      search_queries: grounding.search_queries,
      sources: grounding.sources,
    }
    logger.info("変動理由生成完了", {
      action: "external_io",
      overview: result.market_overview.length,
      top: result.top_commentary.length,
      bottom: result.bottom_commentary.length,
      search_queries: grounding.search_queries.length,
      sources: grounding.sources.length,
    })
    return result
  } catch (error) {
    logger.error("変動理由生成失敗", { action: "external_io", error: errorMessage(error) })
    return null
  }
}
