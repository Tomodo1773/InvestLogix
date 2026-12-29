from datetime import datetime
from zoneinfo import ZoneInfo

from sqlalchemy import (
    BigInteger,
    Boolean,
    Column,
    Date,
    DateTime,
    Enum,
    Float,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    Integer,
    String,
    UniqueConstraint,
)
from sqlalchemy.orm import DeclarativeBase, relationship

JST = ZoneInfo("Asia/Tokyo")


def get_jst_now() -> datetime:
    """現在の日本時間を返す"""
    return datetime.now(JST)


class Base(DeclarativeBase):
    pass


class Stock(Base):
    """
    基本情報のみを保持する既存テーブル
    """

    __tablename__ = "stocks"

    symbol = Column(String(15), primary_key=True)  # [SYSTEM] 銘柄コード (例: "AAPL", "JP90C000BRT6")
    name = Column(String(100), nullable=False)  # [API_FETCH] 銘柄名 (例: "Apple Inc.")
    name_en = Column(String(100))  # [API_FETCH] 英語名 (例: "Apple Inc.")
    market = Column(String(20), nullable=False)  # [API_FETCH] 上場市場 (例: "JPX", "NYSE", "NASDAQ")
    security_type = Column(
        Enum("STOCK", "ETF", "REIT", "FUND", name="security_types"), nullable=False
    )  # [SYSTEM] 証券種別 (例: "STOCK")
    currency = Column(String(3), nullable=False)  # [SYSTEM] 通貨 (例: "USD", "JPY")
    last_updated = Column(
        DateTime(timezone=True), default=get_jst_now, onupdate=get_jst_now
    )  # [SYSTEM] 最終更新日時（JST）

    holdings = relationship("Holding", back_populates="stock")  # Holding モデルとの関連
    transactions = relationship("Transaction", back_populates="stock")  # Transaction モデルとの関連
    dividend = relationship("Dividend", back_populates="stock")  # Dividend モデルとの関連
    jpx_detail = relationship(
        "StockJPXDetail", back_populates="stock", uselist=False
    )  # StockJPXDetail モデルとの関連
    us_detail = relationship(
        "StockUSDetail", back_populates="stock", uselist=False
    )  # StockUSDetail モデルとの関連


class StockJPXDetail(Base):
    """
    日本株の詳細情報を管理するテーブル
    """

    __tablename__ = "stock_jpx_details"

    symbol = Column(
        String(15), ForeignKey("stocks.symbol"), primary_key=True
    )  # [SYSTEM] 銘柄コード (例: "86970.T", "JP90C000BRT6")
    sector_17_code = Column(String(2))  # [API_FETCH] 17業種区分コード (例: "16")
    sector_17_name = Column(String(50))  # [API_FETCH] 17業種区分名 (例: "金融（除く銀行）")
    sector_33_code = Column(String(4))  # [API_FETCH] 33業種区分コード (例: "7200")
    sector_33_name = Column(String(50))  # [API_FETCH] 33業種区分名 (例: "その他金融業")
    market_segment = Column(
        String(20), nullable=False
    )  # [API_FETCH] 市場区分 (プライム/スタンダード/グロース)
    market_code = Column(String(20))  # [API_FETCH] 規模区分 (例: "TOPIX Large70")
    market_name = Column(String(50))  # [API_FETCH] 規模区分名
    margin_trading = Column(Boolean, default=True)  # [API_FETCH] 信用取引可能か
    last_updated = Column(
        DateTime(timezone=True), default=get_jst_now, onupdate=get_jst_now
    )  # [SYSTEM] データの最終更新日時（JST）

    stock = relationship("Stock", back_populates="jpx_detail")  # Stock モデルとの関連


class StockUSDetail(Base):
    """
    米国株の追加情報
    """

    __tablename__ = "stock_us_details"

    symbol = Column(String(15), ForeignKey("stocks.symbol"), primary_key=True)  # [SYSTEM] 銘柄コード
    gics_sector = Column(String(50))  # [API_FETCH] GICSセクター
    gics_industry = Column(String(50))  # [API_FETCH] GICS業種
    sp500_component = Column(Boolean, default=False)  # [API_FETCH] S&P500構成銘柄か
    market = Column(String(20), nullable=False)  # [API_FETCH] 市場情報

    stock = relationship("Stock", back_populates="us_detail")


