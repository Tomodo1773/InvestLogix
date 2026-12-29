"""add app role that cannot bypass RLS

Revision ID: c7d8e9f0a1b2
Revises: e1a2b3c4d5e6
Create Date: 2026-12-30 08:00:00.000000

"""

from collections.abc import Sequence

from alembic import op

revision: str = "c7d8e9f0a1b2"
down_revision: str | None = "e1a2b3c4d5e6"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

# Supabaseの postgres はBYPASSRLSを持ち、FORCEを付けたテーブルのRLSも素通りする。
# API・MCP・ジョブが使う、素通りできないロール。設計は docs/adr/0006-app-database-role.md
APP_ROLE = "investlogix_app"

USER_TABLES = ["accounts", "holdings", "transactions", "dividend", "portfolio_history", "stock_splits"]
SHARED_TABLES = ["stocks", "stock_jpx_details", "stock_us_details", "price_history"]

# トランザクション終了後の設定値は空文字になり、そのまま ::int するとエラーになる。NULLにして0件とする
CURRENT_USER_ID = "NULLIF(current_setting('app.current_user_id', true), '')::int"


def upgrade() -> None:
    # ロールはDBをまたいで共有されるため、すでにあれば使う。
    # パスワードはリポジトリに置けないので、ログインの許可は適用後に手で行う（infra/README.md）
    op.execute(
        f"""
        DO $$ BEGIN
            IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '{APP_ROLE}') THEN
                CREATE ROLE {APP_ROLE} NOLOGIN;
            END IF;
        END $$
        """
    )
    op.execute(f"GRANT USAGE ON SCHEMA public TO {APP_ROLE}")
    op.execute(f"GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO {APP_ROLE}")
    op.execute(
        f"GRANT SELECT, INSERT, UPDATE, DELETE ON {', '.join(USER_TABLES + SHARED_TABLES)} TO {APP_ROLE}"
    )

    for table in USER_TABLES:
        op.execute(f"ALTER POLICY {table}_user_isolation ON {table} USING (user_id = {CURRENT_USER_ID})")

    # TO を省くと、SupabaseのData APIが使う anon にも公開される
    for table in SHARED_TABLES:
        op.execute(f"CREATE POLICY {table}_app_access ON {table} TO {APP_ROLE} USING (true)")

    # 認証時のメールアドレス検索とジョブの対象者一覧は、利用者が決まる前に全員分を読む
    op.execute(f"GRANT SELECT, INSERT, UPDATE (slack_user_id) ON users TO {APP_ROLE}")
    op.execute(f"CREATE POLICY users_app_select ON users FOR SELECT TO {APP_ROLE} USING (true)")
    op.execute(f"CREATE POLICY users_app_insert ON users FOR INSERT TO {APP_ROLE} WITH CHECK (true)")
    op.execute(
        f"CREATE POLICY users_app_update ON users FOR UPDATE TO {APP_ROLE} USING (user_id = {CURRENT_USER_ID})"
    )


def downgrade() -> None:
    for action in ("select", "insert", "update"):
        op.execute(f"DROP POLICY users_app_{action} ON users")
    for table in SHARED_TABLES:
        op.execute(f"DROP POLICY {table}_app_access ON {table}")
    for table in USER_TABLES:
        op.execute(
            f"ALTER POLICY {table}_user_isolation ON {table} "
            "USING (user_id = current_setting('app.current_user_id', true)::int)"
        )

    # ロールは他のDBからも使われうるため、権限だけを外して残す
    op.execute(f"REVOKE ALL ON ALL TABLES IN SCHEMA public FROM {APP_ROLE}")
    op.execute(f"REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM {APP_ROLE}")
    op.execute(f"REVOKE USAGE ON SCHEMA public FROM {APP_ROLE}")
