from typing import NamedTuple

from loguru import logger
from sqlalchemy import case, func, select, text
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from .. import models, schemas
from ..models import Holding, Stock
from ..schemas import AccountType, SecurityType
from ..services import alphavantage_service, investment_trust_service
from .account_service import ensure_account_exists
from .errors import InsufficientHoldingQuantityError
from .position_calculator import QUANTITY_EPSILON, PositionReplayResult, replay_symbol_transactions
from .stock_price_fetcher import (
    fetch_japan_stock_prices,
    fetch_us_stock_prices,
    get_latest_japan_price,
    get_latest_us_price,
)


class HoldingUpdateResult(NamedTuple):
    updated: bool
    price_fetch_failed: bool


class PlMetrics(NamedTuple):
    """評価額・損益・損益率の算出結果。"""

    market_value: float
    market_value_usd: float | None
    unrealized_pl: float
    unrealized_pl_percentage: float
    total_pl: float
    total_pl_percentage: float


def _compute_pl_metrics(
    *,
    current_price: float,
    current_price_usd: float | None,
    quantity: float,
    total_cost: float,
    realized_pl: float,
    total_dividend: float,
) -> PlMetrics:
    """現在値とポジションから評価額・評価損益・全体損益を一元計算する純関数。"""
    market_value = current_price * quantity
    market_value_usd = current_price_usd * quantity if current_price_usd is not None else None
    unrealized_pl = market_value - total_cost
    unrealized_pl_percentage = (unrealized_pl / total_cost * 100) if total_cost > 0 else 0.0
    total_pl = unrealized_pl + realized_pl + total_dividend
    total_pl_percentage = (total_pl / total_cost * 100) if total_cost > 0 else 0.0
    return PlMetrics(
        market_value=market_value,
        market_value_usd=market_value_usd,
        unrealized_pl=unrealized_pl,
        unrealized_pl_percentage=unrealized_pl_percentage,
        total_pl=total_pl,
        total_pl_percentage=total_pl_percentage,
    )


async def get_japan_stock_price(
    symbol: str, db: AsyncSession, *, fallback_to_external: bool = False
) -> float:
    """日本株の最新株価を取得します（price_history からの DB 引き）。"""
    prices = await fetch_japan_stock_prices(
        symbol, days_back=7, db=db, fallback_to_external=fallback_to_external
    )
    price = get_latest_japan_price(prices)
    if price is not None:
        logger.info("日本株株価を取得しました symbol={} price={}", symbol, price)
        return price
    logger.info("日本株株価を取得できませんでした symbol={}", symbol)
    return 0.0


async def get_us_stock_price(
    symbol: str, db: AsyncSession, *, fallback_to_external: bool = False
) -> tuple[float, float | None]:
    """米国株・ETFの最新株価をドル建てと円建てで取得します（price_history からの DB 引き）。"""
    try:
        usdjpy_rate = await alphavantage_service.fetch_usdjpy_rate()
    except Exception as e:
        logger.warning("為替レート取得でエラーが発生しました symbol={} error={}", symbol, str(e))
        return 0.0, None

    if not usdjpy_rate:
        logger.info("為替レートが取得できませんでした symbol={}", symbol)
        return 0.0, None

    prices = await fetch_us_stock_prices(
        symbol, days_back=7, db=db, fallback_to_external=fallback_to_external
    )
    price_usd = get_latest_us_price(prices)
    if price_usd is not None:
        price_jpy = price_usd * float(usdjpy_rate)
        logger.info(
            "米国株株価を取得しました symbol={} price_jpy={} price_usd={}", symbol, price_jpy, price_usd
        )
        return price_jpy, price_usd

    logger.info("米国株株価を取得できませんでした symbol={}", symbol)
    return 0.0, None


async def get_current_price(
    stock: Stock, db: AsyncSession, *, fallback_to_external: bool = False
) -> tuple[float, float | None]:
    """証券種別と通貨に基づいて最新株価を取得します。"""
    if stock.security_type == SecurityType.STOCK:
        if stock.currency == "JPY":
            return await get_japan_stock_price(
                stock.symbol, db, fallback_to_external=fallback_to_external
            ), None
        elif stock.currency == "USD":
            return await get_us_stock_price(stock.symbol, db, fallback_to_external=fallback_to_external)
    elif stock.security_type == SecurityType.ETF and stock.currency == "USD":
        return await get_us_stock_price(stock.symbol, db, fallback_to_external=fallback_to_external)
    elif stock.security_type == SecurityType.FUND:
        return await investment_trust_service.get_fund_price(stock.symbol), None
    return 0.0, None


