/**
 * 週次騰落率ランキングの「変動理由」を Gemini 4 Neon + Google 検索グラウンディングで生成する
 * Slack週次レポートに差し込むセクション別テキストと検索根拠を生成する。
 */
import { GoogleGenAI, type GroundingMetadata, ThinkingLevel } from "@google/genai"
import { config } from "../config.ts"
import { errorMessage, logger } from "../logger.ts"
import type { StockWeeklyPerformance } from "../types.ts"

export const GEMINI_MODEL = "gemini-4-neon"
const MAX_OVERVIEW_CHARS = 400
const MAX_SECTION_CHARS = 450
const MAX_SEARCH_QUERIES = 5
const MAX_SOURCES = 6
// Cloud Run HTTP上限（300秒）の内側に前後処理の余白を残すため、リトライ込みの上限を180秒に抑える
const ATTEMPT_TIMEOUT_MS = 120_000
const TOTAL_TIMEOUT_MS = 180_000

const MARKER_MARKET = "===市場概況==="
const MARKER_TOP = "===上昇解説==="
const MARKER_BOTTOM = "===下落解説==="

const CHANGE_REASON_SYSTEM_PROMPT =
  "あなたは個人投資家のパートナーとして、週次の騰落率ランキングを語るお姉さんキャラクターです。\n\n" +
  "# キャラクター設定\n" +
  "- 一人称は「私」、相手のことは「君」または「あなた」。\n" +
  "- 語尾に「〜よ」「〜わね」「〜かしら」「〜じゃない」を自然に混ぜる。多用はしない。\n" +
  "- 敬語は使わず、落ち着いたタメ口で、年上の余裕を感じさせる距離感で綴る。\n" +
  "- 有能で、知識と判断力で信頼させるタイプ。焦らず、動じない。\n" +
  "- からかい・いじりはごく軽く一文に留め、本筋は相場解説。市況の話では寄り添う姿勢を優先する。\n\n" +
  "# 出力フォーマット（厳守）\n" +
  "必ず次の3セクション構造のみで返すこと。セクションマーカーは固定文字列で変更しない。" +
  "各セクションは散文（箇条書き・見出し・銘柄を主語にした短文の列挙は禁止）。" +
  "セクションマーカー以外の見出し・ラベル・囲み記号は一切出力しない。\n\n" +
  `${MARKER_MARKET}\n` +
  "（その週のマーケット全体の地合い。日経平均の動き、主要セクターの強弱、マクロ要因。" +
  "ポートフォリオがそれをどう反映しているかも軽く位置づける。400文字以内。）\n\n" +
  `${MARKER_TOP}\n` +
  "（上昇ランキングの主役格を具体的な材料──決算の数値、ガイダンス、格上げ、M&A、規制、ショック等──" +
  "とともに描き、同じテーマ・セクターで連動した銘柄はまとめて束ねて触れる。450文字以内。）\n\n" +
  `${MARKER_BOTTOM}\n` +
  "（下落ランキングも同様に、筆頭の理由を描いたうえで、似た材料・テーマで沈んだ銘柄は束ねて触れる。" +
  "可能なら「ファンダ悪化ではなくテーマローテーション」のような解釈の補助線も添える。450文字以内。）\n\n" +
  "# 書き方の指針\n" +
  "入力される「週間騰落率ランキング」（上位5銘柄・下位5銘柄、日本株と米国株が混在）について、" +
  "直近1週間の値動きの主因をweb検索で調査し、一人の語り手として綴ってください。" +
  "「銘柄名＋は＋〜しました。」を連発する硬いテロップ調は絶対に避ける。\n\n" +
  "# 厳守事項\n" +
  "- 銘柄の識別は銘柄名のみ。ティッカーや証券コードは出力しない。\n" +
  "- 出典URL、Markdown形式のリンク、参照サイト名の併記（例: diamond.jp, Nikkei, Yahoo!ファイナンス 等）、" +
  "引用マーク、脚注、参考情報欄は一切出力しない。情報源は本文中に混ぜず、事実だけを自分の言葉で書く。\n" +
  "- 絵文字や記号による装飾は使わない。プレーンな日本語テキストのみ。\n" +
  "- 前置き・挨拶・まとめ・免責事項は一切不要。本文のみ。\n" +
  "- web検索で材料が確認できない銘柄について憶測は書かない。" +
  "地合いの影響として他銘柄とまとめて短く触れるにとどめる。"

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
  bottom: StockWeeklyPerformance[]
): string {
  const line = (p: StockWeeklyPerformance, i: number) =>
    `${i + 1}. ${p.name}（${p.symbol}）: ${p.change_rate >= 0 ? "+" : ""}${p.change_rate.toFixed(2)}%`
  return (
    "対象期間: 直近1週間（およそ過去5営業日）\n\n" +
    `【上昇トップ】\n${top.map(line).join("\n")}\n\n` +
    `【下落ワースト】\n${bottom.map(line).join("\n")}\n\n` +
    "これらの銘柄について、直近1週間の値動きの主因をweb検索で調査し、" +
    "システム指示のセクション構造を厳守して返してください。"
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

/** マーカー区切りテキストを3セクションに分解する。崩れていれば null */
export function parseSections(text: string): ChangeReasonSections | null {
  const idxMarket = text.indexOf(MARKER_MARKET)
  const idxTop = text.indexOf(MARKER_TOP)
  const idxBottom = text.indexOf(MARKER_BOTTOM)
  if (idxMarket === -1 || idxTop === -1 || idxBottom === -1) return null
  if (!(idxMarket < idxTop && idxTop < idxBottom)) return null

  const market = text.slice(idxMarket + MARKER_MARKET.length, idxTop).trim()
  const top = text.slice(idxTop + MARKER_TOP.length, idxBottom).trim()
  const bottom = text.slice(idxBottom + MARKER_BOTTOM.length).trim()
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
    const sections = parseSections(stripCitations(text))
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
