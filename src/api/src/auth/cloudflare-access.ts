/**
 * Cloudflare Access が発行した JWT の検証
 *
 * Cloudflare は Access で保護したアプリケーションへのリクエストに `Cf-Access-Jwt-Assertion` ヘッダーを付与する。
 * ヘッダーが存在することは信頼の根拠にならないため、Access チームの JWKS で署名を検証し、
 * issuer / audience / 有効期限まで確認する。これにより Cloudflare を迂回した Cloud Run への直アクセスも拒否できる。
 *
 * このモジュールは外部トークンの検証だけを担当する。アプリ内ユーザーへの解決は user-context.ts が行う。
 */
import { createLocalJWKSet, decodeProtectedHeader, importJWK, type JSONWebKeySet, jwtVerify } from "jose"
import { config } from "../config.ts"
import { ensureOk } from "../services/http.ts"
import { timedCache } from "../utils/cache.ts"

// Cloudflare が Access 通過後のリクエストに付与する JWT のヘッダー名
export const ACCESS_JWT_HEADER = "Cf-Access-Jwt-Assertion"

// Cloudflare の署名鍵は数週間単位でしか入れ替わらないため、1時間キャッシュすれば足りる
const JWKS_CACHE_SECONDS = 60 * 60
const JWKS_TIMEOUT_MS = 5000

export class AccessTokenError extends Error {}

/** Access が保証する利用者ID。email は IdP が確認済みで、アプリ内ユーザーとの紐付けキーになる */
export type AccessIdentity = { email: string }

/**
 * チームの公開鍵（JWKS）を取得する
 * - 取得や形式の失敗は例外にしてキャッシュしない。使える鍵が1つも無い応答も信頼できないので失敗扱い
 * - 未知のkidで取得し直すことはしない。偽のkidを大量に送られても Cloudflare へ問い合わせが増えない
 */
const fetchJwks = timedCache(JWKS_CACHE_SECONDS, async (teamDomain: string) => {
  const response = await fetch(`https://${teamDomain}/cdn-cgi/access/certs`, {
    signal: AbortSignal.timeout(JWKS_TIMEOUT_MS),
  })
  const jwks = (await ensureOk(response, "Cloudflare Access JWKS").json()) as JSONWebKeySet | null
  if (!Array.isArray(jwks?.keys)) throw new Error("JWKSに公開鍵がありません")
  // RS256の公開鍵として読めるものが1つも無ければ、取得失敗として扱う（使えない鍵を1時間キャッシュしない）
  // （joseの importJWK は対称鍵(oct)をアルゴリズムと無関係に受け付けるため、RSAであることも確かめる）
  const usable = await Promise.all(
    jwks.keys.map(
      (jwk) =>
        jwk.kty === "RSA" &&
        importJWK(jwk, "RS256").then(
          () => true,
          () => false
        )
    )
  )
  if (!usable.includes(true)) throw new Error("JWKSにRS256の公開鍵がありません")
  return createLocalJWKSet(jwks)
})

/**
 * Access JWT を検証して外部IDを返す
 * - 署名・issuer・audience・有効期限のいずれかが不正、または欠けていれば AccessTokenError
 */
export async function verifyAccessToken(token: string): Promise<AccessIdentity> {
  const teamDomain = config.CF_ACCESS_TEAM_DOMAIN
  const audience = config.CF_ACCESS_AUD
  if (!teamDomain || !audience) throw new AccessTokenError("Cloudflare Accessの検証設定が未構成です")

  let payload: Record<string, unknown>
  try {
    // kid の無いトークンは、JWKSの鍵が1つでも他の鍵を試さず拒否する
    if (!decodeProtectedHeader(token).kid) throw new AccessTokenError("Access JWTにkidがありません")
    ;({ payload } = await jwtVerify(token, await fetchJwks(teamDomain), {
      algorithms: ["RS256"],
      issuer: `https://${teamDomain}`,
      audience,
      requiredClaims: ["exp", "aud", "iss"],
    }))
  } catch (error) {
    // 形式不正・署名不一致・JWKS取得失敗など、信頼できない理由はすべて401にする
    throw error instanceof AccessTokenError ? error : new AccessTokenError(String(error))
  }

  // 発行日時が未来のトークンは時計の狂いか偽造なので受け入れない（joseは既定でiatを検査しない）
  if (typeof payload.iat === "number" && payload.iat > Date.now() / 1000) {
    throw new AccessTokenError("Access JWTの発行日時が未来です")
  }

  // サービストークンでの認証は email を持たない。利用者ログインのみ扱う
  const email = payload.email
  if (typeof email !== "string" || !email) throw new AccessTokenError("Access JWTにemailが含まれていません")

  return { email }
}

/** HTTPリクエストをAccess利用者IDへ変換する。REST/MCPで同じ入口を使う */
export async function authenticateAccessRequest(token: string | undefined): Promise<AccessIdentity> {
  if (config.DEV_AUTH_EMAIL) return { email: config.DEV_AUTH_EMAIL }
  if (!token) throw new AccessTokenError("Access JWTがありません")
  return verifyAccessToken(token)
}
