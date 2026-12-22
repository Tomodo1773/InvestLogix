"""
Cloudflare Access が発行した JWT の検証

Cloudflare は Access で保護したアプリケーションへのリクエストに `Cf-Access-Jwt-Assertion`
ヘッダーを付与する。ヘッダーが存在することは信頼の根拠にならないため、Access チームの JWKS で
署名を検証し、issuer / audience / 有効期限まで確認する。これにより Cloudflare を迂回した
Cloud Run への直アクセスも同じ経路で拒否できる。

このモジュールは外部トークンの検証だけを担当する。アプリ内ユーザーへの解決は
services/user_service.py、FastAPI への接続は auth.py が行う。
"""

from dataclasses import dataclass

import httpx
import jwt

from .database import settings
from .utils.cache import timed_cache

# Cloudflare が Access 通過後のリクエストに付与する JWT のヘッダー名
ACCESS_JWT_HEADER = "Cf-Access-Jwt-Assertion"

# Cloudflare の署名鍵は数週間単位でしか入れ替わらないため、1時間キャッシュすれば足りる
JWKS_CACHE_SECONDS = 3600
JWKS_TIMEOUT_SECONDS = 5.0


class AccessTokenError(Exception):
    """Access JWT を信頼できなかったことを表す"""


@dataclass(frozen=True)
class AccessIdentity:
    """
    Access が保証する利用者ID

    - email: IdP が確認済みのメールアドレス。これがアプリ内ユーザーとの紐付けキー
    """

    email: str


@timed_cache(seconds=JWKS_CACHE_SECONDS)
async def fetch_jwks(team_domain: str) -> jwt.PyJWKSet:
    """Access チームの公開鍵（JWK Set）を取得する。使える鍵が無い応答は例外になりキャッシュされない"""
    async with httpx.AsyncClient(timeout=JWKS_TIMEOUT_SECONDS) as client:
        response = await client.get(f"https://{team_domain}/cdn-cgi/access/certs")
        response.raise_for_status()
        jwks = response.json()

    if not isinstance(jwks, dict):
        raise AccessTokenError("JWKSの応答がJSONオブジェクトではありません")
    return jwt.PyJWKSet.from_dict(jwks)


def _select_signing_key(token: str, jwks: jwt.PyJWKSet) -> jwt.PyJWK:
    """トークンの kid と一致する公開鍵を選ぶ。一致しなければ他の鍵は試さず拒否する"""
    kid = jwt.get_unverified_header(token).get("kid")
    for key in jwks.keys:
        if kid and key.key_id == kid:
            return key
    raise AccessTokenError("Access JWTのkidに一致する公開鍵がありません")


async def verify_access_token(token: str) -> AccessIdentity:
    """
    Access JWT を検証して外部IDを返す
    - token: Cf-Access-Jwt-Assertion ヘッダーの値
    - 署名・issuer・audience・有効期限のいずれかが不正、または欠けていれば AccessTokenError
    """
    if not settings.CF_ACCESS_TEAM_DOMAIN or not settings.CF_ACCESS_AUD:
        raise AccessTokenError("Cloudflare Accessの検証設定が未構成です")

    issuer = f"https://{settings.CF_ACCESS_TEAM_DOMAIN}"

    try:
        jwks = await fetch_jwks(settings.CF_ACCESS_TEAM_DOMAIN)
        claims = jwt.decode(
            token,
            _select_signing_key(token, jwks),
            algorithms=["RS256"],
            audience=settings.CF_ACCESS_AUD,
            issuer=issuer,
            options={"require": ["exp", "aud", "iss"]},
        )
    except (jwt.PyJWTError, httpx.HTTPError, ValueError) as e:
        # ValueError は JWKS の応答が JSON でない場合
        raise AccessTokenError(str(e)) from e

    email = claims.get("email")
    if not email:
        # サービストークンでの認証は email を持たない。第1段階では利用者ログインのみ扱う
        raise AccessTokenError("Access JWTにemailが含まれていません")

    return AccessIdentity(email=email)


async def authenticate_access_request(token: str | None) -> AccessIdentity:
    """HTTPリクエストをAccess利用者IDへ変換する。REST/MCPで同じ入口を使う。"""
    if settings.DEV_AUTH_EMAIL:
        return AccessIdentity(email=settings.DEV_AUTH_EMAIL)
    if not token:
        raise AccessTokenError("Access JWTがありません")
    return await verify_access_token(token)
