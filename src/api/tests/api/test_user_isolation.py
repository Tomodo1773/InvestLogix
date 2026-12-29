"""別の利用者のデータが混ざらないことを、主な取得APIをまとめて確かめる。"""

from datetime import date

import pytest
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession
from sqlalchemy.orm import sessionmaker

from stock.app import app
from stock.auth import get_access_identity
from stock.models import PriceHistory
from tests.conftest import api_client, create_authenticated_user

# 利用者ごとのデータを返すGET。増やしたらここにも足す
USER_ENDPOINTS = [
    "/api/v1/accounts/",
    "/api/v1/accounts/nisa-summary?year=2024",
    "/api/v1/holdings/",
    "/api/v1/transactions/",
    "/api/v1/transactions/monthly-summary",
    "/api/v1/transactions/yearly-summary",
    "/api/v1/dividends/",
    "/api/v1/dividends/monthly",
    "/api/v1/dividends/by-symbol",
    "/api/v1/portfolio/summary",
    "/api/v1/portfolio/history",
    "/api/v1/portfolio/weekly-performance",
    "/api/v1/stock-splits/",
]


async def _register_all(client, *, quantity: float, price: float, dividend: float) -> None:
    """同じ銘柄を両者に持たせ、混ざれば金額に出るようにする。"""
    account_id = (await client.get("/api/v1/accounts/")).json()[0]["account_id"]
    requests = [
        (
            "/api/v1/transactions/",
            {
                "symbol": "8058",
                "account_id": account_id,
                "transaction_type": "buy",
                "quantity": quantity,
                "price": price,
                "account_type": "NISA(成長投資枠)",
                "fee": 0,
                "tax": 0,
                "transaction_date": "2024-01-10T00:00:00+09:00",
            },
        ),
        (
            "/api/v1/dividends/",
            {
                "symbol": "8058",
                "account_id": account_id,
                "payment_date": "2024-03-01T00:00:00+09:00",
                "shares_owned": quantity,
                "total_amount": dividend,
                "tax": 0,
                "fee": 0,
            },
        ),
        (
            "/api/v1/stock-splits/",
            {"symbol": "8058", "split_date": "2023-01-01T00:00:00+09:00", "split_ratio": 2},
        ),
        ("/api/v1/portfolio/summary", None),
    ]
    for url, body in requests:
        response = await client.post(url, json=body)
        assert response.is_success, (url, response.text)


async def _snapshot(client) -> dict:
    result = {}
    for url in USER_ENDPOINTS:
        response = await client.get(url)
        assert response.status_code == 200, (url, response.text)
        body = response.json()
        if isinstance(body, dict):
            body.pop("timestamp", None)
        result[url] = body
    return result


@pytest.mark.asyncio
@pytest.mark.parametrize("rls", [False, True])
async def test_other_users_data_never_appears(
    setup_database: AsyncEngine, rls_engine: AsyncEngine, rls: bool
):
    """別の利用者が登録しても、自分に見える内容が変わらないこと

    - rls=False: RLSを迂回する接続。アプリ側の user_id の絞り込みだけを確かめる
    - rls=True: RLSが効く接続。利用者の設定を忘れると自分のデータも見えなくなる
    """
    engine = rls_engine if rls else setup_database
    async with api_client(engine) as client:
        alice = await create_authenticated_user(engine, "alice", "alice@example.com", is_admin=False)
        await _register_all(client, quantity=100, price=3000, dividend=1000)
        async with sessionmaker(engine, class_=AsyncSession)() as session:
            session.add_all(
                PriceHistory(
                    symbol="8058",
                    date=date.fromordinal(date.today().toordinal() - days),
                    **dict.fromkeys(("open", "high", "low", "close"), 3000 - days),
                )
                for days in range(7)
            )
            await session.commit()

        before = await _snapshot(client)
        assert before["/api/v1/holdings/"][0]["quantity"] == 100
        assert before["/api/v1/accounts/nisa-summary?year=2024"][0]["growth_used"] == 300000
        assert before["/api/v1/portfolio/summary"]["total_dividend"] == 1000
        assert len(before["/api/v1/portfolio/weekly-performance"]["all_performers"]) == 1
        assert all(before.values())

        await create_authenticated_user(engine, "bob", "bob@example.com", is_admin=False)
        await _register_all(client, quantity=7, price=1234, dividend=56)
        assert (await client.get("/api/v1/holdings/")).json()[0]["quantity"] == 7

        # 利用者の作成は認証も切り替えるため、最初の利用者へ戻して読み直す
        app.dependency_overrides[get_access_identity] = lambda: alice
        after = await _snapshot(client)
        for url in USER_ENDPOINTS:
            assert after[url] == before[url], url