async def _fetch_symbol_transactions(db: AsyncSession, user_id: int, symbol: str) -> list[models.Transaction]:
    query = (
        select(models.Transaction)
        .where(models.Transaction.user_id == user_id, models.Transaction.symbol == symbol)
        .order_by(models.Transaction.transaction_date.asc(), models.Transaction.transaction_id.asc())
    )
    result = await db.execute(query)
    return list(result.scalars().all())


async def calculate_total_dividend_after_tax(
    db: AsyncSession,
    user_id: int,
    symbol: str,
    account_id: int | None = None,
) -> float:
    """指定銘柄の配当総額（税・手数料控除後）を取得する。"""
    dividend_query = select(
        func.sum(
            models.Dividend.total_amount
            - func.coalesce(models.Dividend.tax, 0)
            - func.coalesce(models.Dividend.fee, 0)
        )
    ).where(models.Dividend.user_id == user_id, models.Dividend.symbol == symbol)
    if account_id is not None:
        dividend_query = dividend_query.where(models.Dividend.account_id == account_id)

    result = await db.execute(dividend_query)
    total_dividend = float(result.scalar() or 0)
    logger.info(
        "Dividendを取得しました action=aggregate user_id={} symbol={} account_id={} total_dividend={}",
        user_id,
        symbol,
        account_id,
        total_dividend,
    )
    return total_dividend


async def acquire_symbol_lock(db: AsyncSession, user_id: int, symbol: str) -> None:
    """同一 (user_id, symbol) に対する同時更新をトランザクション単位で直列化する。"""
    await db.execute(
        text("SELECT pg_advisory_xact_lock(hashtextextended(:lock_key, 0))"),
        {"lock_key": f"holding:{user_id}:{symbol}"},
    )


async def calculate_holding_pl(
    db: AsyncSession,
    holding: models.Holding,
    *,
    fallback_to_external: bool = False,
    transactions: list[models.Transaction] | None = None,
    replay: PositionReplayResult | None = None,
) -> HoldingUpdateResult:
    """保有銘柄の損益情報を時系列リプレイで計算して更新する。

    Args:
        db: データベースセッション
        holding: 更新対象の Holding（Holding.stock が eager load 済みであること）
        fallback_to_external: price_history に該当が無いとき外部APIで補填するか
        transactions: 取得済みの取引一覧（省略時はDBから取得）
        replay: 計算済みのリプレイ結果（省略時は内部で計算）
    """
    stock = holding.stock
    if not stock:
        logger.info("Stockが見つかりませんでした action=select symbol={}", holding.symbol)
        return HoldingUpdateResult(updated=False, price_fetch_failed=True)

    if transactions is None:
        transactions = await _fetch_symbol_transactions(db, holding.user_id, holding.symbol)
    if replay is None:
        replay = replay_symbol_transactions(transactions, symbol=holding.symbol)

    for tx in transactions:
        tx.realized_pl = replay.realized_pl_by_tx_id.get(tx.transaction_id, 0.0)

    holding.quantity = replay.total.quantity
    holding.average_cost = replay.total.average_cost
    holding.total_cost = replay.total.total_cost
    holding.realized_pl = replay.total.realized_pl
    holding.total_dividend = await calculate_total_dividend_after_tax(db, holding.user_id, holding.symbol)

    price_fetch_failed = False
    if holding.quantity > 0:
        current_price, current_price_usd = await get_current_price(
            stock, db, fallback_to_external=fallback_to_external
        )
        if current_price > 0:
            holding.current_price = current_price
            holding.current_price_usd = current_price_usd
        else:
            price_fetch_failed = True
            if holding.current_price is None:
                holding.current_price = 0.0
    elif holding.current_price is None:
        holding.current_price = 0.0

    if price_fetch_failed:
        logger.warning(
            "価格取得に失敗しました action=price_fetch user_id={} symbol={}",
            holding.user_id,
            holding.symbol,
        )

    if holding.current_price is None:
        logger.info(
            "Holdingsの更新をスキップしました action=update symbol={} reason=no_current_price",
            holding.symbol,
        )
        return HoldingUpdateResult(updated=False, price_fetch_failed=True)

    metrics = _compute_pl_metrics(
        current_price=holding.current_price,
        current_price_usd=holding.current_price_usd,
        quantity=holding.quantity,
        total_cost=holding.total_cost,
        realized_pl=holding.realized_pl or 0.0,
        total_dividend=holding.total_dividend or 0.0,
    )
    holding.market_value = metrics.market_value
    holding.market_value_usd = metrics.market_value_usd
    holding.unrealized_pl = metrics.unrealized_pl
    holding.unrealized_pl_percentage = metrics.unrealized_pl_percentage
    holding.total_pl = metrics.total_pl
    holding.total_pl_percentage = metrics.total_pl_percentage

    return HoldingUpdateResult(updated=True, price_fetch_failed=price_fetch_failed)


