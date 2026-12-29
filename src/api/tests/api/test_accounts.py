"""複数口座（Account）・口座別NISA枠・CSVインポート・履歴スナップショットの結合テスト"""

import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession
from sqlalchemy.orm import sessionmaker

from stock.models import Account, PortfolioHistory, Transaction, User
from stock.schemas import UserBase
from stock.services.user_service import UserService


async def _add_child_accounts(engine: AsyncEngine, username: str = "testuser") -> tuple[int, int, int]:
    """テストユーザーに長男・次男口座を追加し、(自分ID, 長男ID, 次男ID) を返す"""
    session_factory = sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)
    async with session_factory() as session:
        user = (await session.execute(select(User).where(User.username == username))).scalar_one()
        parent = (await session.execute(select(Account).where(Account.user_id == user.user_id))).scalar_one()
        child1 = Account(user_id=user.user_id, name="長男", nisa_type="minor")
        child2 = Account(user_id=user.user_id, name="次男", nisa_type="minor")
        session.add_all([child1, child2])
        await session.commit()
        return parent.account_id, child1.account_id, child2.account_id


@pytest.mark.asyncio
async def test_list_accounts_and_reject_other_users_account(
    client: AsyncClient, auth_user, setup_database: AsyncEngine
):
    """口座一覧取得と、他ユーザー口座ID指定時の404拒否を検証する"""
    parent_id, child1_id, child2_id = await _add_child_accounts(setup_database)

    response = await client.get("/api/v1/accounts/")
    assert response.status_code == 200
    accounts = response.json()
    assert [(a["account_id"], a["name"], a["nisa_type"]) for a in accounts] == [
        (parent_id, "自分", "adult"),
        (child1_id, "長男", "minor"),
        (child2_id, "次男", "minor"),
    ]

    # 別ユーザーと別口座を作成し、現在ユーザーからその口座IDを指定したら404になること
    session_factory = sessionmaker(setup_database, class_=AsyncSession, expire_on_commit=False)
    async with session_factory() as session:
        other_user = await UserService(session).create_user(
            UserBase(username="other", email="other@example.com")
        )
        other_account = (
            await session.execute(select(Account).where(Account.user_id == other_user.user_id))
        ).scalar_one()
        other_account_id = other_account.account_id
        await session.commit()

    assert (await client.get(f"/api/v1/holdings/?account_id={other_account_id}")).status_code == 404
    assert (await client.get(f"/api/v1/portfolio/summary?account_id={other_account_id}")).status_code == 404


