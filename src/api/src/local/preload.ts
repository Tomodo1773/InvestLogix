/**
 * 検証環境の子プロセスに `node --import` で先に読み込ませ、外部への通信をすべて代替応答か遮断に変える
 * - 接続先DBがローカルでなければ起動させない（本番DBへ書き込む事故を防ぐ）
 * - 通信は LOCAL_OUTBOX（JSON Lines）に記録する。代替応答の無い通信は blocked: true として残し、失敗させる
 *   アプリが例外を捕捉して握りつぶしても、記録を見れば気づける
 * 本番のコードには手を入れない。fetch が使うグローバルなディスパッチャーだけを差し替える
 */
import { appendFileSync } from "node:fs"
import { type Dispatcher, MockAgent, setGlobalDispatcher } from "undici"
import { HANDLERS, LOOPBACK_HOSTS } from "./fakes.ts"

const outbox = process.env.LOCAL_OUTBOX
if (!outbox) throw new Error("LOCAL_OUTBOX が未設定です。検証環境の外では読み込まないでください")
if (!LOOPBACK_HOSTS.has(process.env.DB_HOST ?? "")) {
  throw new Error(`検証環境の接続先がローカルのDBではないため中止しました: ${process.env.DB_HOST}`)
}

type Entry = { method: string; to: string; blocked: boolean; body?: unknown }
const record = (entry: Entry) => appendFileSync(outbox, `${JSON.stringify(entry)}\n`, "utf8")

/** fetch の要求本文は非同期に読み出す列で届く */
async function readBody(body: unknown): Promise<string> {
  if (!body) return ""
  if (typeof body === "string") return body
  let text = ""
  for await (const chunk of body as AsyncIterable<Uint8Array>) text += Buffer.from(chunk).toString()
  return text
}

/** 本文をJSONとして読む。JSONでなければ undefined（代替応答を返さない） */
function parseBody(text: string): Record<string, unknown> | null | undefined {
  if (!text) return null
  try {
    return JSON.parse(text) as Record<string, unknown>
  } catch {
    return undefined
  }
}

const agent = new MockAgent()
agent.disableNetConnect()

for (const [host, { method: expected, handle }] of Object.entries(HANDLERS)) {
  agent
    .get(`https://${host}`)
    .intercept({ path: () => true, method: () => true })
    .reply(async ({ path, method, body }) => {
      const url = new URL(path, `https://${host}`)
      const text = await readBody(body)
      const json = parseBody(text)
      // メソッド・パス・本文のどれかが想定外なら遮断する
      const answer =
        method === expected && json !== undefined ? handle(url.pathname, url.searchParams, json) : null
      // 例外を投げる前に必ず記録する。APIキーはクエリにも入るため、宛先はパスまでしか残さない
      record({
        method,
        to: `${host}${url.pathname}`,
        blocked: answer === null,
        ...(text ? { body: json ?? text } : {}),
      })
      if (answer === null) {
        throw new Error(
          `代替応答がありません。src/local/fakes.ts に足してください: ${method} ${host}${url.pathname}`
        )
      }
      return {
        statusCode: 200,
        data: JSON.stringify(answer),
        responseOptions: { headers: { "content-type": "application/json" } },
      }
    })
    .persist()
}

/** 代替応答を用意した https の既定ポート以外（別ホスト・http・別ポート）は、記録してから遮断する */
const KNOWN_ORIGINS = new Set(Object.keys(HANDLERS).map((host) => `https://${host}`))
const recordUnknownOrigins =
  (dispatch: Dispatcher["dispatch"]): Dispatcher["dispatch"] =>
  (options, handler) => {
    const origin = new URL(String(options.origin))
    if (!KNOWN_ORIGINS.has(origin.origin)) {
      record({
        method: options.method,
        to: `${origin.host}${String(options.path).split("?")[0]}`,
        blocked: true,
      })
    }
    return dispatch(options, handler)
  }

setGlobalDispatcher(agent.compose(recordUnknownOrigins))
