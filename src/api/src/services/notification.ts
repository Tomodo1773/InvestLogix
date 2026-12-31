/** 週次レポートをSlack Block Kitに組み立て、SlackアプリとのDMへ送る */
import { config } from "../config.ts"
import { errorMessage, logger } from "../logger.ts"
import type { StockWeeklyPerformance } from "../types.ts"
import { jstDate, todayJst } from "../utils/datetime.ts"
import type { ChangeReasonSections } from "./change-reason.ts"

const SLACK_OPEN_DM_URL = "https://slack.com/api/conversations.open"
const SLACK_POST_MESSAGE_URL = "https://slack.com/api/chat.postMessage"
const SLACK_REQUEST_TIMEOUT_MS = 30_000
// Slack context ブロックの mrkdwn テキスト上限は 3,000 文字。余裕を持って上限内に収める
const MAX_FOOTER_CHARS = 2_800

/** 変動理由の生成に失敗したときにレポートへ差し込む注記 */
export const AI_UNAVAILABLE_NOTICE =
  ":warning: AI解説を取得できませんでした（サマリと騰落ランキングのみ表示しています）"

// 騰落の方向を示す絵文字。Block Kitに文字色の指定は存在しないため、色は絵文字でしか出せない。
// プラス=緑・マイナス=赤はフロントの success / destructive と揃える
export const EMOJI_UP = "large_green_circle"
export const EMOJI_DOWN = "red_circle"

// メッセージ全体の地合いを示すヘッダー絵文字。通知一覧でも方向が伝わるようfallbackにも使う
export const HEADER_EMOJI_UP = ":chart_with_upwards_trend:"
export const HEADER_EMOJI_DOWN = ":chart_with_downwards_trend:"
const HEADER_EMOJI_FLAT = ":bar_chart:"

const REPORT_TITLE = "InvestLogix 週次レポート"

/** 週次レポートに載せる口座別の集計値 */
export type AccountWeeklySummary = {
  account_name: string
  total_market_value: number
  total_pl: number
  weekly_change: number | null
}

/** 週次レポートに載せるポートフォリオの集計値。previous_date は前週スナップショットの日時（JST ISO） */
export type WeeklyPortfolioSummary = {
  total_cost: number
  total_market_value: number
  total_pl: number
  total_pl_percentage: number
  total_realized_pl: number
  total_dividend: number
  weekly_change?: number | null
  previous_date?: string | null
  account_summaries?: AccountWeeklySummary[]
}

type Block = Record<string, unknown>
type Cell = Record<string, unknown>

/**
 * Slack mrkdwnで特別扱いされる文字をエスケープする
 * tableのセル（raw_text / rich_text）はmrkdwnとして解釈されないため、
 * エスケープが必要なのはmrkdwnのtextを持つブロックだけ。
 */
function escapeMrkdwn(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
}

/** Slack mrkdwnリンク `<url|label>` で構文を壊さないようURLとラベルを整形する */
function slackLink(url: string, label: string): string {
  const safeUrl = url.replaceAll("<", "%3C").replaceAll(">", "%3E").replaceAll("|", "%7C")
  const safeLabel = escapeMrkdwn(label).replaceAll("|", "｜")
  return `<${safeUrl}|${safeLabel}>`
}

/** プレフィックス付きリンク行を予算文字数内に収まる分だけ組み立てる */
function buildLinkLine(prefix: string, links: string[], budget: number): string | null {
  const accepted: string[] = []
  let length = prefix.length
  for (const link of links) {
    const sep = accepted.length ? 3 : 0 // " · "
    if (length + sep + link.length > budget) break
    accepted.push(link)
    length += sep + link.length
  }
  return accepted.length ? `${prefix}${accepted.join(" · ")}` : null
}

/** 検索クエリと参照サイトを小さいフッター（contextブロック）にまとめる */
function groundingFooterBlock(sections: ChangeReasonSections): Block | null {
  const rows: [string, string[]][] = [
    [
      "検索: ",
      sections.search_queries.map((query) =>
        slackLink(`https://www.google.com/search?q=${encodeURIComponent(query)}`, query)
      ),
    ],
    ["参照: ", sections.sources.map((source) => slackLink(source.uri, source.title))],
  ]
  const lines: string[] = []
  let remaining = MAX_FOOTER_CHARS
  for (const [prefix, links] of rows) {
    if (!links.length || remaining <= 0) continue
    const line = buildLinkLine(prefix, links, remaining)
    if (!line) continue
    lines.push(line)
    remaining -= line.length + 1 // "\n"
  }
  return lines.length ? { type: "context", elements: [{ type: "mrkdwn", text: lines.join("\n") }] } : null
}

function formatCurrency(value: number | null | undefined): string {
  // 小数は切り捨て（0方向）。-0 は 0 として表示する
  return `${(Math.trunc(value ?? 0) || 0).toLocaleString("en-US")}円`
}

function signedCurrency(value: number): string {
  return `${value >= 0 ? "+" : "-"}${formatCurrency(Math.abs(value))}`
}