async def _apply_stock_splits(
    db: AsyncSession,
    user_id: int,
    symbol: str,
    transactions: list[models.Transaction],
) -> None:
    """指定銘柄の株式分割履歴を取得し、取得済み取引リストの調整値を再計算する。"""
    splits_result = await db.execute(
        select(models.StockSplit)
        .where(
            models.StockSplit.symbol == symbol,
            models.StockSplit.user_id == user_id,
        )
        .order_by(models.StockSplit.split_date.asc())
    )
    splits = list(splits_result.scalars().all())

    for transaction in transactions:
        cumulative_ratio = 1.0
        for split in splits:
            if transaction.transaction_date < split.split_date:
                cumulative_ratio *= split.split_ratio

        if cumulative_ratio != 1.0:
            transaction.adjusted_quantity = transaction.quantity * cumulative_ratio
            transaction.adjusted_price = transaction.price / cumulative_ratio
        else:
            transaction.adjusted_quantity = None
            transaction.adjusted_price = None

    await db.flush()
    logger.info(
        "Transactionを更新しました action=bulk_update user_id={} symbol={} count={} split_count={}",
        user_id,
        symbol,
        len(transactions),
        len(splits),
    )


async def rebuild_position(
    db: AsyncSession,
    user_id: int,
    symbol: str,
    *,
    fallback_to_external: bool = False,
) -> Holding | None:
    """単一銘柄の分割調整・時系列リプレイ・実現損益・保有情報を一括再構築する。

    売却数量不足の場合は DB を書き換える前に InsufficientHoldingQuantityError を送出する。
    """
    await acquire_symbol_lock(db, user_id, symbol)

    transactions = await _fetch_symbol_transactions(db, user_id, symbol)
    await _apply_stock_splits(db, user_id, symbol, transactions)

    holding_query = (
        select(Holding)
        .options(
            selectinload(Holding.stock).selectinload(Stock.jpx_detail),
            selectinload(Holding.stock).selectinload(Stock.us_detail),
        )
        .where(Holding.user_id == user_id, Holding.symbol == symbol)
    )
    holding = (await db.execute(holding_query)).scalar_one_or_none()

    if not transactions and holding is None:
        return None

    # DB書き込み前にリプレイ検証を完了させる
    replay = replay_symbol_transactions(transactions, symbol=symbol)

    if holding is None:
        stock_result = await db.execute(
            select(Stock)
            .options(selectinload(Stock.jpx_detail), selectinload(Stock.us_detail))
            .where(Stock.symbol == symbol)
        )
        stock = stock_result.scalar_one_or_none()
        if stock is None:
            return None
        holding = Holding(
            user_id=user_id,
            symbol=symbol,
            quantity=replay.total.quantity,
            average_cost=replay.total.average_cost,
            total_cost=replay.total.total_cost,
            realized_pl=replay.total.realized_pl,
        )
        holding.stock = stock
        db.add(holding)
        await db.flush()

    await calculate_holding_pl(
        db,
        holding,
        fallback_to_external=fallback_to_external,
        transactions=transactions,
        replay=replay,
    )
    await db.flush()
    _attach_stock_metadata(holding)
    await enrich_holdings_with_account_holdings(db, user_id, [holding])
    return holding


async def update_holding_note(
    db: AsyncSession, user_id: int, symbol: str, note: str | None
) -> Holding | None:
    """指定された銘柄のメモ（投資意図）を更新します。"""
    holdings = await list_holdings(db, user_id, symbol)
    if not holdings:
        logger.info("Holdingsが見つかりませんでした action=select user_id={} symbol={}", user_id, symbol)
        return None

    holding = holdings[0]
    holding.note = note
    await db.flush()
    logger.info("Holdingsのメモを更新しました action=update_note user_id={} symbol={}", user_id, symbol)
    return holding