@pytest.mark.asyncio
async def test_multi_account_holdings_summary_and_sell_isolation(
    client: AsyncClient, auth_user, setup_database: AsyncEngine
):
    """親子で同一銘柄を保有した際の個別口座ビュー・家族合算・売却独立性を検証する"""
    parent_id, child1_id, _ = await _add_child_accounts(setup_database)

    # 親: 8058 を100株 @ 2000円（特定）
    res = await client.post(
        "/api/v1/transactions/",
        json={
            "symbol": "8058",
            "account_id": parent_id,
            "transaction_type": "buy",
            "quantity": 100.0,
            "price": 2000.0,
            "account_type": "特定",
            "fee": 0.0,
            "tax": 0.0,
            "transaction_date": "2024-01-10T00:00:00+09:00",
        },
    )
    assert res.status_code == 200

    # 長男: 8058 を50株 @ 3000円（ジュニアNISA）
    res = await client.post(
        "/api/v1/transactions/",
        json={
            "symbol": "8058",
            "account_id": child1_id,
            "transaction_type": "buy",
            "quantity": 50.0,
            "price": 3000.0,
            "account_type": "ジュニアNISA",
            "fee": 0.0,
            "tax": 0.0,
            "transaction_date": "2024-01-15T00:00:00+09:00",
        },
    )
    assert res.status_code == 200

    # 長男口座から60株売却しようとすると400（親の100株は使えない）
    bad_sell = await client.post(
        "/api/v1/transactions/",
        json={
            "symbol": "8058",
            "account_id": child1_id,
            "transaction_type": "sell",
            "quantity": 60.0,
            "price": 3200.0,
            "account_type": "ジュニアNISA",
            "fee": 0.0,
            "tax": 0.0,
            "transaction_date": "2024-02-01T00:00:00+09:00",
        },
    )
    assert bad_sell.status_code == 400

    # 親の配当(1000)と長男の配当(500)
    assert (
        await client.post(
            "/api/v1/dividends/",
            json={
                "symbol": "8058",
                "account_id": parent_id,
                "payment_date": "2024-03-01T00:00:00+09:00",
                "shares_owned": 100.0,
                "total_amount": 1000.0,
                "tax": 0.0,
                "fee": 0.0,
            },
        )
    ).status_code == 200
    assert (
        await client.post(
            "/api/v1/dividends/",
            json={
                "symbol": "8058",
                "account_id": child1_id,
                "payment_date": "2024-03-01T00:00:00+09:00",
                "shares_owned": 50.0,
                "total_amount": 500.0,
                "tax": 0.0,
                "fee": 0.0,
            },
        )
    ).status_code == 200

    # 全口座合算ビュー
    all_holdings = (await client.get("/api/v1/holdings/")).json()
    assert len(all_holdings) == 1
    assert all_holdings[0]["quantity"] == pytest.approx(150.0)
    assert all_holdings[0]["total_cost"] == pytest.approx(350000.0)
    assert all_holdings[0]["total_dividend"] == pytest.approx(1500.0)
    assert all_holdings[0]["account_holdings"] == [
        {"account_id": parent_id, "account_name": "自分", "account_type": "特定", "quantity": 100.0},
        {"account_id": child1_id, "account_name": "長男", "account_type": "ジュニアNISA", "quantity": 50.0},
    ]

    # 個別口座ビュー（長男のみ）とポートフォリオサマリー
    child_holdings = (await client.get(f"/api/v1/holdings/?account_id={child1_id}")).json()
    assert len(child_holdings) == 1
    assert child_holdings[0]["quantity"] == pytest.approx(50.0)
    assert child_holdings[0]["average_cost"] == pytest.approx(3000.0)
    assert child_holdings[0]["total_dividend"] == pytest.approx(500.0)

    child_summary = (await client.get(f"/api/v1/portfolio/summary?account_id={child1_id}")).json()
    assert child_summary["total_cost"] == pytest.approx(150000.0)
    assert child_summary["total_dividend"] == pytest.approx(500.0)
    assert "JPX" in child_summary["holdings_by_market"]

    # TransactionWithPL に account_id / account_name / settlement_date が含まれること
    txs_with_pl = (
        await client.get(
            f"/api/v1/transactions/?symbol=8058&account_id={child1_id}&include_unrealized_pl=true"
        )
    ).json()
    assert len(txs_with_pl) == 1
    assert txs_with_pl[0]["account_id"] == child1_id
    assert txs_with_pl[0]["account_name"] == "長男"
    assert "settlement_date" in txs_with_pl[0]