function signedPercentage(value: number): string {
  return `${value >= 0 ? "+" : ""}${value.toFixed(2)}%`
}

function sectionTitle(text: string): Block {
  return { type: "section", text: { type: "mrkdwn", text: `*${text}*` } }
}

function commentaryBlock(text: string): Block {
  return { type: "section", text: { type: "mrkdwn", text: escapeMrkdwn(text) } }
}

function textCell(text: string): Cell {
  return { type: "raw_text", text }
}

function directionEmoji(value: number): string {
  return value >= 0 ? EMOJI_UP : EMOJI_DOWN
}

function headerEmoji(weeklyChange: number | null): string {
  if (!weeklyChange) return HEADER_EMOJI_FLAT
  return weeklyChange > 0 ? HEADER_EMOJI_UP : HEADER_EMOJI_DOWN
}

/** レポートの対象期間。前週の履歴がなければ当日時点として表示する */
function periodText(previousDate: string | null | undefined): string {
  const [year, month, day] = todayJst().split("-")
  if (!previousDate) return `${year}/${month}/${day} 時点`
  return `${jstDate(previousDate).replaceAll("-", "/")} → ${month}/${day}`
}

const MAX_WEEKLY_GAP_DAYS = 10

/** 前回の履歴が10日以内なら「前週比」、それより空いていれば「前回比」 */
function comparisonLabel(previousDate: string | null | undefined): "前週比" | "前回比" {
  if (!previousDate) return "前週比"
  const todayMs = Date.parse(`${todayJst()}T00:00:00Z`)
  const prevMs = Date.parse(`${jstDate(previousDate)}T00:00:00Z`)
  return (todayMs - prevMs) / 86_400_000 > MAX_WEEKLY_GAP_DAYS ? "前回比" : "前週比"
}

/** 週次レポートの主役である前週比（または前回比）を、サマリ表から独立した1行として強調する */
function weeklyChangeBlock(weeklyChange: number, label: "前週比" | "前回比"): Block {
  return {
    type: "section",
    text: {
      type: "mrkdwn",
      text: `:${directionEmoji(weeklyChange)}: *${label}*  ${signedCurrency(weeklyChange)}`,
    },
  }
}

/**
 * 資産サマリを「左=項目名・右=値」の表にする
 * section.fieldsは「ラベルの下に値」を2カラムに並べる形式で、値の長さが不揃いだと
 * セルの高さが揃わず行がガタつくため、項目名と値が必ず対になるtableを使う。
 */
function summaryTable(data: WeeklyPortfolioSummary): Block {
  const rows: [string, string][] = [
    ["時価総額", formatCurrency(data.total_market_value)],
    ["取得価格", formatCurrency(data.total_cost)],
    ["総損益", `${signedCurrency(data.total_pl)} (${signedPercentage(data.total_pl_percentage)})`],
    // 実現損益は損切りでマイナスになりうるので、総損益と同じく符号を付ける。
    // 残高（時価総額・取得価格）と常に正の配当総額は符号なし
    ["実現損益", signedCurrency(data.total_realized_pl)],
    ["配当総額", formatCurrency(data.total_dividend)],
  ]
  return {
    type: "table",
    column_settings: [{ align: "left" }, { align: "right" }],
    rows: rows.map(([label, value]) => [textCell(label), textCell(value)]),
  }
}

function performerRow(rank: number, performer: StockWeeklyPerformance): Cell[] {
  const rateCell = {
    type: "rich_text",
    elements: [
      {
        type: "rich_text_section",
        elements: [
          { type: "emoji", name: directionEmoji(performer.change_rate) },
          { type: "text", text: ` ${signedPercentage(performer.change_rate)}` },
        ],
      },
    ],
  }
  return [textCell(`${rank}. ${performer.name} (${performer.symbol})`), rateCell]
}

function rankingBlock(performers: StockWeeklyPerformance[]): Block {
  if (!performers.length) return { type: "section", text: { type: "mrkdwn", text: "データなし" } }

  return {
    type: "table",
    column_settings: [{ align: "left", is_wrapped: true }, { align: "right" }],
    rows: [
      [textCell("銘柄"), textCell("騰落率")],
      ...performers.slice(0, 5).map((performer, i) => performerRow(i + 1, performer)),
    ],
  }
}

/** モバイルのプッシュ通知に出る文言。開かずに結論が分かるよう前週比まで載せる */
export function fallbackText(weeklyChange: number | null, label: "前週比" | "前回比" = "前週比"): string {
  const title = `${headerEmoji(weeklyChange)} ${REPORT_TITLE}`
  if (weeklyChange === null) return title
  return `${title} ｜ ${label} ${signedCurrency(weeklyChange)}`
}