class StockSplit(Base):
    """
    株式分割履歴を管理するテーブル
    """

    __tablename__ = "stock_splits"

    split_id = Column(Integer, primary_key=True)  # [SYSTEM] 分割ID
    user_id = Column(Integer, ForeignKey("users.user_id"), nullable=False)  # [SYSTEM] ユーザーID
    symbol = Column(String(15), ForeignKey("stocks.symbol"), nullable=False)  # [SYSTEM] 銘柄コード
    split_date = Column(
        DateTime(timezone=True), nullable=False
    )  # [USER_INPUT] 分割基準日（この日より前の取引が調整対象）
    split_ratio = Column(Float, nullable=False)  # [USER_INPUT] 分割比率（例: 4:1分割なら4.0、1:2併合なら0.5）
    created_at = Column(DateTime(timezone=True), default=get_jst_now)  # [SYSTEM] 登録日時（JST）

    user = relationship("User", backref="stock_splits")  # User モデルとの関連
    stock = relationship("Stock", backref="splits")  # Stock モデルとの関連

    __table_args__ = (UniqueConstraint("user_id", "symbol", "split_date", name="uq_user_symbol_split_date"),)


class User(Base):
    """
    user_id: ユーザーID
    username: ユーザー名
    email: メールアドレス
    created_at: 登録日時
    slack_user_id: Slack User ID（通知送信先）
    is_admin: 管理者権限フラグ

    認証はCloudflare Accessに委譲しているため、パスワードは保持しない。
    email が Access の利用者との紐付けキーになる。
    """

    __tablename__ = "users"

    user_id = Column(Integer, primary_key=True)  # [SYSTEM] ユーザーID
    username = Column(String(50), unique=True, nullable=False)  # [USER_INPUT] ユーザー名
    email = Column(String(100), unique=True, nullable=False)  # [USER_INPUT] メールアドレス
    created_at = Column(DateTime(timezone=True), default=get_jst_now)  # [SYSTEM] 登録日時（JST）
    slack_user_id = Column(String(100), unique=True)  # [USER_INPUT] Slack User ID
    is_admin = Column(Boolean, default=False)  # [SYSTEM] 管理者権限フラグ

    accounts = relationship("Account", back_populates="user")
    holdings = relationship("Holding", back_populates="user")
    transactions = relationship("Transaction", back_populates="user")
    dividend = relationship("Dividend", back_populates="user")
    portfolio_history = relationship("PortfolioHistory", back_populates="user")


class Account(Base):
    """
    証券口座（名義の器）を管理するテーブル
    """

    __tablename__ = "accounts"

    account_id = Column(Integer, primary_key=True)  # [SYSTEM] 口座ID
    user_id = Column(Integer, ForeignKey("users.user_id"), nullable=False)  # [SYSTEM] ユーザーID
    name = Column(String(50), nullable=False)  # [USER_INPUT] 口座名 (例: "自分", "長男", "次男")
    nisa_type = Column(
        Enum("adult", "minor", name="nisa_types"),
        nullable=False,
        default="adult",
    )  # [USER_INPUT] NISA枠ルール区分 ("adult": 成人NISA, "minor": こどもNISA)
    created_at = Column(DateTime(timezone=True), default=get_jst_now)  # [SYSTEM] 登録日時（JST）

    user = relationship("User", back_populates="accounts")
    transactions = relationship("Transaction", back_populates="account", overlaps="user,transactions")
    dividends = relationship("Dividend", back_populates="account", overlaps="user,dividend")
    portfolio_history = relationship(
        "PortfolioHistory", back_populates="account", overlaps="user,portfolio_history"
    )

    __table_args__ = (
        UniqueConstraint("user_id", "name", name="uq_accounts_user_name"),
        UniqueConstraint("user_id", "account_id", name="uq_accounts_user_account"),
    )