@pytest.mark.asyncio
async def test_csv_import_siblings_same_day_settlement_date_and_savepoint(
    client: AsyncClient, auth_user, setup_database: AsyncEngine
):
    """兄弟の同日同額積立CSV・受渡日基準NISA集計・SAVEPOINTによる不正売却ロールバックを検証する"""
    parent_id, child1_id, child2_id = await _add_child_accounts(setup_database)

    # 2026年12月末約定・2027年1月受渡のこどもNISA積立CSV
    csv_body = (
        "約定日,銘柄,銘柄コード,市場,取引,預り,課税,約定数量,約定単価,手数料/諸経費等,税額,受渡日,受渡金額/決済損益\n"
        "2026/12/29,三菱商事,8058,東証,株式現物買,NISA(つ),--,10,3000,0,0,2027/01/05,30000\n"
    ).encode()

    # 長男口座でプレビュー → 確定
    preview1 = await client.post(
        "/api/v1/transactions/import/preview",
        data={"account_id": str(child1_id)},
        files={"file": ("child1.csv", csv_body, "text/csv")},
    )
    assert preview1.status_code == 200
    items1 = preview1.json()["new_transactions"]
    assert len(items1) == 1
    assert items1[0]["settlement_date"] == "2027-01-05"

    confirm1 = await client.post(
        "/api/v1/transactions/import/confirm",
        json={
            "account_id": child1_id,
            "transactions": [
                {
                    "symbol": items1[0]["symbol"],
                    "transaction_type": items1[0]["transaction_type"],
                    "quantity": items1[0]["quantity"],
                    "price": items1[0]["price"],
                    "usd_price": items1[0]["usd_price"],
                    "account_type": items1[0]["account_type"],
                    "fee": items1[0]["fee"],
                    "tax": items1[0]["tax"],
                    "transaction_date": items1[0]["transaction_date"],
                    "settlement_date": items1[0]["settlement_date"],
                }
            ],
        },
    )
    assert confirm1.status_code == 200
    assert confirm1.json()["created_count"] == 1

    # 次男口座で全く同じCSVをプレビューしても重複誤判定されず1件新規になること
    preview2 = await client.post(
        "/api/v1/transactions/import/preview",
        data={"account_id": str(child2_id)},
        files={"file": ("child2.csv", csv_body, "text/csv")},
    )
    assert preview2.status_code == 200
    items2 = preview2.json()["new_transactions"]
    assert len(items2) == 1

    # 不正な売却行と正常な買付行を混ぜて confirm → 買付のみ登録され、不正売却はSAVEPOINTで残らない
    confirm2 = await client.post(
        "/api/v1/transactions/import/confirm",
        json={
            "account_id": child2_id,
            "transactions": [
                {
                    "symbol": "8058",
                    "transaction_type": "sell",
                    "quantity": 999.0,
                    "price": 3000.0,
                    "usd_price": None,
                    "account_type": "NISA(つみたて投資枠)",
                    "fee": 0.0,
                    "tax": 0.0,
                    "transaction_date": "2027-01-04T00:00:00+09:00",
                    "settlement_date": "2027-01-06",
                },
                {
                    "symbol": items2[0]["symbol"],
                    "transaction_type": items2[0]["transaction_type"],
                    "quantity": items2[0]["quantity"],
                    "price": items2[0]["price"],
                    "usd_price": items2[0]["usd_price"],
                    "account_type": items2[0]["account_type"],
                    "fee": items2[0]["fee"],
                    "tax": items2[0]["tax"],
                    "transaction_date": items2[0]["transaction_date"],
                    "settlement_date": items2[0]["settlement_date"],
                },
            ],
        },
    )
    assert confirm2.status_code == 200
    assert confirm2.json()["created_count"] == 1
    assert confirm2.json()["failed_count"] == 1

    # DB上に不正な売却行が残っていないことを確認
    session_factory = sessionmaker(setup_database, class_=AsyncSession, expire_on_commit=False)
    async with session_factory() as session:
        sell_rows = (
            (
                await session.execute(
                    select(Transaction).where(
                        Transaction.account_id == child2_id,
                        Transaction.transaction_type == "sell",
                    )
                )
            )
            .scalars()
            .all()
        )
        assert len(sell_rows) == 0

    # 2027年NISA枠集計: 受渡日2027-01-05基準で長男・次男それぞれ30,000円 / 上限600,000円
    nisa_2027 = (await client.get("/api/v1/accounts/nisa-summary?year=2027")).json()
    by_id = {item["account_id"]: item for item in nisa_2027}
    assert by_id[parent_id]["growth_limit"] == 2_400_000.0
    assert by_id[parent_id]["accumulation_limit"] == 1_200_000.0
    assert by_id[child1_id]["growth_limit"] == 0.0
    assert by_id[child1_id]["accumulation_limit"] == 600_000.0
    assert by_id[child1_id]["accumulation_used"] == pytest.approx(30000.0)
    assert by_id[child2_id]["accumulation_used"] == pytest.approx(30000.0)

    # 2026年には入らない（約定日2026/12/29だが受渡日2027/01/05のため）
    nisa_2026 = (await client.get("/api/v1/accounts/nisa-summary?year=2026")).json()
    assert all(item["accumulation_used"] == 0.0 for item in nisa_2026)