async def update_all_holdings_pl(
    db: AsyncSession,
    user_id: int,
    holdings: list[Holding] | None = None,
) -> tuple[list[Holding], list[str]]:
    """ユーザーの保有する全銘柄の損益を一括更新します。"""
    if holdings is None:
        holdings = await list_holdings(db, user_id)
    updated_holdings: list[Holding] = []
    failed_symbols: set[str] = set()

    for holding in holdings:
        try:
            result = await calculate_holding_pl(db, holding)
        except InsufficientHoldingQuantityError as e:
            logger.error(
                "保有数量不整合のため更新をスキップします action=bulk_update user_id={} symbol={} error={}",
                user_id,
                holding.symbol,
                str(e),
            )
            failed_symbols.add(holding.symbol)
            continue

        if result.updated:
            updated_holdings.append(holding)
        if result.price_fetch_failed:
            failed_symbols.add(holding.symbol)

    await db.flush()

    logger.info(
        "Holdingsを更新しました action=bulk_update user_id={} holdings={} updated={} failed_symbol_count={}",
        user_id,
        len(holdings),
        len(updated_holdings),
        len(failed_symbols),
    )

    return updated_holdings, sorted(failed_symbols)


def _derive_country_and_sector(stock: Stock) -> tuple[str | None, str | None]:
    """Stock から国 (JP/US/OTHER) とセクター名を導出する。"""
    if stock.security_type == "FUND":
        country: str | None = "OTHER"
    elif stock.currency == "JPY":
        country = "JP"
    elif stock.currency == "USD":
        country = "US"
    else:
        country = "OTHER"

    sector_name: str | None = None
    if stock.jpx_detail is not None:
        sector_name = stock.jpx_detail.sector_17_name
    elif stock.us_detail is not None:
        sector_name = stock.us_detail.gics_sector
    return country, sector_name


def _attach_stock_metadata(holding: Holding) -> None:
    """Holding ORM にレスポンス・サマリー集計用の Stock メタデータを付与する。"""
    holding.stock_name = holding.stock.name
    holding.market = holding.stock.market
    holding.security_type = holding.stock.security_type
    holding.currency = holding.stock.currency
    holding.country, holding.sector_name = _derive_country_and_sector(holding.stock)


async def _get_account_holdings_by_symbol(
    db: AsyncSession,
    user_id: int,
    symbols: list[str],
    *,
    account_id: int | None = None,
) -> dict[str, list[dict[str, float | int | str]]]:
    if not symbols:
        return {}

    quantity = func.coalesce(models.Transaction.adjusted_quantity, models.Transaction.quantity)
    signed_quantity = case(
        (models.Transaction.transaction_type == "buy", quantity),
        else_=-quantity,
    )
    query = (
        select(
            models.Transaction.symbol,
            models.Transaction.account_id,
            models.Account.name.label("account_name"),
            models.Transaction.account_type,
            func.sum(signed_quantity).label("quantity"),
        )
        .join(models.Account, models.Transaction.account_id == models.Account.account_id)
        .where(
            models.Transaction.user_id == user_id,
            models.Transaction.symbol.in_(symbols),
        )
    )
    if account_id is not None:
        query = query.where(models.Transaction.account_id == account_id)
    query = query.group_by(
        models.Transaction.symbol,
        models.Transaction.account_id,
        models.Account.name,
        models.Transaction.account_type,
    )
    result = await db.execute(query)

    # (symbol, account_id) ごとに全区分の純残高をまとめ、口座実残高と整合させる
    # 旧NISA・ジュニアNISA→特定口座への自動払出による区分跨ぎ売却で生じた負数分は、
    # 払出元になりやすい旧NISA・ジュニアNISA優先で差し引き、内訳合計 == 口座純保有数を保証する。
    rollover_priority = [
        AccountType.OLD_NISA.value,
        AccountType.JUNIOR_NISA.value,
        AccountType.SPECIFIC.value,
        AccountType.NISA_GROWTH.value,
        AccountType.NISA_TSUMITATE.value,
    ]
    rollover_rank = {acc_type: idx for idx, acc_type in enumerate(rollover_priority)}

    grouped: dict[tuple[str, int, str], list[tuple[str, float]]] = {}
    for row in result:
        grouped.setdefault((row.symbol, int(row.account_id), str(row.account_name)), []).append(
            (str(row.account_type), float(row.quantity or 0.0))
        )

    account_holdings_by_symbol: dict[str, list[dict[str, float | int | str]]] = {}
    for (sym, acc_id, acc_name), type_rows in grouped.items():
        net_qty = sum(qty for _, qty in type_rows)
        if net_qty <= QUANTITY_EPSILON:
            continue

        deficit = sum(-qty for _, qty in type_rows if qty < 0)
        positives = [
            [acc_type, qty]
            for acc_type, qty in sorted(type_rows, key=lambda pair: rollover_rank.get(pair[0], 999))
            if qty > QUANTITY_EPSILON
        ]
        if deficit > QUANTITY_EPSILON:
            remaining_deficit = deficit
            for entry in positives:
                if remaining_deficit <= QUANTITY_EPSILON:
                    break
                deduct = min(entry[1], remaining_deficit)
                entry[1] -= deduct
                remaining_deficit -= deduct

        for acc_type, qty in positives:
            if qty <= QUANTITY_EPSILON:
                continue
            account_holdings_by_symbol.setdefault(sym, []).append(
                {
                    "account_id": acc_id,
                    "account_name": acc_name,
                    "account_type": acc_type,
                    "quantity": qty,
                }
            )

    account_type_order = [account_type.value for account_type in AccountType]
    order_by_account_type = {account_type: index for index, account_type in enumerate(account_type_order)}
    for account_holdings in account_holdings_by_symbol.values():
        account_holdings.sort(
            key=lambda item: (
                int(item["account_id"]),
                order_by_account_type.get(str(item["account_type"]), 999),
            )
        )
    return account_holdings_by_symbol


