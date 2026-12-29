"""口座移行・誤取込訂正ジョブ（stock.jobs.reassign_account）のテスト"""

import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession
from sqlalchemy.orm import sessionmaker

from stock.jobs.reassign_account import run_reassign
from stock.models import Account, Dividend, Transaction, User
from stock.schemas import NisaType


@pytest.mark.asyncio
async def test_reassign_account_creates_accounts_and_moves_junior_nisa(
    client: AsyncClient, auth_user, default_account_id, setup_database: AsyncEngine
):
    """口座作成・ジュニアNISA移行・重複銘柄配当の検出・明示ID付け替えを検証する"""
    # 親(特定)と子(ジュニアNISA)で8058を重複保有、7203はジュニアNISA専用
    for payload in [
        {
            "symbol": "8058",
            "account_id": default_account_id,
            "transaction_type": "buy",
            "quantity": 100.0,
            "price": 2000.0,
            "account_type": "特定",
            "fee": 0.0,
            "tax": 0.0,
            "transaction_date": "2023-01-01T00:00:00+09:00",
        },
        {
            "symbol": "8058",
            "account_id": default_account_id,
            "transaction_type": "buy",
            "quantity": 50.0,
            "price": 3000.0,
            "account_type": "ジュニアNISA",
            "fee": 0.0,
            "tax": 0.0,
            "transaction_date": "2023-02-01T00:00:00+09:00",
        },
        {
            "symbol": "7203",
            "account_id": default_account_id,
            "transaction_type": "buy",
            "quantity": 30.0,
            "price": 2500.0,
            "account_type": "ジュニアNISA",
            "fee": 0.0,
            "tax": 0.0,
            "transaction_date": "2023-03-01T00:00:00+09:00",
        },
    ]:
        assert (await client.post("/api/v1/transactions/", json=payload)).status_code == 200

    # 配当（8058は重複銘柄、7203はジュニアNISA専用）
    div_8058 = (
        await client.post(
            "/api/v1/dividends/",
            json={
                "symbol": "8058",
                "account_id": default_account_id,
                "payment_date": "2023-06-01T00:00:00+09:00",
                "shares_owned": 50.0,
                "total_amount": 500.0,
                "tax": 0.0,
                "fee": 0.0,
            },
        )
    ).json()
    div_7203 = (
        await client.post(
            "/api/v1/dividends/",
            json={
                "symbol": "7203",
                "account_id": default_account_id,
                "payment_date": "2023-06-01T00:00:00+09:00",
                "shares_owned": 30.0,
                "total_amount": 300.0,
                "tax": 0.0,
                "fee": 0.0,
            },
        )
    ).json()

    session_factory = sessionmaker(setup_database, class_=AsyncSession, expire_on_commit=False)
    async with session_factory() as session:
        user = (await session.execute(select(User).where(User.username == "testuser"))).scalar_one()

        # 1. 子供2人の口座を作成
        create_report = await run_reassign(
            session,
            user.user_id,
            create_accounts=[("長男", NisaType.MINOR), ("次男", NisaType.MINOR)],
        )
        assert len(create_report.created_accounts) == 2
        child1_id = create_report.created_accounts[0][0]
        await session.commit()

        # 2. ジュニアNISA移行
        move_report = await run_reassign(
            session,
            user.user_id,
            move_junior_nisa_to=child1_id,
        )
        assert len(move_report.moved_transaction_ids) == 2
        assert move_report.moved_dividend_ids == [div_7203["dividend_id"]]
        assert [d.dividend_id for d in move_report.ambiguous_dividends] == [div_8058["dividend_id"]]
        assert move_report.violations == []
        await session.commit()

        # 3. 重複銘柄配当を手動ID指定で長男口座へ付け替え
        fix_report = await run_reassign(
            session,
            user.user_id,
            dividend_ids=[div_8058["dividend_id"]],
            to_account_id=child1_id,
        )
        assert fix_report.moved_dividend_ids == [div_8058["dividend_id"]]
        await session.commit()

        # 結果検証
        moved_div = (
            await session.execute(select(Dividend).where(Dividend.dividend_id == div_8058["dividend_id"]))
        ).scalar_one()
        assert moved_div.account_id == child1_id

        parent_txs = (
            (await session.execute(select(Transaction).where(Transaction.account_id == default_account_id)))
            .scalars()
            .all()
        )
        assert len(parent_txs) == 1
        assert parent_txs[0].account_type == "特定"

        child_accounts = (
            (await session.execute(select(Account).where(Account.user_id == user.user_id))).scalars().all()
        )
        assert len(child_accounts) == 3