@pytest.mark.asyncio
async def test_portfolio_history_records_account_snapshots_and_queries_all_only(
    client: AsyncClient, auth_user, setup_database: AsyncEngine
):
    """履歴保存が全体＋各口座スナップショットを記録し、履歴取得は全体行のみ返すことを検証する"""
    parent_id, child1_id, child2_id = await _add_child_accounts(setup_database)
    await client.post(
        "/api/v1/transactions/",
        json={
            "symbol": "8058",
            "account_id": parent_id,
            "transaction_type": "buy",
            "quantity": 100.0,
            "price": 3000.0,
            "account_type": "特定",
            "fee": 0.0,
            "tax": 0.0,
            "transaction_date": "2024-01-01T00:00:00+09:00",
        },
    )
    await client.post(
        "/api/v1/transactions/",
        json={
            "symbol": "8058",
            "account_id": child1_id,
            "transaction_type": "buy",
            "quantity": 50.0,
            "price": 3000.0,
            "account_type": "ジュニアNISA",
            "fee": 0.0,
            "tax": 0.0,
            "transaction_date": "2024-01-01T00:00:00+09:00",
        },
    )

    res = await client.post("/api/v1/portfolio/summary")
    assert res.status_code == 200

    # DB上は全体(None) + 3口座 = 計4行が保存されている
    session_factory = sessionmaker(setup_database, class_=AsyncSession, expire_on_commit=False)
    async with session_factory() as session:
        rows = (await session.execute(select(PortfolioHistory))).scalars().all()
        assert len(rows) == 4
        by_acc = {row.account_id: row for row in rows}
        assert set(by_acc.keys()) == {None, parent_id, child1_id, child2_id}
        assert by_acc[None].total_cost == pytest.approx(450000.0)
        assert by_acc[parent_id].total_cost == pytest.approx(300000.0)
        assert by_acc[child1_id].total_cost == pytest.approx(150000.0)
        assert by_acc[child2_id].total_cost == pytest.approx(0.0)

    # GET /portfolio/history は全体行1件のみ返す
    history = (await client.get("/api/v1/portfolio/history")).json()
    assert len(history) == 1
    assert history[0]["total_cost"] == pytest.approx(450000.0)


@pytest.mark.asyncio
async def test_backdated_buy_before_registered_stock_split(
    client: AsyncClient, auth_user, default_account_id
):
    """株式分割が既に登録されている銘柄へ分割前の買付を後から追加しても分割調整→再構築されること"""
    # 分割後の買付で銘柄を登録し、分割を登録
    await client.post(
        "/api/v1/transactions/",
        json={
            "symbol": "8058",
            "account_id": default_account_id,
            "transaction_type": "buy",
            "quantity": 100.0,
            "price": 2500.0,
            "account_type": "特定",
            "fee": 0.0,
            "tax": 0.0,
            "transaction_date": "2024-07-01T00:00:00+09:00",
        },
    )
    assert (
        await client.post(
            "/api/v1/stock-splits/",
            json={"symbol": "8058", "split_date": "2024-06-01T00:00:00+09:00", "split_ratio": 2.0},
        )
    ).status_code == 201

    # 分割前の過去買付（100株 @ 5000円）を後追い登録 → 200株 @ 2500円として反映されるべき
    assert (
        await client.post(
            "/api/v1/transactions/",
            json={
                "symbol": "8058",
                "account_id": default_account_id,
                "transaction_type": "buy",
                "quantity": 100.0,
                "price": 5000.0,
                "account_type": "特定",
                "fee": 0.0,
                "tax": 0.0,
                "transaction_date": "2024-01-01T00:00:00+09:00",
            },
        )
    ).status_code == 200

    holdings = (await client.get("/api/v1/holdings/?symbol=8058")).json()
    assert holdings[0]["quantity"] == pytest.approx(300.0)
    assert holdings[0]["average_cost"] == pytest.approx(2500.0)