async def enrich_holdings_with_account_holdings(
    db: AsyncSession, user_id: int, holdings: list[Holding]
) -> list[Holding]:
    account_holdings_by_symbol = await _get_account_holdings_by_symbol(
        db, user_id, [holding.symbol for holding in holdings]
    )
    for holding in holdings:
        holding.account_holdings = account_holdings_by_symbol.get(holding.symbol, [])
    return holdings


async def _build_account_holdings_view(
    db: AsyncSession,
    user_id: int,
    account: models.Account,
    symbol: str | None = None,
    *,
    active_only: bool = False,
) -> list[schemas.Holding]:
    """指定口座の保有銘柄一覧を取引リプレイ × 現在値キャッシュ + 口座別配当から組み立てる。"""
    tx_query = (
        select(models.Transaction)
        .where(
            models.Transaction.user_id == user_id,
            models.Transaction.account_id == account.account_id,
        )
        .order_by(models.Transaction.transaction_date.asc(), models.Transaction.transaction_id.asc())
    )
    if symbol:
        tx_query = tx_query.where(models.Transaction.symbol == symbol)
    txs = list((await db.execute(tx_query)).scalars().all())

    div_query = (
        select(
            models.Dividend.symbol,
            func.sum(
                models.Dividend.total_amount
                - func.coalesce(models.Dividend.tax, 0)
                - func.coalesce(models.Dividend.fee, 0)
            ).label("total_dividend"),
        )
        .where(
            models.Dividend.user_id == user_id,
            models.Dividend.account_id == account.account_id,
        )
        .group_by(models.Dividend.symbol)
    )
    if symbol:
        div_query = div_query.where(models.Dividend.symbol == symbol)
    div_by_symbol = {row.symbol: float(row.total_dividend or 0.0) for row in await db.execute(div_query)}

    txs_by_symbol: dict[str, list[models.Transaction]] = {}
    for tx in txs:
        txs_by_symbol.setdefault(tx.symbol, []).append(tx)

    symbols = sorted(set(txs_by_symbol.keys()) | set(div_by_symbol.keys()))
    if not symbols:
        return []

    holdings_query = (
        select(Holding)
        .options(
            selectinload(Holding.stock).selectinload(Stock.jpx_detail),
            selectinload(Holding.stock).selectinload(Stock.us_detail),
        )
        .where(Holding.user_id == user_id, Holding.symbol.in_(symbols))
    )
    base_holdings = {h.symbol: h for h in (await db.execute(holdings_query)).scalars().all()}
    account_holdings_by_symbol = await _get_account_holdings_by_symbol(
        db, user_id, symbols, account_id=account.account_id
    )
    views: list[schemas.Holding] = []

    for sym in symbols:
        base = base_holdings.get(sym)
        if base is None or base.stock is None:
            continue

        sym_txs = txs_by_symbol.get(sym, [])
        replay = replay_symbol_transactions(sym_txs, symbol=sym)
        pos = replay.total
        if active_only and pos.quantity <= QUANTITY_EPSILON:
            continue

        total_dividend = div_by_symbol.get(sym, 0.0)
        current_price = base.current_price
        current_price_usd = base.current_price_usd

        if current_price is not None:
            metrics = _compute_pl_metrics(
                current_price=current_price,
                current_price_usd=current_price_usd,
                quantity=pos.quantity,
                total_cost=pos.total_cost,
                realized_pl=pos.realized_pl,
                total_dividend=total_dividend,
            )
            market_value: float | None = metrics.market_value
            market_value_usd: float | None = metrics.market_value_usd
            unrealized_pl: float | None = metrics.unrealized_pl
            unrealized_pl_percentage: float | None = metrics.unrealized_pl_percentage
            total_pl: float | None = metrics.total_pl
            total_pl_percentage: float | None = metrics.total_pl_percentage
        else:
            market_value = None
            market_value_usd = None
            unrealized_pl = None
            unrealized_pl_percentage = None
            total_pl = None
            total_pl_percentage = None

        country, sector_name = _derive_country_and_sector(base.stock)
        account_breakdown = [
            schemas.AccountHolding(
                account_id=int(item["account_id"]),
                account_name=str(item["account_name"]),
                account_type=AccountType(str(item["account_type"])),
                quantity=float(item["quantity"]),
            )
            for item in account_holdings_by_symbol.get(sym, [])
        ]

        views.append(
            schemas.Holding(
                user_id=user_id,
                symbol=sym,
                quantity=pos.quantity,
                average_cost=pos.average_cost,
                total_cost=pos.total_cost,
                current_price=current_price,
                current_price_usd=current_price_usd,
                market_value=market_value,
                market_value_usd=market_value_usd,
                realized_pl=pos.realized_pl,
                total_dividend=total_dividend,
                unrealized_pl=unrealized_pl,
                unrealized_pl_percentage=unrealized_pl_percentage,
                total_pl=total_pl,
                total_pl_percentage=total_pl_percentage,
                note=base.note,
                last_updated=base.last_updated,
                stock_name=base.stock.name,
                market=base.stock.market,
                security_type=base.stock.security_type,
                currency=base.stock.currency,
                country=country,
                sector_name=sector_name,
                account_holdings=account_breakdown,
            )
        )

    return views


