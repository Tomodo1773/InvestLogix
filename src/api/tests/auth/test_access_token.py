"""Cloudflare Access JWT の検証のテスト

Cloudflareを迂回した直アクセスを拒否できることが要点なので、正しく署名されたトークンだけを
受け入れ、信頼できないトークンは必ず AccessTokenError（401）になり、他の例外（500）に
ならないことを確認する。
"""

import base64
import hashlib
import hmac
import json

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa

from stock import cloudflare_access
from stock.cloudflare_access import AccessTokenError, fetch_jwks, verify_access_token
from stock.database import settings
from stock.utils.cache import invalidate_cache
from stock.utils.datetime import now_jst

TEAM_DOMAIN = "example.cloudflareaccess.com"
ISSUER = f"https://{TEAM_DOMAIN}"
AUD = "test-audience-tag"
KID = "current-key"
OTHER_KID = "previous-key"


def _generate_key() -> rsa.RSAPrivateKey:
    return rsa.generate_private_key(public_exponent=65537, key_size=2048)


def _to_jwk(key: rsa.RSAPrivateKey, kid: str) -> dict:
    """Cloudflareの certs エンドポイントと同じ形の公開鍵を作る"""
    public_jwk = jwt.algorithms.RSAAlgorithm.to_jwk(key.public_key(), as_dict=True)
    return {
        "kty": "RSA",
        "n": public_jwk["n"],
        "e": public_jwk["e"],
        "kid": kid,
        "alg": "RS256",
        "use": "sig",
    }


def _claims(**overrides) -> dict:
    """正しいクレーム一式。値に None を渡したクレームは取り除く"""
    now = int(now_jst().timestamp())
    claims = {
        "iss": ISSUER,
        "aud": [AUD],
        "sub": "access-user-uuid",
        "email": "user@example.com",
        "iat": now,
        "nbf": now,
        "exp": now + 3600,
        **overrides,
    }
    return {name: value for name, value in claims.items() if value is not None}


def _issue_token(key: rsa.RSAPrivateKey, *, kid: str | None = KID, **claims) -> str:
    headers = {"kid": kid} if kid else None
    return jwt.encode(_claims(**claims), key, algorithm="RS256", headers=headers)


def _base64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


@pytest.fixture
def signing_keys(mocker) -> dict[str, rsa.RSAPrivateKey]:
    """Access の検証設定と JWKS 取得を差し替え、JWKS に載る2つの秘密鍵を kid ごとに返す"""
    mocker.patch.object(settings, "CF_ACCESS_TEAM_DOMAIN", TEAM_DOMAIN)
    mocker.patch.object(settings, "CF_ACCESS_AUD", AUD)

    keys = {KID: _generate_key(), OTHER_KID: _generate_key()}
    jwks = jwt.PyJWKSet.from_dict({"keys": [_to_jwk(key, kid) for kid, key in keys.items()]})
    mocker.patch.object(cloudflare_access, "fetch_jwks", mocker.AsyncMock(return_value=jwks))
    return keys


@pytest.mark.asyncio
@pytest.mark.parametrize("kid", [KID, OTHER_KID])
async def test_verify_valid_token(signing_keys, kid: str):
    """JWKSに複数の鍵があっても、kidに対応する鍵で検証して利用者IDを取り出せること"""
    identity = await verify_access_token(_issue_token(signing_keys[kid], kid=kid))

    assert identity.email == "user@example.com"


@pytest.mark.asyncio
async def test_verify_rejects_other_signing_key(signing_keys):
    """JWKSにない鍵で署名されたトークンを、kidを騙っていても拒否すること"""
    with pytest.raises(AccessTokenError):
        await verify_access_token(_issue_token(_generate_key()))


