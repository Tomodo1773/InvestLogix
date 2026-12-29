from loguru import logger
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from .. import models, schemas
from ..utils import get_jst_extract_columns
from .account_service import ensure_account_exists
from .holding_service import rebuild_position
from .stock_service import StockService


class DividendService:
    def __init__(self, db: AsyncSession):
        self.db = db
        self.stock_service = StockService(db)

    async def create_dividend(self, dividend: schemas.DividendCreate, user_id: int) -> models.Dividend | None:
        # 口座の存在確認
        account = await ensure_account_exists(self.db, user_id, dividend.account_id)

        # 株式の存在確認または登録
        await self.stock_service.get_or_create_stock(dividend.symbol, user_id)

        # 配当情報の登録
        db_dividend = models.Dividend(**dividend.model_dump(), user_id=user_id)
        self.db.add(db_dividend)
        await self.db.flush()

        # 保有中の銘柄であれば配当総額・損益を再構築（取引未登録銘柄にはHoldingを作らない）
        holding_exists = (
            await self.db.execute(
                select(models.Holding.symbol).where(
                    models.Holding.user_id == user_id, models.Holding.symbol == dividend.symbol
                )
            )
        ).scalar_one_or_none()
        if holding_exists is not None:
            await rebuild_position(self.db, user_id, dividend.symbol, fallback_to_external=True)

        await self.db.flush()
        await self.db.refresh(db_dividend)
        db_dividend.account_name = account.name

        logger.info(
            "Dividendに登録しました action=commit user_id={} account_id={} symbol={} dividend_id={} total_amount={} payment_date={}",
            user_id,
            dividend.account_id,
            dividend.symbol,
            db_dividend.dividend_id,
            dividend.total_amount,
            dividend.payment_date,
        )

        return db_dividend

    async def list_dividends(
        self,
        user_id: int,
        symbol: str | None = None,
        *,
        account_id: int | None = None,
        limit: int | None = None,
    ) -> list[models.Dividend]:
        if account_id is not None:
            await ensure_account_exists(self.db, user_id, account_id)

        query = (
            select(models.Dividend, models.Stock.name, models.Account.name)
            .join(models.Stock, models.Dividend.symbol == models.Stock.symbol)
            .join(models.Account, models.Dividend.account_id == models.Account.account_id)
            .where(models.Dividend.user_id == user_id)
        )

        if symbol:
            query = query.where(models.Dividend.symbol == symbol)
        if account_id is not None:
            query = query.where(models.Dividend.account_id == account_id)

        query = query.order_by(models.Dividend.payment_date.desc(), models.Dividend.dividend_id.desc())
        if limit is not None:
            query = query.limit(limit)

        result = await self.db.execute(query)
        dividends = []
        for row in result:
            dividend = row[0]
            dividend.stock_name = row[1]
            dividend.account_name = row[2]
            dividends.append(dividend)
        logger.info(
            "Dividendを取得しました action=select user_id={} account_id={} symbol={} count={}",
            user_id,
            account_id,
            symbol,
            len(dividends),
        )
        return dividends

    async def get_monthly_dividends(self, user_id: int, account_id: int | None = None) -> list[dict]:
        """月次の配当金集計を取得する。"""
        if account_id is not None:
            await ensure_account_exists(self.db, user_id, account_id)

        year, month = get_jst_extract_columns(models.Dividend.payment_date)

        query = select(
            year,
            month,
            func.sum(
                models.Dividend.total_amount
                - func.coalesce(models.Dividend.tax, 0)
                - func.coalesce(models.Dividend.fee, 0)
            ).label("total_dividend"),
        ).where(models.Dividend.user_id == user_id)
        if account_id is not None:
            query = query.where(models.Dividend.account_id == account_id)

        query = query.group_by(year, month).order_by(year, month)

        result = await self.db.execute(query)

        # クエリ結果を (year, month) -> total_dividend のマップに変換
        dividend_map: dict[tuple[int, int], float] = {}
        for row in result:
            dividend_map[(int(row.year), int(row.month))] = float(row.total_dividend)

        if not dividend_map:
            return []

        # 最初の月から最後の月まで全月を生成し、データがない月は 0.0 で補完
        # クエリが ORDER BY year, month で返すため、dict の挿入順序で先頭/末尾を取得
        keys = list(dividend_map.keys())
        start_year, start_month = keys[0]
        end_year, end_month = keys[-1]

        monthly_dividends: list[dict] = []
        year, month = start_year, start_month
        while (year, month) <= (end_year, end_month):
            monthly_dividends.append(
                {
                    "year": year,
                    "month": month,
                    "total_dividend": dividend_map.get((year, month), 0.0),
                }
            )
            if month == 12:
                year += 1
                month = 1
            else:
                month += 1

        logger.info("月次配当集計を取得しました user_id={} months={}", user_id, len(monthly_dividends))

        return monthly_dividends

    async def get_dividends_by_symbol(
        self,
        user_id: int,
        year: int | None = None,
        month: int | None = None,
        account_id: int | None = None,
    ) -> list[dict]:
        """銘柄別の配当金集計を取得する（税・手数料控除後の純額、金額降順）。"""
        if account_id is not None:
            await ensure_account_exists(self.db, user_id, account_id)

        total_dividend = func.sum(
            models.Dividend.total_amount
            - func.coalesce(models.Dividend.tax, 0)
            - func.coalesce(models.Dividend.fee, 0)
        ).label("total_dividend")

        query = (
            select(
                models.Dividend.symbol,
                models.Stock.name.label("stock_name"),
                total_dividend,
            )
            .join(models.Stock, models.Dividend.symbol == models.Stock.symbol)
            .where(models.Dividend.user_id == user_id)
        )

        if account_id is not None:
            query = query.where(models.Dividend.account_id == account_id)
        if year is not None and month is not None:
            jst_year, jst_month = get_jst_extract_columns(models.Dividend.payment_date)
            query = query.where(jst_year == year, jst_month == month)

        query = query.group_by(models.Dividend.symbol, models.Stock.name).order_by(total_dividend.desc())

        result = await self.db.execute(query)
        dividends_by_symbol = [
            {
                "symbol": row.symbol,
                "stock_name": row.stock_name,
                "total_dividend": float(row.total_dividend),
            }
            for row in result
        ]

        logger.info("銘柄別配当集計を取得しました user_id={} symbols={}", user_id, len(dividends_by_symbol))

        return dividends_by_symbol