class Holding(Base):
    """
    保有銘柄の情報と損益状況を管理するテーブル
    """

    __tablename__ = "holdings"

    user_id = Column(Integer, ForeignKey("users.user_id"), primary_key=True)  # [SYSTEM] ユーザーID
    symbol = Column(String(15), ForeignKey("stocks.symbol"), primary_key=True)  # [SYSTEM] 銘柄コード

    # 保有情報
    quantity = Column(Float, nullable=False)  # [AUTO_CALC] 保有数量
    average_cost = Column(Float, nullable=False)  # [AUTO_CALC] 平均取得単価（取得価格合計 / 保有数量）
    total_cost = Column(Float, nullable=False)  # [AUTO_CALC] 取得価格合計（Transactionから取得）

    # 現在値情報
    current_price = Column(Float)  # [API_FETCH] 現在価格（円建て）
    current_price_usd = Column(Float)  # [API_FETCH] 現在価格（ドル建て、米国株のみ）
    market_value = Column(Float)  # [AUTO_CALC] 時価評価額（円建て、現在価格 * 保有数量）
    market_value_usd = Column(Float)  # [AUTO_CALC] 時価評価額（ドル建て、米国株のみ）
    realized_pl = Column(Float, default=0.0)  # [AUTO_CALC] 売却益（（平均取得単価 - 現在価格） * 保有数量）
    total_dividend = Column(Float, default=0.0)  # [AUTO_CALC] 配当総額
    unrealized_pl = Column(Float)  # [AUTO_CALC] 評価損益（時価評価額 - 取得価格合計）
    unrealized_pl_percentage = Column(Float)  # [AUTO_CALC] 評価損益率（評価損益 / 取得価格合計）
    total_pl = Column(Float)  # [AUTO_CALC] 全体損益（含み益 + 実現損益 + 配当）
    total_pl_percentage = Column(Float)  # [AUTO_CALC] 全体損益率（全体損益 / 取得価格合計）
    note = Column(String(2000))  # [USER_INPUT] 投資意図のメモ
    last_updated = Column(
        DateTime(timezone=True), default=get_jst_now, onupdate=get_jst_now
    )  # [SYSTEM] 最終更新日時（JST）

    user = relationship("User", back_populates="holdings")
    stock = relationship("Stock", back_populates="holdings")


class Transaction(Base):
    __tablename__ = "transactions"

    transaction_id = Column(Integer, primary_key=True)  # [SYSTEM] トランザクションID
    user_id = Column(Integer, ForeignKey("users.user_id"), nullable=False)  # [SYSTEM] ユーザーID
    account_id = Column(Integer, nullable=False)  # [USER_INPUT] 口座ID
    symbol = Column(String(15), ForeignKey("stocks.symbol"), nullable=False)  # [USER_INPUT] 銘柄コード
    transaction_type = Column(
        Enum("buy", "sell", name="transaction_types"), nullable=False
    )  # [USER_INPUT] トランザクションタイプ (例: "buy", "sell")
    quantity = Column(Float, nullable=False)  # [USER_INPUT] 数量
    price = Column(Float, nullable=False)  # [USER_INPUT] 価格（日本円）
    usd_price = Column(Float)  # [USER_INPUT] 米国株のドル建て価格（API取得値など）
    adjusted_price = Column(Float)  # [AUTO_CALC] 株式分割による調整後の価格
    adjusted_quantity = Column(Float)  # [AUTO_CALC] 株式分割による調整後の数量
    transaction_date = Column(
        DateTime(timezone=True), default=get_jst_now
    )  # [USER_INPUT] トランザクション日時（JST固定）
    settlement_date = Column(Date, nullable=True)  # [USER_INPUT] 受渡日（NISA年間枠集計基準）
    account_type = Column(
        Enum(
            "ジュニアNISA", "旧NISA", "NISA(つみたて投資枠)", "NISA(成長投資枠)", "特定", name="account_types"
        ),
        nullable=False,
    )  # [USER_INPUT] 預かり種別
    fee = Column(Float, nullable=False)  # [USER_INPUT] 手数料
    tax = Column(Float, nullable=False)  # [USER_INPUT] 税金
    realized_pl = Column(
        Float, default=0.0, nullable=False
    )  # [AUTO_CALC] この取引での実現損益（売却時のみ。買付時は0）

    user = relationship("User", back_populates="transactions", overlaps="account,transactions")
    account = relationship("Account", back_populates="transactions", overlaps="user,transactions")
    stock = relationship("Stock", back_populates="transactions")

    __table_args__ = (
        ForeignKeyConstraint(
            ["user_id", "account_id"],
            ["accounts.user_id", "accounts.account_id"],
            name="fk_transactions_user_account",
        ),
        Index(
            "ix_transactions_user_symbol_account_type",
            "user_id",
            "symbol",
            "account_type",
        ),
        Index(
            "ix_transactions_user_account_date",
            "user_id",
            "account_id",
            "transaction_date",
            "transaction_id",
        ),
        Index(
            "ix_transactions_user_id_transaction_date_transaction_id",
            "user_id",
            "transaction_date",
            "transaction_id",
        ),
    )