@pytest.mark.asyncio
@pytest.mark.parametrize("kid", [None, "unknown-key", OTHER_KID])
async def test_verify_rejects_kid_mismatch(signing_keys, kid: str | None):
    """kidが無い・未知（鍵の更新直後）・別の鍵を指すトークンを拒否すること"""
    with pytest.raises(AccessTokenError):
        await verify_access_token(_issue_token(signing_keys[KID], kid=kid))


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "claims",
    [
        pytest.param({"aud": "another-application"}, id="other-aud"),
        pytest.param({"iss": "https://attacker.cloudflareaccess.com"}, id="other-iss"),
        pytest.param({"exp": 1}, id="expired"),
        pytest.param({"nbf": 9999999999}, id="not-yet-valid"),
        pytest.param({"iat": 9999999999}, id="issued-in-future"),
        pytest.param({"exp": [1]}, id="malformed-exp"),
        pytest.param({"exp": None}, id="missing-exp"),
        pytest.param({"aud": None}, id="missing-aud"),
        pytest.param({"iss": None}, id="missing-iss"),
        pytest.param({"email": None}, id="missing-email"),
    ],
)
async def test_verify_rejects_invalid_claims(signing_keys, claims: dict):
    """署名が正しくても、クレームが不正または欠けたトークンを拒否すること"""
    with pytest.raises(AccessTokenError):
        await verify_access_token(_issue_token(signing_keys[KID], **claims))


@pytest.mark.asyncio
async def test_verify_rejects_hs256_signed_with_public_key(signing_keys):
    """公開鍵をHMACの秘密鍵に流用したトークンを拒否すること（アルゴリズム混同攻撃）"""
    public_pem = (
        signing_keys[KID]
        .public_key()
        .public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo)
    )
    # PyJWTは公開鍵でのHMAC署名を拒むため、攻撃者のトークンは手で組み立てる
    header = _base64url(json.dumps({"alg": "HS256", "kid": KID}).encode())
    signing_input = f"{header}.{_base64url(json.dumps(_claims()).encode())}"
    signature = hmac.new(public_pem, signing_input.encode(), hashlib.sha256).digest()

    with pytest.raises(AccessTokenError):
        await verify_access_token(f"{signing_input}.{_base64url(signature)}")


@pytest.mark.asyncio
async def test_verify_rejects_unsigned_token(signing_keys):
    """alg=none の署名なしトークンを拒否すること"""
    token = jwt.encode(_claims(), None, algorithm="none", headers={"kid": KID})

    with pytest.raises(AccessTokenError):
        await verify_access_token(token)


@pytest.mark.asyncio
@pytest.mark.parametrize("token", ["", "abc", "a.b.c", "é.é.é", f"{_base64url(b'[]')}.e30.AA"])
async def test_verify_rejects_malformed_token(signing_keys, token: str):
    """JWTの形をしていない文字列を拒否すること"""
    with pytest.raises(AccessTokenError):
        await verify_access_token(token)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "response",
    [
        pytest.param(httpx.Response(503), id="http-error"),
        pytest.param(httpx.Response(200, text="<html></html>"), id="not-json"),
        pytest.param(httpx.Response(200, json=[]), id="not-object"),
        pytest.param(httpx.Response(200, json={"keys": []}), id="no-keys"),
    ],
)
async def test_verify_rejects_when_jwks_is_unavailable(mocker, response: httpx.Response):
    """公開鍵を取得できないときは信頼せず、失敗をキャッシュしないこと"""
    mocker.patch.object(settings, "CF_ACCESS_TEAM_DOMAIN", TEAM_DOMAIN)
    mocker.patch.object(settings, "CF_ACCESS_AUD", AUD)
    response.request = httpx.Request("GET", ISSUER)
    get = mocker.patch.object(httpx.AsyncClient, "get", mocker.AsyncMock(return_value=response))
    invalidate_cache(fetch_jwks)
    token = _issue_token(_generate_key())

    for _ in range(2):
        with pytest.raises(AccessTokenError):
            await verify_access_token(token)

    assert get.await_count == 2


@pytest.mark.asyncio
async def test_verify_requires_configuration(mocker):
    """検証設定が無いときは、トークンがあっても信頼しないこと"""
    mocker.patch.object(settings, "CF_ACCESS_TEAM_DOMAIN", "")
    mocker.patch.object(settings, "CF_ACCESS_AUD", "")

    with pytest.raises(AccessTokenError):
        await verify_access_token("dummy.token.value")
