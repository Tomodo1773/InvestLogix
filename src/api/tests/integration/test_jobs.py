"""定時ジョブを本番と同じ `python -m stock.jobs.*` で起動し、保存と通知の結果を確かめる。

RLSが効く接続で、利用者2人ぶんを動かす。外部APIは local/fakes.py が代替する。
"""

from pathlib import Path

import psycopg
import pytest
from sqlalchemy.engine import URL
from sqlalchemy.ext.asyncio import AsyncEngine

from local.environment import blocked_requests, child_environment, read_outbox, run_child
from local.fakes import daily_closes
from tests.conftest import api_client, create_authenticated_user

QUANTITY = 10


@pytest.fixture
async def job_env(app_role_url: URL, rls_engine: AsyncEngine, tmp_path: Path) -> dict[str, str]:
    """2人の利用者がそれぞれ8058を持つDBと、そこへつなぐジョブの環境変数"""
    for name in ("alice", "bob"):
        async with api_client(rls_engine) as client:
            await create_authenticated_user(rls_engine, name, f"{name}@example.com", is_admin=False)
            await client.put("/api/v1/users/me/slack-user-id", json={"slack_user_id": f"U_{name}"})
            account_id = (await client.get("/api/v1/accounts/")).json()[0]["account_id"]
            response = await client.post(
                "/api/v1/transactions/",
                json={
                    "symbol": "8058",
                    "account_id": account_id,
                    "transaction_type": "buy",
                    "quantity": QUANTITY,
                    "price": 1000,
                    "account_type": "特定",
                    "fee": 0,
                    "tax": 0,
                    "transaction_date": "2024-01-10T00:00:00+09:00",
                },
            )
            assert response.status_code == 200
            assert response.json()["account_id"] == account_id
    return child_environment(app_role_url, tmp_path / "outbox.jsonl")


def _run_job(env: dict[str, str], name: str) -> None:
    result = run_child(env, "job", name)
    assert result.returncode == 0, result.stderr[-3000:]
    assert blocked_requests(Path(env["LOCAL_OUTBOX"])) == []


def _query(db_url: str, sql: str) -> list[tuple]:
    """ジョブとは別の接続で、RLSを通さずに保存結果を読む。"""
    with psycopg.connect(db_url.replace("+asyncpg", "")) as conn:
        return conn.execute(sql).fetchall()


def test_daily_job_saves_latest_price_and_profit(db_url: str, job_env: dict[str, str]):
    """日次ジョブで、全員の損益が最新の株価で保存されること"""
    closes = daily_closes("8058")
    holdings_sql = "SELECT current_price, unrealized_pl FROM holdings ORDER BY user_id"
    latest = closes[-1][1]
    # 取引の登録時は、conftestのモックが返す別の株価が入っている
    assert all(price != latest for price, _ in _query(db_url, holdings_sql))

    _run_job(job_env, "recalc_holdings")

    assert _query(db_url, holdings_sql) == [(latest, pytest.approx((latest - 1000) * QUANTITY))] * 2
    assert _query(db_url, "SELECT date, close FROM price_history ORDER BY date") == closes


def test_weekly_job_saves_history_and_notifies_each_user(db_url: str, job_env: dict[str, str]):
    """週次ジョブで、合算と口座別の履歴が残り、1人1通のSlack通知が送られること"""
    _run_job(job_env, "recalc_holdings")
    _run_job(job_env, "update_and_notify")

    market_value = pytest.approx(daily_closes("8058")[-1][1] * QUANTITY)
    history = _query(
        db_url,
        "SELECT user_id, account_id IS NULL, total_market_value FROM portfolio_history ORDER BY 1, 2",
    )
    assert history == [(user_id, is_total, market_value) for user_id in (1, 2) for is_total in (False, True)]

    outbox = read_outbox(Path(job_env["LOCAL_OUTBOX"]))
    opened = [entry["body"]["users"] for entry in outbox if entry["to"].endswith("conversations.open")]
    posted = [str(entry["body"]["blocks"]) for entry in outbox if entry["to"].endswith("chat.postMessage")]
    assert opened == ["U_alice", "U_bob"]
    assert len(posted) == 2
    for message in posted:
        assert "三菱商事" in message
        assert "代替の市場概況" in message