async def list_holdings(
    db: AsyncSession,
    user_id: int,
    symbol: str | None = None,
    account_id: int | None = None,
    *,
    active_only: bool = False,
) -> list[Holding] | list[schemas.Holding]:
    """ユーザーの保有銘柄一覧を取得します。

    account_id が未指定の場合は holdings テーブルの全口座合算を返し、
    account_id が指定された場合は該当口座の取引リプレイ × 現在値から組み立てたビューを返します。
    """
    if account_id is not None:
        account = await ensure_account_exists(db, user_id, account_id)
        views = await _build_account_holdings_view(
            db, user_id, account, symbol=symbol, active_only=active_only
        )
        logger.info(
            "口座別Holdingsを取得しました action=select user_id={} account_id={} symbol={} count={}",
            user_id,
            account_id,
            symbol,
            len(views),
        )
        return views

    query = (
        select(Holding)
        .options(
            selectinload(Holding.stock).selectinload(Stock.jpx_detail),
            selectinload(Holding.stock).selectinload(Stock.us_detail),
        )
        .where(Holding.user_id == user_id)
    )

    if symbol:
        query = query.where(Holding.symbol == symbol)
    if active_only:
        query = query.where(Holding.quantity > 0)

    result = await db.execute(query)
    holdings = list(result.scalars().all())
    for holding in holdings:
        _attach_stock_metadata(holding)
    await enrich_holdings_with_account_holdings(db, user_id, holdings)
    logger.info(
        "Holdingsを取得しました action=select user_id={} symbol={} count={}",
        user_id,
        symbol,
        len(holdings),
    )
    return holdings