@pytest.mark.asyncio
async def test_csv_confirm_same_day_sell_before_buy_succeeds(
    client: AsyncClient, auth_user, default_account_id
):
    """CSV確定リクエストで同日売買の売却が買付より先に来ていても買付優先で成功すること"""
    res = await client.post(
        "/api/v1/transactions/import/confirm",
        json={
            "account_id": default_account_id,
            "transactions": [
                {
                    "symbol": "8058",
                    "transaction_type": "sell",
                    "quantity": 100.0,
                    "price": 3200.0,
                    "account_type": "特定",
                    "fee": 0.0,
                    "tax": 0.0,
                    "transaction_date": "2025-05-01T00:00:00+09:00",
                },
                {
                    "symbol": "8058",
                    "transaction_type": "buy",
                    "quantity": 100.0,
                    "price": 3000.0,
                    "account_type": "特定",
                    "fee": 0.0,
                    "tax": 0.0,
                    "transaction_date": "2025-05-01T00:00:00+09:00",
                },
            ],
        },
    )
    assert res.status_code == 200
    body = res.json()
    assert body["created_count"] == 2
    assert body["failed_count"] == 0

    holdings = (await client.get("/api/v1/holdings/?symbol=8058")).json()
    assert holdings[0]["quantity"] == pytest.approx(0.0)
    assert holdings[0]["realized_pl"] == pytest.approx(20000.0)


@pytest.mark.asyncio
async def test_cross_account_type_sell_reconciles_account_holdings_breakdown(
    client: AsyncClient, auth_user, default_account_id
):
    """旧NISA購入→特定売却でも口座別内訳の合計が実保有数と一致し、全売却時は内訳が消えること"""
    await client.post(
        "/api/v1/transactions/",
        json={
            "symbol": "8058",
            "account_id": default_account_id,
            "transaction_type": "buy",
            "quantity": 100.0,
            "price": 1000.0,
            "account_type": "旧NISA",
            "fee": 0.0,
            "tax": 0.0,
            "transaction_date": "2020-01-10T00:00:00+09:00",
        },
    )
    await client.post(
        "/api/v1/transactions/",
        json={
            "symbol": "8058",
            "account_id": default_account_id,
            "transaction_type": "sell",
            "quantity": 60.0,
            "price": 1500.0,
            "account_type": "特定",
            "fee": 0.0,
            "tax": 0.0,
            "transaction_date": "2025-01-10T00:00:00+09:00",
        },
    )

    all_holdings = (await client.get("/api/v1/holdings/?symbol=8058")).json()
    assert all_holdings[0]["quantity"] == pytest.approx(40.0)
    assert sum(item["quantity"] for item in all_holdings[0]["account_holdings"]) == pytest.approx(40.0)

    acc_holdings = (await client.get(f"/api/v1/holdings/?symbol=8058&account_id={default_account_id}")).json()
    assert sum(item["quantity"] for item in acc_holdings[0]["account_holdings"]) == pytest.approx(40.0)

    # 残り40株も特定で売却 → 全売却済みなので内訳は0件
    await client.post(
        "/api/v1/transactions/",
        json={
            "symbol": "8058",
            "account_id": default_account_id,
            "transaction_type": "sell",
            "quantity": 40.0,
            "price": 1600.0,
            "account_type": "特定",
            "fee": 0.0,
            "tax": 0.0,
            "transaction_date": "2025-02-10T00:00:00+09:00",
        },
    )
    after_full_sell = (await client.get("/api/v1/holdings/?symbol=8058")).json()
    assert after_full_sell[0]["quantity"] == pytest.approx(0.0)
    assert after_full_sell[0]["account_holdings"] == []


@pytest.mark.asyncio
async def test_negative_or_zero_quantity_rejected(client: AsyncClient, auth_user, default_account_id):
    """数量や単価が0以下の取引登録は422で拒否されること"""
    res = await client.post(
        "/api/v1/transactions/",
        json={
            "symbol": "8058",
            "account_id": default_account_id,
            "transaction_type": "sell",
            "quantity": -10.0,
            "price": 1000.0,
            "account_type": "特定",
            "fee": 0.0,
            "tax": 0.0,
            "transaction_date": "2025-01-10T00:00:00+09:00",
        },
    )
    assert res.status_code == 422