/** 口座別の時価総額・総損益・前週比（または前回比）の表 */
function accountBreakdownTable(accounts: AccountWeeklySummary[], label: "前週比" | "前回比"): Block {
  return {
    type: "table",
    column_settings: [
      { align: "left", is_wrapped: true },
      { align: "right" },
      { align: "right" },
      { align: "right" },
    ],
    rows: [
      [textCell("口座"), textCell("時価総額"), textCell("総損益"), textCell(label)],
      ...accounts.map((account) => [
        textCell(account.account_name),
        textCell(formatCurrency(account.total_market_value)),
        textCell(signedCurrency(account.total_pl)),
        textCell(account.weekly_change === null ? "-" : signedCurrency(account.weekly_change)),
      ]),
    ],
  }
}

/** 週次レポートをSlack Block Kitのメッセージに変換する */
export function buildWeeklyReportBlocks(
  data: WeeklyPortfolioSummary,
  topPerformers: StockWeeklyPerformance[],
  bottomPerformers: StockWeeklyPerformance[],
  sections: ChangeReasonSections | null
): Block[] {
  const weeklyChange = data.weekly_change ?? null
  const label = comparisonLabel(data.previous_date)

  const blocks: Block[] = [
    { type: "header", text: { type: "plain_text", text: `${headerEmoji(weeklyChange)} ${REPORT_TITLE}` } },
    { type: "context", elements: [{ type: "mrkdwn", text: periodText(data.previous_date) }] },
  ]
  if (weeklyChange !== null) blocks.push(weeklyChangeBlock(weeklyChange, label))
  blocks.push(summaryTable(data))
  if (data.account_summaries?.length) {
    blocks.push(sectionTitle("口座別内訳"), accountBreakdownTable(data.account_summaries, label))
  }
  blocks.push({ type: "divider" })

  if (sections) {
    blocks.push(sectionTitle("マーケット概況"), commentaryBlock(sections.market_overview))
  } else {
    // 生成に失敗した旨を明示する。これがないと解説が消えた原因が
    // 外部APIの失敗なのか実装の欠落なのかレポートから判別できない
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: AI_UNAVAILABLE_NOTICE }] })
  }

  blocks.push(sectionTitle("騰落率上位5"), rankingBlock(topPerformers))
  if (sections) blocks.push(commentaryBlock(sections.top_commentary))

  blocks.push(sectionTitle("騰落率下位5"), rankingBlock(bottomPerformers))
  if (sections) {
    blocks.push(commentaryBlock(sections.bottom_commentary))
    const footer = groundingFooterBlock(sections)
    if (footer) blocks.push(footer)
  }

  return blocks
}

/** Slack Web APIを呼ぶ。HTTPエラー・JSONでない応答・ok=false は null */
async function callSlackApi(
  url: string,
  token: string,
  payload: object
): Promise<Record<string, unknown> | null> {
  const response = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(SLACK_REQUEST_TIMEOUT_MS),
  })
  if (response.status !== 200) {
    logger.error("Slack APIがHTTPエラーを返しました", { status_code: response.status })
    return null
  }

  let body: Record<string, unknown>
  try {
    body = (await response.json()) as Record<string, unknown>
  } catch {
    logger.error("Slack APIレスポンスをJSONとして解析できませんでした")
    return null
  }

  if (!body.ok) {
    logger.error("Slack APIがエラーを返しました", { error: body.error ?? "unknown" })
    return null
  }
  return body
}

/** Slack通知を送る前提設定が揃っているか（AI呼び出し前の事前判定にも使う） */
export function canSendSlackNotification(slackUserId: string | null): boolean {
  return Boolean(config.SLACK_BOT_TOKEN && slackUserId)
}

/** 週次レポートをSlackアプリとのDMへ送信する。送れたら true */
export async function sendWeeklySummaryNotification(
  slackUserId: string | null,
  userId: number,
  data: WeeklyPortfolioSummary,
  topPerformers: StockWeeklyPerformance[],
  bottomPerformers: StockWeeklyPerformance[],
  sections: ChangeReasonSections | null
): Promise<boolean> {
  const token = config.SLACK_BOT_TOKEN
  if (!token) {
    logger.error("SLACK_BOT_TOKENが設定されていません")
    return false
  }

  if (!slackUserId) {
    logger.error("Slack User IDが設定されていません", { user_id: userId })
    return false
  }

  let postResult: Record<string, unknown> | null
  try {
    const openResult = await callSlackApi(SLACK_OPEN_DM_URL, token, { users: slackUserId })
    const channelId = (openResult?.channel as { id?: string } | undefined)?.id
    if (!channelId) {
      logger.error("Slack DMのChannel IDを取得できませんでした", { user_id: userId })
      return false
    }

    postResult = await callSlackApi(SLACK_POST_MESSAGE_URL, token, {
      channel: channelId,
      text: fallbackText(data.weekly_change ?? null, comparisonLabel(data.previous_date)),
      blocks: buildWeeklyReportBlocks(data, topPerformers, bottomPerformers, sections),
      unfurl_links: false,
      unfurl_media: false,
    })
  } catch (error) {
    logger.error("Slack通知の通信に失敗しました", { user_id: userId, error: errorMessage(error) })
    return false
  }

  if (!postResult) return false
  logger.info("週次レポートをSlackへ送信しました", { user_id: userId })
  return true
}
