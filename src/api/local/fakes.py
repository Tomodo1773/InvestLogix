"""外部APIの代替。

httpx・httpx2（OpenAI SDK）・requests（J-Quantsの公式クライアント）の送信箇所を差し替える。
応答を用意していない通信は記録して失敗させる。アプリが例外を捕捉していても、
記録ファイルの `blocked` を見れば気づける。
"""

import json
import socket
from collections.abc import Callable
from datetime import date, timedelta
from pathlib import Path
from types import ModuleType
from typing import Any
from urllib.parse import parse_qs, urlsplit

import httpx
import httpx2
import requests

LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}
USDJPY = "150.0"
CHANGE_REASONS = (
    "===市場概況===\n代替の市場概況。\n===上昇解説===\n代替の上昇解説。\n===下落解説===\n代替の下落解説。"
)


def daily_closes(symbol: str) -> list[tuple[date, float]]:
    """直近2週間の平日の終値。銘柄ごとに値と上げ下げの向きが決まる。"""
    seed = sum(map(ord, symbol.upper()))
    base, step = 1000 + seed % 3000, 0.01 if seed % 2 else -0.01
    days = [date.today() - timedelta(days=i) for i in range(14, -1, -1)]
    weekdays = [day for day in days if day.weekday() < 5]
    return [(day, round(base * (1 + step * i), 2)) for i, day in enumerate(weekdays)]


def _jquants(path: str, query: dict[str, str], _body: Any) -> Any:
    code = query["code"]
    if path == "/v2/equities/master":
        return {
            "data": [
                {
                    "Date": date.today().isoformat(),
                    "Code": f"{code}0",
                    "CoName": f"検証銘柄{code}",
                    "CoNameEn": f"Local {code}",
                    "S17": "13",
                    "S17Nm": "商社・卸売",
                    "S33": "6050",
                    "S33Nm": "卸売業",
                    "ScaleCat": "-",
                    "Mkt": "0111",
                    "MktNm": "プライム",
                    "Mrgn": "1",
                    "MrgnNm": "信用",
                    "ProdCat": "011",
                }
            ]
        }
    if path == "/v2/equities/bars/daily":
        price_keys = ("O", "H", "L", "C", "AdjO", "AdjH", "AdjL", "AdjC")
        return {
            "data": [
                {"Date": day.isoformat(), "Code": code, "Vo": 1000, "AdjVo": 1000}
                | dict.fromkeys(price_keys, close)
                for day, close in daily_closes(code)
            ]
        }
    return None


def _tiingo(path: str, _query: dict[str, str], _body: Any) -> Any:
    symbol = path.split("/")[3]
    return [
        {"date": f"{day.isoformat()}T00:00:00.000Z", "adjVolume": 1000}
        | dict.fromkeys(("adjOpen", "adjHigh", "adjLow", "adjClose"), round(close / 10, 2))
        for day, close in daily_closes(symbol)
    ]


def _alphavantage(_path: str, query: dict[str, str], _body: Any) -> Any:
    match query["function"]:
        case "OVERVIEW":
            return {
                "Symbol": query["symbol"],
                "Name": f"Local {query['symbol']}",
                "Exchange": "NASDAQ",
                "Sector": "Technology",
                "Industry": "Software",
            }
        case "CURRENCY_EXCHANGE_RATE":
            return {"Realtime Currency Exchange Rate": {"5. Exchange Rate": USDJPY}}
        case "FX_DAILY":
            days = [date.today() - timedelta(days=i) for i in range(1500)]
            return {"Time Series FX (Daily)": {day.isoformat(): {"4. close": USDJPY} for day in days}}
    return None


def _mufg_fund(path: str, _query: dict[str, str], _body: Any) -> Any:
    return {"datasets": [{"fund_name": f"検証ファンド{path.rsplit('/', 1)[-1]}", "nav": 25000}]}


