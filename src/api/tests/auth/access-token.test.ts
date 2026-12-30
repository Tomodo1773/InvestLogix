/**
 * Cloudflare Access JWT の検証のテスト
 *
 * Cloudflareを迂回した直アクセスを拒否できることが要点なので、正しく署名されたトークンだけを
 * 受け入れ、信頼できないトークンは必ず AccessTokenError（401）になり、他の例外（500）に
 * ならないことを確認する。
 */
import { createHmac, randomUUID } from "node:crypto"
import { exportJWK, exportSPKI, generateKeyPair, type JWTPayload, SignJWT } from "jose"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import { AccessTokenError, verifyAccessToken } from "../../src/auth/cloudflare-access.ts"
import { config } from "../../src/config.ts"
import { httpMock } from "../helpers.ts"

const TEAM_DOMAIN = "example.cloudflareaccess.com"
const ISSUER = `https://${TEAM_DOMAIN}`
const AUD = "test-audience-tag"
const KID = "current-key"
const OTHER_KID = "previous-key"
const CERTS_PATH = "/cdn-cgi/access/certs"

type KeyPair = Awaited<ReturnType<typeof generateKeyPair>>
const generateKey = () => generateKeyPair("RS256", { extractable: true })

/** Cloudflareの certs エンドポイントと同じ形の公開鍵を作る */
async function toJwk(key: KeyPair, kid: string) {
  const { n, e } = await exportJWK(key.publicKey)
  return { kty: "RSA", n, e, kid, alg: "RS256", use: "sig" }
}

/** 正しいクレーム一式。値に null を渡したクレームは取り除く */
function claims(overrides: Record<string, unknown> = {}): JWTPayload {
  const now = Math.floor(Date.now() / 1000)
  const all: Record<string, unknown> = {
    iss: ISSUER,
    aud: [AUD],
    sub: "access-user-uuid",
    email: "user@example.com",
    iat: now,
    nbf: now,
    exp: now + 3600,
    ...overrides,
  }
  return Object.fromEntries(Object.entries(all).filter(([, value]) => value !== null))
}

function issueToken(
  key: KeyPair,
  { kid = KID as string | null, ...overrides }: Record<string, unknown> = {}
) {
  const header = kid ? { alg: "RS256", kid: kid as string } : { alg: "RS256" }
  return new SignJWT(claims(overrides)).setProtectedHeader(header).sign(key.privateKey)
}

const base64url = (data: string | Buffer) => Buffer.from(data).toString("base64url")

const signingKeys: Record<string, KeyPair> = {}

beforeAll(async () => {
  signingKeys[KID] = await generateKey()
  signingKeys[OTHER_KID] = await generateKey()
  const keys = await Promise.all(Object.entries(signingKeys).map(([kid, key]) => toJwk(key, kid)))
  httpMock().get(ISSUER).intercept({ path: CERTS_PATH }).reply(200, { keys }).persist()
})

/** Access の検証設定を差し替える */
function configure(teamDomain = TEAM_DOMAIN, aud = AUD) {
  config.CF_ACCESS_TEAM_DOMAIN = teamDomain
  config.CF_ACCESS_AUD = aud
}

afterEach(() => configure("", ""))