class PortfolioHistory(Base):
    """
    ポートフォリオ全体の資産推移履歴
    """

    __tablename__ = "portfolio_history"

    history_id = Column(Integer, primary_key=True)  # [SYSTEM] 履歴ID
    user_id = Column(Integer, ForeignKey("users.user_id"), nullable=False)  # [SYSTEM] ユーザーID
    account_id = Column(Integer, nullable=True)  # [SYSTEM] 口座ID（NULLは全口座合算）
    date = Column(
        DateTime(timezone=True), nullable=False, default=get_jst_now
    )  # [SYSTEM] 記録日時（JST固定）
    total_cost = Column(Float, nullable=False)  # [AUTO_CALC] 取得価額合計
    total_market_value = Column(Float, nullable=False)  # [AUTO_CALC] 時価評価額合計
    total_unrealized_pl = Column(Float, nullable=False)  # [AUTO_CALC] 評価損益合計
    total_unrealized_pl_percentage = Column(Float, nullable=False)  # [AUTO_CALC] 評価損益率
    total_realized_pl = Column(Float, nullable=False)  # [AUTO_CALC] 実現損益合計
    total_dividend = Column(Float, nullable=False)  # [AUTO_CALC] 配当金合計
    total_pl = Column(Float, nullable=False, default=0.0)  # [AUTO_CALC] 全体損益合計
    total_pl_percentage = Column(Float, nullable=False, default=0.0)  # [AUTO_CALC] 全体損益率

    user = relationship("User", back_populates="portfolio_history", overlaps="account,portfolio_history")
    account = relationship("Account", back_populates="portfolio_history", overlaps="user,portfolio_history")

    __table_args__ = (
        ForeignKeyConstraint(
            ["user_id", "account_id"],
            ["accounts.user_id", "accounts.account_id"],
            name="fk_portfolio_history_user_account",
        ),
        UniqueConstraint(
            "user_id",
            "account_id",
            "date",
            name="uq_portfolio_history_user_account_date",
            postgresql_nulls_not_distinct=True,
        ),
    )


class PriceHistory(Base):
    """
    銘柄日次価格（調整済）。直近2週間分のみ保持し、日次バッチで更新される。
    ユーザーに紐付かない共有データ。
    """

    __tablename__ = "price_history"

    symbol = Column(String(15), ForeignKey("stocks.symbol"), primary_key=True)  # [SYSTEM] 銘柄コード
    date = Column(Date, primary_key=True)  # [SYSTEM] 取引日（営業日）
    open = Column(Float, nullable=False)  # [API_FETCH] 始値（調整済）
    high = Column(Float, nullable=False)  # [API_FETCH] 高値（調整済）
    low = Column(Float, nullable=False)  # [API_FETCH] 安値（調整済）
    close = Column(Float, nullable=False)  # [API_FETCH] 終値（調整済）
    volume = Column(BigInteger)  # [API_FETCH] 出来高（調整済）
    last_updated = Column(
        DateTime(timezone=True), default=get_jst_now, onupdate=get_jst_now
    )  # [SYSTEM] 最終更新日時（JST）

    stock = relationship("Stock", backref="price_history")


class Dividend(Base):
    __tablename__ = "dividend"

    dividend_id = Column(Integer, primary_key=True)  # [SYSTEM] 配当ID
    user_id = Column(Integer, ForeignKey("users.user_id"), nullable=False)  # [SYSTEM] ユーザーID
    account_id = Column(Integer, nullable=False)  # [USER_INPUT] 口座ID
    symbol = Column(String(15), ForeignKey("stocks.symbol"), nullable=False)  # [USER_INPUT] 銘柄コード
    payment_date = Column(
        DateTime(timezone=True), nullable=False, default=get_jst_now
    )  # [USER_INPUT] 支払日（JST固定）
    shares_owned = Column(Float, nullable=False)  # [AUTO_CALC] 保有株数
    total_amount = Column(Float, nullable=False)  # [USER_INPUT] 配当金総額
    tax = Column(Float)  # [USER_INPUT] 税金
    fee = Column(Float)  # [USER_INPUT] 手数料

    user = relationship("User", back_populates="dividend", overlaps="account,dividends")
    account = relationship("Account", back_populates="dividends", overlaps="user,dividend")
    stock = relationship("Stock", back_populates="dividend")

    __table_args__ = (
        ForeignKeyConstraint(
            ["user_id", "account_id"],
            ["accounts.user_id", "accounts.account_id"],
            name="fk_dividend_user_account",
        ),
        Index(
            "ix_dividend_user_account_payment_date",
            "user_id",
            "account_id",
            "payment_date",
            "dividend_id",
        ),
        Index(
            "ix_dividend_user_id_payment_date_dividend_id",
            "user_id",
            "payment_date",
            "dividend_id",
        ),
    )