def _slack(path: str, _query: dict[str, str], _body: Any) -> Any:
    return {
        "/api/conversations.open": {"ok": True, "channel": {"id": "D_LOCAL"}},
        "/api/chat.postMessage": {"ok": True},
    }.get(path)


def _openai(path: str, _query: dict[str, str], body: Any) -> Any:
    if path != "/v1/responses":
        return None
    # 出力スキーマの指定があるのは投信の通貨分類だけ
    text = json.dumps({"currency": "USD"}) if "text" in body else CHANGE_REASONS
    content = [{"type": "output_text", "text": text, "annotations": []}]
    return {
        "id": "resp_local",
        "object": "response",
        "created_at": 0,
        "model": body["model"],
        "status": "completed",
        "output": [
            {
                "type": "message",
                "id": "msg_local",
                "role": "assistant",
                "status": "completed",
                "content": content,
            }
        ],
        "parallel_tool_calls": False,
        "tool_choice": "auto",
        "tools": [],
    }


HANDLERS: dict[str, Callable[[str, dict[str, str], Any], Any]] = {
    "api.jquants.com": _jquants,
    "api.tiingo.com": _tiingo,
    "www.alphavantage.co": _alphavantage,
    "developer.am.mufg.jp": _mufg_fund,
    "slack.com": _slack,
    "api.openai.com": _openai,
}


def install(outbox: Path) -> None:
    """このプロセスから外へ出る通信をすべて代替応答か失敗に変える。"""

    def record(entry: dict[str, Any]) -> None:
        with outbox.open("a", encoding="utf-8") as file:
            file.write(json.dumps(entry, ensure_ascii=False) + "\n")

    def respond(method: str, url: str, raw_body: bytes | str | None) -> bytes:
        parts = urlsplit(url)
        host = parts.hostname or ""
        query = {key: values[0] for key, values in parse_qs(parts.query).items()}
        body = json.loads(raw_body) if raw_body else None
        handler = HANDLERS.get(host)
        answer = handler(parts.path, query, body) if handler else None
        # APIキーはURLのクエリにも入るため、宛先はパスまでしか残さない
        record(
            {"method": method, "to": f"{host}{parts.path}", "blocked": answer is None}
            | ({"body": body} if body else {})
        )
        if answer is None:
            raise ConnectionError(
                f"代替応答がありません。local/fakes.py に足してください: {host}{parts.path}"
            )
        return json.dumps(answer).encode()

    for client in (httpx, httpx2):
        _patch_httpx(client, respond)
    _patch_requests(respond)

    # 上の3つ以外のライブラリが外へ出ようとしたときの網
    resolve = socket.getaddrinfo

    def resolve_loopback_only(host: Any, *args: Any, **kwargs: Any) -> Any:
        name = host.decode() if isinstance(host, bytes) else host
        if name is not None and name not in LOOPBACK_HOSTS:
            record({"to": name, "blocked": True})
            raise socket.gaierror(f"外部への接続を遮断しました: {name}")
        return resolve(host, *args, **kwargs)

    socket.getaddrinfo = resolve_loopback_only


def _patch_httpx(client: ModuleType, respond: Callable[..., bytes]) -> None:
    def handle(_self: Any, request: Any) -> Any:
        return client.Response(
            200, json=json.loads(respond(request.method, str(request.url), request.read()))
        )

    async def handle_async(_self: Any, request: Any) -> Any:
        body = await request.aread()
        return client.Response(200, json=json.loads(respond(request.method, str(request.url), body)))

    client.HTTPTransport.handle_request = handle
    client.AsyncHTTPTransport.handle_async_request = handle_async


def _patch_requests(respond: Callable[..., bytes]) -> None:
    def send(_self: Any, request: requests.PreparedRequest, **_kwargs: Any) -> requests.Response:
        response = requests.Response()
        response.status_code = 200
        response.url = request.url
        response.request = request
        response.headers["Content-Type"] = "application/json"
        response._content = respond(request.method, request.url, request.body)
        return response

    requests.adapters.HTTPAdapter.send = send
