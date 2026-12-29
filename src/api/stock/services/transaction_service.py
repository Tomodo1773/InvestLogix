from loguru import logger
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from .. import models, schemas
from ..utils import get_jst_extract_columns
from .account_service import ensure_account_exists
from .holding_service import acquire_symbol_lock, list_holdings, rebuild_position
from .stock_service import StockService


class TransactionService:
    def __init__(self, db: AsyncSession):
        self.db = db
        self.stock_service = StockService(db)

    async def create_transaction(
        self, transaction: schemas.TransactionCreate, user_id: int
    ) -> models.Transaction:
        """新規取引を登録し、分割調整→時系列リプレイで実現損益と保有情報を再構築する。

        口座未存在時は AccountNotFoundError、銘柄未存在時は StockNotFoundError、
        売却数量不足時は InsufficientHoldingQuantityError を送出する。
        """
        account = await ensure_account_exists(self.db, user_id, transaction.account_id)
        await self.stock_service.get_or_create_stock(transaction.symbol, user_id)
        await acquire_symbol_lock(self.db, user_id, transaction.symbol)

        transaction_dict = transaction.model_dump()
        db_transaction = models.Transaction(**transaction_dict, user_id=user_id)
        self.db.add(db_transaction)
        await self.db.flush()

        # 分割調整 → 時系列リプレイ → 全売却のrealized_plとHoldingを更新
        # 売却数量不足時は InsufficientHoldingQuantityError を送出し、呼び出し元のトランザクション/SAVEPOINTでロールバックされる
        await rebuild_position(
            self.db,
            user_id,
            transaction.symbol,
            fallback_to_external=True,
        )

        await self.db.refresh(db_transaction)
        db_transaction.account_name = account.name

        logger.info(
            "Transactionに登録しました action=create user_id={} account_id={} symbol={} type={} transaction_id={}",
            user_id,
            transaction.account_id,
            transaction.symbol,
            transaction.transaction_type,
            db_transaction.transaction_id,
        )

        return db_transaction

    async def list_transactions(
        self,
        user_id: int,
        symbol: str | None = None,
        include_unrealized_pl: bool = False,
        *,
        account_id: int | None = None,
        limit: int | None = None,
    ) -> list[models.Transaction] | list[schemas.TransactionWithPL]:
        if account_id is not None:
            await ensure_account_exists(self.db, user_id, account_id)

        query = (
            select(models.Transaction, models.Stock.name, models.Account.name)
            .join(models.Stock, models.Transaction.symbol == models.Stock.symbol)
            .join(models.Account, models.Transaction.account_id == models.Account.account_id)
            .where(models.Transaction.user_id == user_id)
        )

        if symbol:
            query = query.where(models.Transaction.symbol == symbol)
        if account_id is not None:
            query = query.where(models.Transaction.account_id == account_id)

        query = query.order_by(
            models.Transaction.transaction_date.desc(), models.Transaction.transaction_id.desc()
        )
        if limit is not None:
            query = query.limit(limit)

        result = await self.db.execute(query)
        transactions = []
        for row in result:
            transaction = row[0]
            transaction.stock_name = row[1]
            transaction.account_name = row[2]
            transactions.append(transaction)
        logger.info(
            "Transactionを取得しました action=select user_id={} account_id={} symbol={} count={}",
            user_id,
            account_id,
            symbol,
            len(transactions),
        )

        if include_unrealized_pl and symbol:
            holdings = await list_holdings(self.db, user_id, symbol=symbol, account_id=account_id)
            current_price = holdings[0].current_price if holdings and holdings[0].current_price else None

            transactions_with_pl = []
            for transaction in transactions:
                transaction_dict = {
                    "transaction_id": transaction.transaction_id,
                    "user_id": transaction.user_id,
                    "account_id": transaction.account_id,
                    "account_name": transaction.account_name,
                    "symbol": transaction.symbol,
                    "transaction_type": transaction.transaction_type,
                    "quantity": transaction.quantity,
                    "price": transaction.price,
                    "usd_price": transaction.usd_price,
                    "adjusted_price": transaction.adjusted_price,
                    "adjusted_quantity": transaction.adjusted_quantity,
                    "account_type": transaction.account_type,
                    "fee": transaction.fee,
                    "tax": transaction.tax,
                    "realized_pl": transaction.realized_pl,
                    "transaction_date": transaction.transaction_date,
                    "settlement_date": transaction.settlement_date,
                    "stock_name": transaction.stock_name,
                    "unrealized_pl": None,
                    "unrealized_pl_percentage": None,
                }

                if transaction.transaction_type == "buy" and current_price:
                    price = transaction.adjusted_price or transaction.price
                    quantity = transaction.adjusted_quantity or transaction.quantity
                    cost = price * quantity
                    market_value = current_price * quantity
                    unrealized_pl = market_value - cost
                    unrealized_pl_percentage = (unrealized_pl / cost * 100) if cost > 0 else 0.0
                    transaction_dict["unrealized_pl"] = unrealized_pl
                    transaction_dict["unrealized_pl_percentage"] = unrealized_pl_percentage

                transactions_with_pl.append(schemas.TransactionWithPL(**transaction_dict))

            return transactions_with_pl

        return transactions

    async def get_monthly_summary(self, user_id: int, account_id: int | None = None) -> list[dict]:
        """ユーザーの月次トランザクション集計を取得する。"""
        if account_id is not None:
            await ensure_account_exists(self.db, user_id, account_id)

        year, month = get_jst_extract_columns(models.Transaction.transaction_date)

        query = select(
            year,
            month,
            models.Transaction.account_type,
            func.sum(models.Transaction.price * models.Transaction.quantity).label("total_amount"),
        ).where(models.Transaction.user_id == user_id, models.Transaction.transaction_type == "buy")
        if account_id is not None:
            query = query.where(models.Transaction.account_id == account_id)

        query = query.group_by(
            year,
            month,
            models.Transaction.account_type,
        ).order_by("year", "month", models.Transaction.account_type)

        result = await self.db.execute(query)
        raw_data = result.all()

        summary = {}
        for row in raw_data:
            row_year = int(row.year)
            row_month = int(row.month)
            account_type = row.account_type
            amount = float(row.total_amount)
            account_name = self._convert_account_type_name(account_type)

            key = (row_year, row_month)
            if key not in summary:
                summary[key] = {
                    "year": row_year,
                    "month": row_month,
                    "total_purchase": {
                        "juniorNISA": 0.0,
                        "oldNISA": 0.0,
                        "NISAAccumulation": 0.0,
                        "NISAGrowth": 0.0,
                        "specific": 0.0,
                    },
                }

            summary[key]["total_purchase"][account_name] = amount

        summaries = [summary[key] for key in sorted(summary.keys())]
        logger.info(
            "Transactionの月次集計を取得しました user_id={} account_id={} months={}",
            user_id,
            account_id,
            len(summaries),
        )
        return summaries

    async def get_yearly_summary(self, user_id: int) -> list[dict]:
        """ユーザーの年次トランザクション集計を取得する。"""
        year, _ = get_jst_extract_columns(models.Transaction.transaction_date)

        query = (
            select(
                year,
                models.Transaction.account_type,
                func.sum(models.Transaction.price * models.Transaction.quantity).label("total_amount"),
            )
            .where(models.Transaction.user_id == user_id, models.Transaction.transaction_type == "buy")
            .group_by(
                year,
                models.Transaction.account_type,
            )
            .order_by("year", models.Transaction.account_type)
        )

        result = await self.db.execute(query)
        raw_data = result.all()

        summary = {}
        for row in raw_data:
            row_year = int(row.year)
            account_type = row.account_type
            amount = float(row.total_amount)
            account_name = self._convert_account_type_name(account_type)

            if row_year not in summary:
                summary[row_year] = {
                    "year": row_year,
                    "total_purchase": {
                        "juniorNISA": 0.0,
                        "oldNISA": 0.0,
                        "NISAAccumulation": 0.0,
                        "NISAGrowth": 0.0,
                        "specific": 0.0,
                    },
                }

            summary[row_year]["total_purchase"][account_name] = amount

        summaries = [summary[year_key] for year_key in sorted(summary.keys())]
        logger.info("Transactionの年次集計を取得しました user_id={} years={}", user_id, len(summaries))
        return summaries

    def _convert_account_type_name(self, account_type: str) -> str:
        """アカウント種別名をAPIレスポンス用に変換する"""
        mapping = {
            "ジュニアNISA": "juniorNISA",
            "旧NISA": "oldNISA",
            "NISA(つみたて投資枠)": "NISAAccumulation",
            "NISA(成長投資枠)": "NISAGrowth",
            "特定": "specific",
        }
        return mapping.get(account_type, account_type)
