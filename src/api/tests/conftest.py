import uuid
from collections.abc import AsyncGenerator, Generator
from contextlib import asynccontextmanager
from datetime import date, timedelta
from pathlib import Path

import psycopg
import pytest
import pytest_asyncio
from alembic.config import Config
from httpx import ASGITransport, AsyncClient
from sqlalchemy.engine import URL, make_url
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, create_async_engine
from sqlalchemy.orm import sessionmaker
from testcontainers.community.postgres import PostgresContainer

from alembic import command
from local.environment import APP_ROLE, OWNER_ROLE, allow_app_login, as_role, create_owner_role
from stock.app import app
from stock.auth import get_access_identity
from stock.cloudflare_access import AccessIdentity
from stock.database import get_db, settings
from stock.schemas import UserBase
from stock.services.user_service import UserService

# pytest-asyncioのデフォルトスコープを設定
pytest_asyncio.fixture_default_loop_fixture_scope = "function"


def _render_url(url: URL) -> str:
    return url.render_as_string(hide_password=False)


def _admin_connection_url(base_connection_url: str) -> str:
    url = make_url(base_connection_url)
    url = url.set(database="postgres")
    # psycopg3はドライバ指定子を含まない形式を要求するため、postgresql://に変更
    url = url.set(drivername="postgresql")
    return _render_url(url)


def _async_db_url(base_connection_url: str, database: str) -> str:
    url = make_url(base_connection_url)
    url = url.set(drivername="postgresql+asyncpg")
    url = url.set(database=database)
    return _render_url(url)


@pytest.fixture(scope="session")
def base_connection_url() -> Generator[str]:
    container = PostgresContainer("postgres:16-alpine")
    container.start()
    try:
        yield container.get_connection_url()
    finally:
        container.stop()


TEMPLATE_DB = "template_investlogix"


def _migrate(database_url: URL) -> None:
    """本番と同じマイグレーションでDBを作り、モデル定義とのずれが無いことも確かめる。"""
    api_root = Path(__file__).resolve().parents[1]
    config = Config(str(api_root / "alembic.ini"))
    config.set_main_option("script_location", str(api_root / "alembic"))
    with pytest.MonkeyPatch.context() as patch:
        # alembic/env.py は settings.DB_* から接続先を組み立てる
        patch.setattr(settings, "DB_USER", database_url.username)
        patch.setattr(settings, "DB_PASSWORD", database_url.password)
        patch.setattr(settings, "DB_HOST", database_url.host)
        patch.setattr(settings, "DB_PORT", str(database_url.port))
        patch.setattr(settings, "DB_NAME", database_url.database)
        command.upgrade(config, "head")
        command.check(config)


@pytest.fixture(scope="session", autouse=True)
def template_database(base_connection_url: str) -> str:
    """各テストのDBの複製元。本番と同じく、所有者とアプリの接続ロールを分ける。"""
    admin_url = _admin_connection_url(base_connection_url)
    create_owner_role(admin_url)
    with psycopg.connect(admin_url, autocommit=True) as conn:
        conn.execute(f'CREATE DATABASE "{TEMPLATE_DB}" OWNER {OWNER_ROLE}')
    _migrate(as_role(base_connection_url, OWNER_ROLE, TEMPLATE_DB))
    allow_app_login(admin_url)
    return TEMPLATE_DB


@pytest.fixture(scope="function")
def db_url(base_connection_url: str, template_database: str) -> Generator[str]:
    """テストごとのDB。

    管理ロールで接続するためRLSは効かない。RLSを効かせると、アプリ側の user_id の絞り込み漏れが
    隠れて見えなくなる。RLSを効かせた確認には rls_engine を使う。
    """
    admin_url = _admin_connection_url(base_connection_url)
    db_name = f"t_{uuid.uuid4().hex[:8]}"

    with psycopg.connect(admin_url, autocommit=True) as conn:
        conn.execute(f'CREATE DATABASE "{db_name}" TEMPLATE "{template_database}" OWNER {OWNER_ROLE}')

    try:
        yield _async_db_url(base_connection_url, db_name)
    finally:
        with psycopg.connect(admin_url, autocommit=True) as conn:
            conn.execute(f'DROP DATABASE IF EXISTS "{db_name}" WITH (FORCE)')


@pytest.fixture
def app_role_url(db_url: str) -> URL:
    """db_url と同じDBへ、本番のアプリと同じ、RLSを迂回できないロールでつなぐURL"""
    return as_role(db_url, APP_ROLE, make_url(db_url).database)


