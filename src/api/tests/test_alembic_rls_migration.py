"""AlembicマイグレーションとFORCE RLS（非特権ロール）での実DB動作検証テスト。

通常のAPIテストは空のDBへのマイグレーション ＋ RLSを迂回する管理ロールで動くため、
既存データが入った状態での移行、Alembic の NO FORCE RLS バックフィルや、管理者セッションからの新規ユーザー作成時の
デフォルト口座INSERTが FORCE RLS 下で実際に通ることをここで検証する。
"""

import asyncio
import uuid
from pathlib import Path

import psycopg
import pytest
from alembic.config import Config
from sqlalchemy import text
from sqlalchemy.engine import make_url
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import NullPool

from alembic import command
from stock.database import set_rls_user_id, settings
from stock.schemas import UserBase
from stock.services.user_service import UserService

API_ROOT = Path(__file__).resolve().parents[1]


def _make_sync_url(
    base_connection_url: str,
    database: str,
    *,
    username: str | None = None,
    password: str | None = None,
) -> str:
    url = make_url(base_connection_url).set(drivername="postgresql", database=database)
    if username is not None:
        url = url.set(username=username)
    if password is not None:
        url = url.set(password=password)
    return url.render_as_string(hide_password=False)


def _make_async_url(base_connection_url: str, database: str, *, username: str, password: str) -> str:
    url = make_url(base_connection_url).set(
        drivername="postgresql+asyncpg",
        database=database,
        username=username,
        password=password,
    )
    return url.render_as_string(hide_password=False)


