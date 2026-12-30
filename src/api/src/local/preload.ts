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

const agent = new MockAgent()
agent.disableNetConnect()

for (const [host, handler] of Object.entries(HANDLERS)) {
  agent
    .get(`https://${host}`)
    .intercept({ path: () => true, method: () => true })
    .reply(async ({ path, method, body }) => {
      const url = new URL(path, `https://${host}`)
      const text = await readBody(body)
      const json = text ? (JSON.parse(text) as Record<string, unknown>) : null
      const answer = handler(url.pathname, url.searchParams, json)
      // APIキーはクエリにも入るため、宛先はパスまでしか残さない
      record({
        method,
        to: `${host}${url.pathname}`,
        blocked: answer === null,
        ...(json ? { body: json } : {}),
      })
      if (answer === null) {
        throw new Error(`代替応答がありません。src/local/fakes.ts に足してください: ${host}${url.pathname}`)
      }
      return {
        statusCode: 200,
        data: JSON.stringify(answer),
        responseOptions: { headers: { "content-type": "application/json" } },
      }
    })
    .persist()
}

/** 代替応答を用意していないホストへの通信も記録してから遮断する */
const recordUnknownHosts =
  (dispatch: Dispatcher["dispatch"]): Dispatcher["dispatch"] =>
  (options, handler) => {
    const host = new URL(String(options.origin)).hostname
    if (!(host in HANDLERS)) {
      record({ method: options.method, to: `${host}${String(options.path).split("?")[0]}`, blocked: true })
    }
    return dispatch(options, handler)
  }

setGlobalDispatcher(agent.compose(recordUnknownHosts))