@pytest_asyncio.fixture
async def rls_engine(app_role_url: URL) -> AsyncGenerator[AsyncEngine]:
    """RLSが効く接続のエンジン"""
    engine = create_async_engine(app_role_url)
    try:
        yield engine
    finally:
        await engine.dispose()


@pytest_asyncio.fixture(autouse=True, scope="function")
async def setup_database(db_url: str) -> AsyncGenerator[AsyncEngine]:
    """各テストで使用するデータベースの初期化を行うフィクスチャー

    各テスト実行前にデータベースを作成し、テスト終了後にクリーンアップを行います。

    Args:
        db_url: テスト用のデータベースURL

    Yields:
        SQLAlchemy AsyncEngine: テスト用の非同期エンジンインスタンス
    """
    test_engine = create_async_engine(db_url, echo=True, pool_size=5, max_overflow=10)

    try:
        yield test_engine
    finally:
        await test_engine.dispose()


@pytest_asyncio.fixture
async def db_session(setup_database) -> AsyncGenerator[AsyncSession]:
    """非同期データベースセッションのフィクスチャー

    各テストは独立したトランザクション内で実行され、テスト終了後に自動的にロールバックされます。

    Args:
        setup_database: データベースセットアップのフィクスチャー

    Yields:
        AsyncSession: テスト用の非同期セッションインスタンス
    """
    TestingSessionLocal = sessionmaker(setup_database, class_=AsyncSession, expire_on_commit=False)

    # session.begin() でトランザクションを開始する。終了時に自動的にロールバックされる
    async with TestingSessionLocal() as session, session.begin():
        yield session


@pytest.fixture(autouse=True)
def disable_dev_auth(monkeypatch) -> None:
    """開発用の認証迂回を無効化するフィクスチャー

    ローカルの .env に DEV_AUTH_EMAIL があるとテストが素通りしてしまうため、
    認証まわりのテストが手元とCIで同じ結果になるよう常に空にする。
    """
    monkeypatch.setattr(settings, "DEV_AUTH_EMAIL", "")


async def create_authenticated_user(
    setup_database, username: str, email: str, is_admin: bool
) -> AccessIdentity:
    """テストユーザーをDBに作成し、Cloudflare Accessの認証済み利用者IDを差し替えるヘルパー

    JWTの検証（get_access_identity）だけをオーバーライドし、利用者IDからアプリ内ユーザーへの
    解決とRLS設定は本番と同じ経路を通す。
    """
    TestingSessionLocalFunc = sessionmaker(setup_database, class_=AsyncSession, expire_on_commit=False)
    async with TestingSessionLocalFunc() as session:
        await UserService(session).create_user(UserBase(username=username, email=email), is_admin=is_admin)
        await session.commit()

    identity = AccessIdentity(email=email)
    app.dependency_overrides[get_access_identity] = lambda: identity
    return identity


@pytest_asyncio.fixture
async def auth_user(client: AsyncClient, setup_database) -> AccessIdentity:
    """テスト用一般ユーザーを作成し、認証済み状態にするフィクスチャー"""
    return await create_authenticated_user(
        setup_database, username="testuser", email="test@example.com", is_admin=False
    )


@pytest_asyncio.fixture
async def auth_admin_user(client: AsyncClient, setup_database) -> AccessIdentity:
    """テスト用管理者ユーザーを作成し、認証済み状態にするフィクスチャー"""
    return await create_authenticated_user(
        setup_database, username="adminuser", email="admin@example.com", is_admin=True
    )


@asynccontextmanager
async def api_client(engine: AsyncEngine) -> AsyncGenerator[AsyncClient]:
    """指定したエンジンのDBにつながるAPIクライアント"""

    async def override_get_db():
        TestingSessionLocalFunction = sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)
        async with TestingSessionLocalFunction() as session:
            try:
                yield session
                await session.commit()
            except Exception:
                await session.rollback()
                raise
            finally:
                await session.close()

    # get_dbだけを差し替え、User解決とRLS設定は本番と同じ依存性を通す
    app.dependency_overrides[get_db] = override_get_db
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as ac:
        yield ac
    app.dependency_overrides.clear()


@pytest_asyncio.fixture
async def client(setup_database) -> AsyncGenerator[AsyncClient]:
    """非同期HTTPクライアントのフィクスチャー（テスト用のDBに接続する）"""
    async with api_client(setup_database) as ac:
        yield ac