@pytest.mark.asyncio
async def test_alembic_migration_and_force_rls_with_non_superuser(
    base_connection_url: str, monkeypatch: pytest.MonkeyPatch
):
    """Alembic全マイグレーション適用後、非特権ロール＋FORCE RLS下で口座作成と隔離が機能すること"""
    parsed_base = make_url(base_connection_url)
    admin_url = _make_sync_url(base_connection_url, "postgres")
    db_name = f"alembic_rls_{uuid.uuid4().hex[:8]}"
    app_role = f"app_role_{uuid.uuid4().hex[:6]}"
    app_pass = "app_pass_123"

    # alembic/env.py は settings.DB_* から接続URLを組み立てるため、testcontainersの一時DB(非特権オーナー)へ差し替える
    monkeypatch.setattr(settings, "DB_USER", app_role)
    monkeypatch.setattr(settings, "DB_PASSWORD", app_pass)
    monkeypatch.setattr(settings, "DB_HOST", parsed_base.host or "localhost")
    monkeypatch.setattr(settings, "DB_PORT", str(parsed_base.port or 5432))
    monkeypatch.setattr(settings, "DB_NAME", db_name)

    def _create_db_and_role() -> None:
        with psycopg.connect(admin_url, autocommit=True) as conn:
            conn.execute(f"CREATE ROLE {app_role} LOGIN PASSWORD '{app_pass}' NOSUPERUSER NOBYPASSRLS")
            conn.execute(f'CREATE DATABASE "{db_name}" OWNER {app_role}')

    def _run_upgrade_to_prev_and_seed() -> None:
        db_sync_url = _make_sync_url(base_connection_url, db_name, username=app_role, password=app_pass)
        cfg = Config(str(API_ROOT / "alembic.ini"))
        cfg.set_main_option("script_location", str(API_ROOT / "alembic"))

        # 直前リビジョンまで適用し、既存ユーザーと取引を投入した状態で今回のマイグレーションを検証
        command.upgrade(cfg, "b8c9d0e1f2a3")

        with psycopg.connect(db_sync_url, autocommit=False) as conn:
            conn.execute(
                "INSERT INTO users (user_id, username, email, is_admin) "
                "VALUES (1, 'owner', 'owner@example.com', true)"
            )
            conn.execute("SELECT setval(pg_get_serial_sequence('users', 'user_id'), 1)")
            conn.execute(
                "INSERT INTO stocks (symbol, name, market, security_type, currency) "
                "VALUES ('8058', '三菱商事', 'JPX', 'STOCK', 'JPY')"
            )
            conn.execute("SELECT set_config('app.current_user_id', '1', false)")
            conn.execute(
                "INSERT INTO transactions (user_id, symbol, transaction_type, quantity, price, account_type, fee, tax, realized_pl) "
                "VALUES (1, '8058', 'buy', 100, 3000, '特定', 0, 0, 0)"
            )
            conn.execute(
                "INSERT INTO dividend (user_id, symbol, payment_date, shares_owned, total_amount, tax, fee) "
                "VALUES (1, '8058', NOW(), 100, 2000, 0, 0)"
            )
            conn.commit()

        # 今回のマイグレーション（NO FORCE RLS バックフィル含む）を非特権オーナーで適用・ロールバック・再適用
        command.upgrade(cfg, "head")
        command.downgrade(cfg, "b8c9d0e1f2a3")
        command.upgrade(cfg, "head")

    def _cleanup() -> None:
        with psycopg.connect(admin_url, autocommit=True) as conn:
            conn.execute(f'DROP DATABASE IF EXISTS "{db_name}" WITH (FORCE)')
            conn.execute(f"DROP ROLE IF EXISTS {app_role}")

    await asyncio.to_thread(_create_db_and_role)
    try:
        await asyncio.to_thread(_run_upgrade_to_prev_and_seed)

        # 非特権ロール（NOBYPASSRLS）で接続し、FORCE RLS 下の挙動を検証
        app_async_url = _make_async_url(base_connection_url, db_name, username=app_role, password=app_pass)
        engine = create_async_engine(app_async_url, poolclass=NullPool)
        try:
            session_factory = sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)
            async with session_factory() as session:
                # 管理者(user_id=1)のRLSコンテキストで接続
                await set_rls_user_id(session, 1)

                # 1. バックフィルされた既存取引・配当がデフォルト口座に紐付いていること
                tx_acc = (await session.execute(text("SELECT account_id FROM transactions"))).scalar_one()
                div_acc = (await session.execute(text("SELECT account_id FROM dividend"))).scalar_one()
                acc_name = (
                    await session.execute(
                        text("SELECT name FROM accounts WHERE account_id = :aid"), {"aid": tx_acc}
                    )
                ).scalar_one()
                assert tx_acc == div_acc
                assert acc_name == "自分"

                # 2. POST /users/ と同じ RLS 未設定セッションから UserService.create_user() を実行
                async with session_factory() as admin_session:
                    new_user = await UserService(admin_session).create_user(
                        UserBase(username="newuser", email="new@example.com")
                    )
                    await admin_session.commit()

                # 3. 管理者(user_id=1)のセッションからは引き続き新ユーザーの口座は見えないこと
                visible_accounts = (
                    (await session.execute(text("SELECT user_id FROM accounts"))).scalars().all()
                )
                assert visible_accounts == [1]
                await session.commit()

                # 4. コミット後も新ユーザーのコンテキストへ切り替えれば新ユーザーのデフォルト口座が見えること
                await set_rls_user_id(session, new_user.user_id)
                new_user_account_id = (
                    await session.execute(text("SELECT account_id FROM accounts"))
                ).scalar_one()

                # 5. 複合FKにより、新ユーザーが他ユーザー(user_id=1)の口座IDへ取引をINSERTできないこと
                with pytest.raises(IntegrityError):
                    async with session.begin_nested():
                        await session.execute(
                            text(
                                "INSERT INTO transactions "
                                "(user_id, account_id, symbol, transaction_type, quantity, price, account_type, fee, tax, realized_pl) "
                                "VALUES (:uid, :aid, '8058', 'buy', 1, 1000, '特定', 0, 0, 0)"
                            ),
                            {"uid": new_user.user_id, "aid": tx_acc},
                        )

                assert new_user_account_id != tx_acc
        finally:
            await engine.dispose()
    finally:
        await asyncio.to_thread(_cleanup)


def test_every_user_table_forces_rls(db_url: str):
    """user_id を持つテーブルを足したとき、RLSの設定漏れに気づけること

    users は認証前に読むため対象外。
    """
    with psycopg.connect(make_url(db_url).set(drivername="postgresql").render_as_string(False)) as conn:
        rows = conn.execute(
            """
            SELECT c.relname,
                   c.relrowsecurity AND c.relforcerowsecurity
                   AND EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid)
            FROM pg_class c
            JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'user_id' AND NOT a.attisdropped
            WHERE c.relkind = 'r' AND c.relnamespace = 'public'::regnamespace AND c.relname <> 'users'
            """
        ).fetchall()
    assert len(rows) >= 6
    assert [name for name, protected in rows if not protected] == []
