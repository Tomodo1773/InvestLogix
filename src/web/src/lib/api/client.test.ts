import { afterEach, describe, expect, it, vi } from "vitest"
import { getAccounts } from "./client"
import { SWR_KEYS } from "./keys"

const mutate = vi.hoisted(() => vi.fn())
vi.mock("swr", () => ({ mutate }))

function respond(status: number, body: string, contentType = "application/json") {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(body, { status, headers: { "content-type": contentType } }))
  )
}

afterEach(() => {
  vi.unstubAllGlobals()
  mutate.mockClear()
})

describe("APIクライアント", () => {
  it("成功した応答の本文を返す", async () => {
    respond(200, JSON.stringify([{ account_id: 1, name: "自分" }]))

    await expect(getAccounts()).resolves.toEqual([{ account_id: 1, name: "自分" }])
  })

  it("401ならログイン状態のキャッシュを消して、期限切れとして失敗する", async () => {
    respond(401, JSON.stringify({ detail: "Not authenticated" }))

    await expect(getAccounts()).rejects.toThrow("セッションの有効期限が切れました")
    expect(mutate).toHaveBeenCalledWith(SWR_KEYS.me, undefined, { revalidate: false })
  })

  it("失敗時は detail の文言で失敗する", async () => {
    respond(422, JSON.stringify({ detail: "year: 整数で指定してください" }))

    await expect(getAccounts()).rejects.toThrow("year: 整数で指定してください")
    expect(mutate).not.toHaveBeenCalled()
  })

  it("JSONでないエラー応答（プロキシのエラーページなど）でも、決まった文言で失敗する", async () => {
    respond(502, "<html>Bad Gateway</html>", "text/html")

    await expect(getAccounts()).rejects.toThrow("An error occurred")
  })
})