# モックレスポンスの定義
MOCK_STOCK_OVERVIEW_RESPONSE = {
    "Symbol": "AAPL",
    "Name": "Apple Inc",
    "Exchange": "NASDAQ",
    "Sector": "Technology",
    "Industry": "Consumer Electronics",
}

# 株価モックデータ（初期価格）
MOCK_JAPAN_STOCK_PRICE_INITIAL = 3000.0  # 日本株価格（初期）
MOCK_US_STOCK_PRICE_INITIAL = 240.0  # 米国株価格（USD）（初期）

# 株価モックデータ（更新後価格）
MOCK_JAPAN_STOCK_PRICE_UPDATED = 3100.0  # 日本株価格（更新後）
MOCK_US_STOCK_PRICE_UPDATED = 250.0  # 米国株価格（USD）（更新後）

MOCK_USD_JPY_RATE_RESPONSE = 150.0  # 1 USD = 150.0 JPY

MOCK_ETF_SEARCH_RESPONSE = {
    "bestMatches": [
        {
            "1. symbol": "SPYD",
            "2. name": "SPDR(R) PORTFOLIO S&P 500 HIGH DIVIDEND ETF",
            "3. type": "ETF",
            "4. region": "United States",
            "5. marketOpen": "09:30",
            "6. marketClose": "16:00",
            "7. timezone": "UTC-04",
            "8. currency": "USD",
            "9. matchScore": "1.0000",
        }
    ]
}

# JQuantsのレスポンスをモック化（V2形式）
MOCK_JQUANTS_COMPANY_INFO = {
    "CoName": "三菱商事",
    "CoNameEn": "Mitsubishi Corporation",
    "S17": "60",  # 17業種コード（2桁）
    "S17Nm": "商社・卸売",
    "S33": "6050",  # 33業種コード（4桁）
    "S33Nm": "商社・卸売業",
    "MktNm": "プライム",
    "ScaleCat": "PRIME",
    "MarginCode": "1",
}

# モック株価データの日付は現在日から遡って生成する。
# recalc_holdings の prune_old_prices (keep_days=21) で削除されないよう近日扱いにする。
_TODAY = date.today()
_MOCK_PRICE_DATES = [_TODAY - timedelta(days=i) for i in range(6, -1, -1)]

# JQuantsの株価データモック（V2形式・7日分・調整済値含む）
# 週次騰落率計算は6営業日以上を要求するため余裕を持って7日分用意する
MOCK_JQUANTS_PRICE_DATA = [
    {
        "Date": d.isoformat(),
        "Code": "8058",
        "Open": 3000.0,
        "High": 3100.0,
        "Low": 2900.0,
        "Close": 3000.0,
        "Volume": 1000000,
        "AdjO": 3000.0,
        "AdjH": 3100.0,
        "AdjL": 2900.0,
        "AdjC": 3000.0,
        "AdjVo": 1000000,
    }
    for d in _MOCK_PRICE_DATES
]

# Tiingoの株価データモック（7日分・調整済値）
MOCK_TIINGO_PRICE_DATA = [
    {
        "date": d.isoformat(),
        "open": 240.0,
        "high": 245.0,
        "low": 238.0,
        "close": 240.0,
        "volume": 50000000,
    }
    for d in _MOCK_PRICE_DATES
]


