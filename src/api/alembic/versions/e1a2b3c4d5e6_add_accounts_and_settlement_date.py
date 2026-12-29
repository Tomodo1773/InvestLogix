"""add accounts table and settlement_date

Revision ID: e1a2b3c4d5e6
Revises: b8c9d0e1f2a3
Create Date: 2026-12-29 20:00:00.000000

"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

# revision identifiers, used by Alembic.
revision: str = "e1a2b3c4d5e6"
down_revision: str | None = "b8c9d0e1f2a3"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    nisa_types_enum = sa.Enum("adult", "minor", name="nisa_types")

    # 1. accountsテーブルを作成（RLSはバックフィル後に有効化）
    op.create_table(
        "accounts",
        sa.Column("account_id", sa.Integer(), primary_key=True),
        sa.Column("user_id", sa.Integer(), sa.ForeignKey("users.user_id"), nullable=False),
        sa.Column("name", sa.String(length=50), nullable=False),
        sa.Column("nisa_type", nisa_types_enum, nullable=False, server_default="adult"),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now()),
        sa.UniqueConstraint("user_id", "name", name="uq_accounts_user_name"),
        sa.UniqueConstraint("user_id", "account_id", name="uq_accounts_user_account"),
    )

    # 2. 既存全ユーザーにデフォルト口座（「自分」, adult）を作成
    op.execute(
        """
        INSERT INTO accounts (user_id, name, nisa_type, created_at)
        SELECT user_id, '自分', 'adult', NOW()
        FROM users
        """
    )

    # 3. transactions / dividend / portfolio_history に列を追加（一時nullable）
    op.add_column("transactions", sa.Column("account_id", sa.Integer(), nullable=True))
    op.add_column("transactions", sa.Column("settlement_date", sa.Date(), nullable=True))
    op.add_column("dividend", sa.Column("account_id", sa.Integer(), nullable=True))
    op.add_column("portfolio_history", sa.Column("account_id", sa.Integer(), nullable=True))

    # 4. FORCE RLS を一時解除してデフォルト口座IDでバックフィルし、直ちにFORCEへ戻す
    #    PostgreSQLのDDLはトランザクション内で実行されるため失敗時は全体ロールバックされる
    op.execute("ALTER TABLE transactions NO FORCE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE dividend NO FORCE ROW LEVEL SECURITY")
    op.execute(
        """
        UPDATE transactions t
        SET account_id = a.account_id
        FROM accounts a
        WHERE a.user_id = t.user_id
          AND a.name = '自分'
        """
    )
    op.execute(
        """
        UPDATE dividend d
        SET account_id = a.account_id
        FROM accounts a
        WHERE a.user_id = d.user_id
          AND a.name = '自分'
        """
    )
    op.execute("ALTER TABLE transactions FORCE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE dividend FORCE ROW LEVEL SECURITY")

    # 5. NOT NULL制約・複合FK・インデックス・一意制約を付与
    op.alter_column("transactions", "account_id", nullable=False)
    op.alter_column("dividend", "account_id", nullable=False)

    op.create_foreign_key(
        "fk_transactions_user_account",
        "transactions",
        "accounts",
        ["user_id", "account_id"],
        ["user_id", "account_id"],
    )
    op.create_foreign_key(
        "fk_dividend_user_account",
        "dividend",
        "accounts",
        ["user_id", "account_id"],
        ["user_id", "account_id"],
    )
    op.create_foreign_key(
        "fk_portfolio_history_user_account",
        "portfolio_history",
        "accounts",
        ["user_id", "account_id"],
        ["user_id", "account_id"],
    )

    # 既存の ix_transactions_user_symbol_account_type は rebuild_position / 分割再計算の (user_id, symbol) 検索に効くため維持する
    op.create_index(
        "ix_transactions_user_account_date",
        "transactions",
        ["user_id", "account_id", "transaction_date", "transaction_id"],
    )
    op.create_index(
        "ix_dividend_user_account_payment_date",
        "dividend",
        ["user_id", "account_id", "payment_date", "dividend_id"],
    )

    op.drop_constraint("uq_user_date_portfolio", "portfolio_history", type_="unique")
    op.execute(
        """
        ALTER TABLE portfolio_history
        ADD CONSTRAINT uq_portfolio_history_user_account_date
        UNIQUE NULLS NOT DISTINCT (user_id, account_id, date)
        """
    )

    # 6. accountsテーブルにRLSポリシーを適用
    op.execute("ALTER TABLE accounts ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE accounts FORCE ROW LEVEL SECURITY")
    op.execute(
        """
        CREATE POLICY accounts_user_isolation ON accounts
            USING (user_id = current_setting('app.current_user_id', true)::int)
        """
    )


def downgrade() -> None:
    op.execute("DROP POLICY IF EXISTS accounts_user_isolation ON accounts")
    op.execute("ALTER TABLE accounts DISABLE ROW LEVEL SECURITY")

    op.drop_constraint("uq_portfolio_history_user_account_date", "portfolio_history", type_="unique")
    op.execute("ALTER TABLE portfolio_history NO FORCE ROW LEVEL SECURITY")
    op.execute("DELETE FROM portfolio_history WHERE account_id IS NOT NULL")
    op.execute("ALTER TABLE portfolio_history FORCE ROW LEVEL SECURITY")
    op.create_unique_constraint("uq_user_date_portfolio", "portfolio_history", ["user_id", "date"])

    op.drop_index("ix_dividend_user_account_payment_date", table_name="dividend")
    op.drop_index("ix_transactions_user_account_date", table_name="transactions")

    op.drop_constraint("fk_portfolio_history_user_account", "portfolio_history", type_="foreignkey")
    op.drop_constraint("fk_dividend_user_account", "dividend", type_="foreignkey")
    op.drop_constraint("fk_transactions_user_account", "transactions", type_="foreignkey")

    op.drop_column("portfolio_history", "account_id")
    op.drop_column("dividend", "account_id")
    op.drop_column("transactions", "settlement_date")
    op.drop_column("transactions", "account_id")

    op.drop_table("accounts")
    sa.Enum(name="nisa_types").drop(op.get_bind(), checkfirst=True)
