/**
 * 検証環境の preload.ts が、外部への通信を代替応答か遮断に変えること
 * 想定外の通信（別ホスト・http・別ポート・別メソッド・未知のパス・JSONでない本文）は、失敗させたうえで必ず記録する
 */
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { localSettings, readOutbox, runNode } from "../../src/local/environment.ts"

const SCRIPT = "tests/local/send-requests.ts"
const target = { host: "127.0.0.1", port: 5432, user: "app", password: "app", database: "investlogix" }

function send(requests: { url: string; method?: string; body?: string }[], host = target.host) {
  const outbox = join(mkdtempSync(join(tmpdir(), "preload-")), "outbox.jsonl")
  const result = runNode(
    localSettings({ ...target, host }, outbox),
    [SCRIPT, JSON.stringify(requests)],
    30_000
  )
  return { result, lines: result.stdout.trim().split("\n"), outbox: readOutbox(outbox) }
}

it("代替応答のある通信だけを通し、それ以外は失敗させて blocked として記録すること", () => {
  const { result, lines, outbox } = send([
    { url: "https://api.jquants.com/v2/equities/bars/daily?code=8058&key=secret" },
    { url: "http://api.jquants.com/v2/equities/bars/daily?code=8058" },
    { url: "https://api.jquants.com:8443/v2/equities/bars/daily?code=8058" },
    { url: "https://api.jquants.com/v2/equities/master?code=8058", method: "POST", body: "{}" },
    { url: "https://api.tiingo.com/unknown" },
    { url: "https://developer.am.mufg.jp/other/JP90C000H1T1" },
    {
      url: "https://generativelanguage.googleapis.com/v1/models/gemini-4-neon:generateContent",
      method: "POST",
      body: "not json",
    },
    { url: "https://example.com/x" },
  ])

  expect(result.status, result.stderr).toBe(0)
  expect(lines).toEqual(["ok 200", ...Array(7).fill("failed")])
  expect(outbox.map(({ method, to, blocked }) => ({ method, to, blocked }))).toEqual([
    { method: "GET", to: "api.jquants.com/v2/equities/bars/daily", blocked: false },
    { method: "GET", to: "api.jquants.com/v2/equities/bars/daily", blocked: true },
    { method: "GET", to: "api.jquants.com:8443/v2/equities/bars/daily", blocked: true },
    { method: "POST", to: "api.jquants.com/v2/equities/master", blocked: true },
    { method: "GET", to: "api.tiingo.com/unknown", blocked: true },
    { method: "GET", to: "developer.am.mufg.jp/other/JP90C000H1T1", blocked: true },
    {
      method: "POST",
      to: "generativelanguage.googleapis.com/v1/models/gemini-4-neon:generateContent",
      blocked: true,
    },
    { method: "GET", to: "example.com/x", blocked: true },
  ])
})

it("接続先のDBがローカルでなければ、何も送らずに起動を止めること", () => {
  const { result, outbox } = send([{ url: "https://api.jquants.com/v2/equities/master" }], "db.example.com")

  expect(result.status).not.toBe(0)
  expect(result.stderr).toContain("検証環境の接続先がローカルのDBではないため中止しました")
  expect(outbox).toEqual([])
})