@pytest_asyncio.fixture(autouse=True)
async def mock_external_apis(mocker):
    """外部APIの応答をモック化するフィクスチャー

    以下の外部APIをモック化します:
    - AlphaVantage API（為替レート取得）
    - holdings_service（日本株・米国株の株価取得関数）
    - JQuants API（銘柄情報、株価取得）

    Note:
        株価取得関数は呼び出し順序によって異なる値を返します:
        - get_japan_stock_price:
            1回目: MOCK_JAPAN_STOCK_PRICE_INITIAL (3000.0)
            2回目以降: MOCK_JAPAN_STOCK_PRICE_UPDATED (3100.0)
        - get_us_stock_price:
            1回目: (MOCK_US_STOCK_PRICE_INITIAL * MOCK_USD_JPY_RATE_RESPONSE, MOCK_US_STOCK_PRICE_INITIAL)
            2回目以降: (MOCK_US_STOCK_PRICE_UPDATED * MOCK_USD_JPY_RATE_RESPONSE, MOCK_US_STOCK_PRICE_UPDATED)

    Args:
        mocker: モッカーフィクスチャー

    Returns:
        dict: モックオブジェクトを含む辞書
    """
    # AlphaVantage APIのモック（stock_service内で使用）
    mock_overview = mocker.patch("stock.services.stock_service.fetch_us_stock_overview", autospec=True)
    mock_overview.return_value = MOCK_STOCK_OVERVIEW_RESPONSE

    mock_search = mocker.patch("stock.services.stock_service.fetch_us_stock_search", autospec=True)
    mock_search.return_value = MOCK_ETF_SEARCH_RESPONSE

    # holdings_serviceの株価取得関数をモック化（初回と2回目以降で異なる値を返す）
    mock_japan_price = mocker.patch("stock.services.holding_service.get_japan_stock_price", autospec=True)
    mock_japan_price.side_effect = [MOCK_JAPAN_STOCK_PRICE_INITIAL] + [MOCK_JAPAN_STOCK_PRICE_UPDATED] * 10

    mock_us_price = mocker.patch("stock.services.holding_service.get_us_stock_price", autospec=True)
    mock_us_price.side_effect = [
        (MOCK_US_STOCK_PRICE_INITIAL * MOCK_USD_JPY_RATE_RESPONSE, MOCK_US_STOCK_PRICE_INITIAL)
    ] + [(MOCK_US_STOCK_PRICE_UPDATED * MOCK_USD_JPY_RATE_RESPONSE, MOCK_US_STOCK_PRICE_UPDATED)] * 10

    mock_usdjpy = mocker.patch("stock.services.alphavantage_service.fetch_usdjpy_rate", autospec=True)
    mock_usdjpy.return_value = MOCK_USD_JPY_RATE_RESPONSE

    # JQuantsクライアントのモック化
    mock_jquants_client = mocker.Mock()
    mock_jquants_client.get_company_info.return_value = MOCK_JQUANTS_COMPANY_INFO
    # get_pricesは非同期メソッドなので、AsyncMockを使用
    mock_jquants_client.get_prices = mocker.AsyncMock(return_value=MOCK_JQUANTS_PRICE_DATA)

    # 各サービスファイルでインポートされたget_jquants_clientをモック化
    mocker.patch("stock.services.stock_service.get_jquants_client", return_value=mock_jquants_client)
    mocker.patch("stock.services.stock_price_fetcher.get_jquants_client", return_value=mock_jquants_client)
    mocker.patch("stock.services.price_history_service.get_jquants_client", return_value=mock_jquants_client)

    # 投資信託情報取得のモック化
    mock_investment_trust = mocker.patch(
        "stock.services.stock_service.fetch_investment_trust_details",
        autospec=True,
    )
    mock_investment_trust.return_value = {
        "name": "テスト投資信託",
        "market": None,
        "industry": None,
    }

    # Tiingo APIのモック化（recalc_holdings ジョブや新規銘柄フォールバック経路で利用）
    mock_tiingo = mocker.patch(
        "stock.services.stock_price_fetcher.fetch_us_daily_prices_from_tiingo",
        return_value=MOCK_TIINGO_PRICE_DATA,
    )

    # OpenAI分類サービスのモック化
    mock_classify = mocker.patch(
        "stock.services.stock_service.classify_fund_currency",
        autospec=True,
    )
    mock_classify.return_value = "USD"

    return {
        "overview": mock_overview,
        "search": mock_search,
        "japan_price": mock_japan_price,
        "us_price": mock_us_price,
        "usdjpy": mock_usdjpy,
        "jquants_client": mock_jquants_client,
        "investment_trust": mock_investment_trust,
        "tiingo": mock_tiingo,
        "classify_currency": mock_classify,
    }


@pytest_asyncio.fixture
async def mocker(request):
    """非同期テスト用のmockerフィクスチャー

    Args:
        request: リクエストコンテキスト

    Returns:
        pytest_mock.MockFixture: モッキングユーティリティ
    """
    return request.getfixturevalue("mocker")


@pytest_asyncio.fixture
async def default_account_id(client, auth_user) -> int:
    """認証済みユーザーのデフォルト口座IDを返すフィクスチャー"""
    response = await client.get("/api/v1/accounts/")
    assert response.status_code == 200
    accounts = response.json()
    assert len(accounts) >= 1
    return accounts[0]["account_id"]


@pytest_asyncio.fixture
async def create_transaction(client, auth_user, default_account_id):
    """取引データを登録するためのユーティリティフィクスチャー"""

    async def _create_transaction(transaction_data):
        payload = dict(transaction_data)
        payload.setdefault("account_id", default_account_id)
        response = await client.post("/api/v1/transactions/", json=payload)
        assert response.status_code == 200
        return response.json()

    return _create_transaction


