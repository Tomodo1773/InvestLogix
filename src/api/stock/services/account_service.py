"""証券口座（Account）の取得とNISA年間投資枠集計を提供するサービス。"""

from loguru import logger
from sqlalchemy import Date, cast, extract, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from .. import models, schemas
from ..utils.datetime import now_jst
from .errors import AccountNotFoundError

DEFAULT_ACCOUNT_NAME = "自分"

# (成長投資枠上限, つみたて投資枠上限)
NISA_ANNUAL_LIMITS: dict[schemas.NisaType, tuple[float, float]] = {
    schemas.NisaType.ADULT: (2_400_000.0, 1_200_000.0),
    schemas.NisaType.MINOR: (0.0, 600_000.0),
}


async def list_accounts(db: AsyncSession, user_id: int) -> list[models.Account]:
    """ユーザーの口座一覧を作成順（account_id昇順）で返す。"""
    query = (
        select(models.Account)
        .where(models.Account.user_id == user_id)
        .order_by(models.Account.account_id.asc())
    )
    result = await db.execute(query)
    accounts = list(result.scalars().all())
    logger.info("Accountを取得しました action=select user_id={} count={}", user_id, len(accounts))
    return accounts


async def ensure_account_exists(db: AsyncSession, user_id: int, account_id: int) -> models.Account:
    """指定された口座がユーザーの所有下にあることを検証して返す。"""
    query = select(models.Account).where(
        models.Account.user_id == user_id,
        models.Account.account_id == account_id,
    )
    result = await db.execute(query)
    account = result.scalar_one_or_none()
    if account is None:
        logger.info(
            "Accountが見つかりませんでした action=select user_id={} account_id={}",
            user_id,
            account_id,
        )
        raise AccountNotFoundError(f"Account not found: account_id={account_id}")
    return account


async def get_nisa_summary(
    db: AsyncSession,
    user_id: int,
    year: int | None = None,
) -> list[schemas.AccountNisaSummary]:
    """口座ごとの年間NISA投資枠利用状況を受渡年基準で集計する。

    受渡日（settlement_date）が未設定の過去取引は、JST約定日の日付へフォールバックする。
    """
    target_year = year if year is not None else now_jst().year
    accounts = await list_accounts(db, user_id)
    if not accounts:
        return []

    effective_date = func.coalesce(
        models.Transaction.settlement_date,
        cast(func.timezone("Asia/Tokyo", models.Transaction.transaction_date), Date),
    )
    effective_year = extract("year", effective_date)

    query = (
        select(
            models.Transaction.account_id,
            models.Transaction.account_type,
            func.sum(models.Transaction.price * models.Transaction.quantity).label("total_amount"),
        )
        .where(
            models.Transaction.user_id == user_id,
            models.Transaction.transaction_type == "buy",
            models.Transaction.account_type.in_(
                [
                    schemas.AccountType.NISA_GROWTH.value,
                    schemas.AccountType.NISA_TSUMITATE.value,
                ]
            ),
            effective_year == target_year,
        )
        .group_by(models.Transaction.account_id, models.Transaction.account_type)
    )
    result = await db.execute(query)

    used_by_account: dict[int, dict[str, float]] = {}
    for row in result:
        used_by_account.setdefault(int(row.account_id), {})[str(row.account_type)] = float(
            row.total_amount or 0.0
        )

    summaries: list[schemas.AccountNisaSummary] = []
    for account in accounts:
        nisa_type = schemas.NisaType(account.nisa_type)
        growth_limit, accumulation_limit = NISA_ANNUAL_LIMITS[nisa_type]
        used = used_by_account.get(account.account_id, {})
        summaries.append(
            schemas.AccountNisaSummary(
                account_id=account.account_id,
                account_name=account.name,
                nisa_type=nisa_type,
                year=target_year,
                growth_used=used.get(schemas.AccountType.NISA_GROWTH.value, 0.0),
                accumulation_used=used.get(schemas.AccountType.NISA_TSUMITATE.value, 0.0),
                growth_limit=growth_limit,
                accumulation_limit=accumulation_limit,
            )
        )

    logger.info(
        "口座別NISA枠を集計しました action=aggregate user_id={} year={} accounts={}",
        user_id,
        target_year,
        len(summaries),
    )
    return summaries