describe("verifyAccessToken", () => {
  it.each([
    KID,
    OTHER_KID,
  ])("JWKSに複数の鍵があっても、kidに対応する鍵で検証して利用者IDを取り出せること（%s）", async (kid) => {
    configure()
    const identity = await verifyAccessToken(await issueToken(signingKeys[kid], { kid }))

    expect(identity.email).toBe("user@example.com")
  })

  it("JWKSにない鍵で署名されたトークンを、kidを騙っていても拒否すること", async () => {
    configure()
    await expect(verifyAccessToken(await issueToken(await generateKey()))).rejects.toThrow(AccessTokenError)
  })

  it.each([
    null,
    "unknown-key",
    OTHER_KID,
  ])("kidが無い・未知（鍵の更新直後）・別の鍵を指すトークンを拒否すること（%s）", async (kid) => {
    configure()
    await expect(verifyAccessToken(await issueToken(signingKeys[KID], { kid }))).rejects.toThrow(
      AccessTokenError
    )
  })

  it.each([
    ["other-aud", { aud: "another-application" }],
    ["other-iss", { iss: "https://attacker.cloudflareaccess.com" }],
    ["expired", { exp: 1 }],
    ["not-yet-valid", { nbf: 9999999999 }],
    ["issued-in-future", { iat: 9999999999 }],
    ["malformed-exp", { exp: [1] }],
    ["missing-exp", { exp: null }],
    ["missing-aud", { aud: null }],
    ["missing-iss", { iss: null }],
    ["missing-email", { email: null }],
  ])("署名が正しくても、クレームが不正または欠けたトークンを拒否すること（%s）", async (_, overrides) => {
    configure()
    await expect(verifyAccessToken(await issueToken(signingKeys[KID], overrides))).rejects.toThrow(
      AccessTokenError
    )
  })

  it("公開鍵をHMACの秘密鍵に流用したトークンを拒否すること（アルゴリズム混同攻撃）", async () => {
    configure()
    const publicPem = await exportSPKI(signingKeys[KID].publicKey)
    // joseは公開鍵でのHMAC署名を拒むため、攻撃者のトークンは手で組み立てる
    const signingInput = `${base64url(JSON.stringify({ alg: "HS256", kid: KID }))}.${base64url(JSON.stringify(claims()))}`
    const signature = createHmac("sha256", publicPem).update(signingInput).digest()

    await expect(verifyAccessToken(`${signingInput}.${base64url(signature)}`)).rejects.toThrow(
      AccessTokenError
    )
  })

  it("alg=none の署名なしトークンを拒否すること", async () => {
    configure()
    const token = `${base64url(JSON.stringify({ alg: "none", kid: KID }))}.${base64url(JSON.stringify(claims()))}.`

    await expect(verifyAccessToken(token)).rejects.toThrow(AccessTokenError)
  })

  it.each([
    "",
    "abc",
    "a.b.c",
    "é.é.é",
    `${base64url("[]")}.e30.AA`,
  ])("JWTの形をしていない文字列を拒否すること（%j）", async (token) => {
    configure()
    await expect(verifyAccessToken(token)).rejects.toThrow(AccessTokenError)
  })

  it.each([
    ["http-error", 503, ""],
    ["not-json", 200, "<html></html>"],
    ["not-object", 200, []],
    ["no-keys", 200, { keys: [] }],
    ["symmetric-key", 200, { keys: [{ kty: "oct", k: "c2VjcmV0", kid: KID }] }],
    ["broken-rsa-key", 200, { keys: [{ kty: "RSA", kid: KID }] }],
  ])("公開鍵を取得できないときは信頼せず、失敗をキャッシュしないこと（%s）", async (_, status, body) => {
    // JWKSの取得結果はチームドメインごとにキャッシュされるため、他のテストと別のドメインにする
    const teamDomain = `${randomUUID()}.cloudflareaccess.com`
    configure(teamDomain)
    let requests = 0
    httpMock()
      .get(`https://${teamDomain}`)
      .intercept({ path: CERTS_PATH })
      .reply(() => {
        requests += 1
        return { statusCode: status, data: typeof body === "string" ? body : JSON.stringify(body) }
      })
      .times(2)
    const token = await issueToken(await generateKey())

    for (let i = 0; i < 2; i++) {
      await expect(verifyAccessToken(token)).rejects.toThrow(AccessTokenError)
    }

    expect(requests).toBe(2)
  })

  it("検証設定が無いときは、トークンがあっても信頼しないこと", async () => {
    configure("", "")
    await expect(verifyAccessToken("dummy.token.value")).rejects.toThrow(AccessTokenError)
  })
})