@pytest_asyncio.fixture
async def create_dividend(client, auth_user, default_account_id):
    """配当データを登録するためのユーティリティフィクスチャー"""

    async def _create_dividend(dividend_data):
        payload = dict(dividend_data)
        payload.setdefault("account_id", default_account_id)
        response = await client.post("/api/v1/dividends/", json=payload)
        assert response.status_code == 200
        return response.json()

    return _create_dividend


@pytest_asyncio.fixture
async def setup_dividend_data(create_dividend):
    """配当データをセットアップするフィクスチャー

    Args:
        create_dividend: 配当登録フィクスチャー

    Returns:
        dict: 配当情報
    """
    # 日本株の配当データ
    dividend_data_jp = {
        "symbol": "8058",
        "payment_date": "2024-01-01T00:00:00",
        "shares_owned": "100.0",
        "total_amount": "2000.0",
        "tax": "400.0",
        "fee": "0.0",
    }
    jp_dividend = await create_dividend(dividend_data_jp)

    # 米国株の配当データ
    dividend_data_us = {
        "symbol": "AAPL",
        "payment_date": "2024-01-01T00:00:00",
        "shares_owned": "10.0",
        "total_amount": "3000.0",
        "tax": "600.0",
        "fee": "0.0",
    }
    us_dividend = await create_dividend(dividend_data_us)

    return {"jp_dividend": jp_dividend, "us_dividend": us_dividend}


@pytest_asyncio.fixture
async def setup_japanese_stock_data(client, auth_user, create_transaction):
    """日本株のテストデータをセットアップするフィクスチャー

    Args:
        client: 非同期HTTPクライアント
        create_transaction: 取引登録フィクスチャー
        auth_user: 認証済み一般ユーザーのフィクスチャ

    Returns:
        dict: 取引情報
    """
    # 取引データ登録
    transaction_data = {
        "symbol": "8058",
        "transaction_type": "buy",
        "quantity": "100.0",
        "price": "3000.0",
        "account_type": "NISA(成長投資枠)",
        "fee": "0.0",
        "tax": "0.0",
        "transaction_date": "2024-01-01T00:00:00",
    }
    return await create_transaction(transaction_data)


@pytest_asyncio.fixture
async def setup_us_stock_data(client, auth_user, create_transaction):
    """米国株のテストデータをセットアップするフィクスチャー

    Args:
        client: 非同期HTTPクライアント
        create_transaction: 取引登録フィクスチャー
        auth_user: 認証済み一般ユーザーのフィクスチャ

    Returns:
        dict: 取引情報
    """
    # 取引データ登録
    transaction_data = {
        "symbol": "AAPL",
        "transaction_type": "buy",
        "quantity": "10.0",
        "price": "36054",
        "usd_price": "240.36",
        "account_type": "NISA(成長投資枠)",
        "fee": "0.0",
        "tax": "0.0",
        "transaction_date": "2024-01-01T00:00:00",
    }
    return await create_transaction(transaction_data)


@pytest_asyncio.fixture
async def setup_portfolio_test_data(setup_japanese_stock_data, setup_us_stock_data, create_dividend):
    """ポートフォリオのテスト用データを作成するフィクスチャー

    基本データセットアップ後に配当データを登録します。

    Args:
        setup_japanese_stock_data: 日本株のテストデータ
        setup_us_stock_data: 米国株のテストデータ
        create_dividend: 配当登録用フィクスチャー
    """
    # 日本株の配当データ
    japan_dividend = {
        "symbol": "8058",
        "payment_date": "2024-01-01T00:00:00Z",
        "shares_owned": "100.0",
        "total_amount": "1000.0",
        "tax": "200.0",
        "fee": "0.0",
    }
    jp_dividend = await create_dividend(japan_dividend)

    # 米国株の配当データ
    us_dividend = {
        "symbol": "AAPL",
        "payment_date": "2024-01-01T00:00:00Z",
        "shares_owned": "10.0",
        "total_amount": "1500.0",
        "tax": "300.0",
        "fee": "0.0",
    }
    apple_dividend = await create_dividend(us_dividend)

    return {
        "japanese_stock": setup_japanese_stock_data,
        "us_stock": setup_us_stock_data,
        "dividends": {"jp": jp_dividend, "us": apple_dividend},
    }
