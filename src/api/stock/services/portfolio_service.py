from datetime import timedelta

from loguru import logger
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from .. import models, schemas
from ..services.account_service import ensure_account_exists, list_accounts
from ..services.change_reason_service import generate_change_reasons
from ..services.holding_service import list_holdings, update_all_holdings_pl
from ..services.notification_service import send_weekly_summary_notification
from ..services.weekly_performance_service import (
    calculate_weekly_performance,
    get_top_bottom_performers,
)
from ..utils.datetime import now_jst


class PortfolioService:
    def __init__(self, db: AsyncSession):
        self.db = db

    async def _calculate_portfolio_summary(
        self,
        user_id: int,
        holdings: list[models.Holding] | list[schemas.Holding] | None = None,
        account_id: int | None = None,
    ) -> dict:
        """ポートフォリオのサマリー情報を計算する内部メソッド。

        holdings を渡すと自前フェッチをスキップする。合算経路（ORM）と個別口座経路（schemas.Holding）
        のどちらでも動作するよう、market / currency は holding 属性から直接参照する。
        """
        if holdings is None:
            holdings = await list_holdings(self.db, user_id, account_id=account_id)
        elif account_id is not None:
            await ensure_account_exists(self.db, user_id, account_id)

        holdings_by_market: dict[str, float] = {}
        holdings_by_currency: dict[str, float] = {}
        total_market_value = 0.0
        total_cost = 0.0
        total_realized_pl = 0.0

        for holding in holdings:
            market = holding.market
            currency = holding.currency

            market_value = holding.market_value or 0.0
            if market is not None:
                holdings_by_market[market] = holdings_by_market.get(market, 0.0) + market_value
            if currency is not None:
                holdings_by_currency[currency] = holdings_by_currency.get(currency, 0.0) + market_value

            total_market_value += market_value
            total_cost += holding.total_cost
            total_realized_pl += holding.realized_pl or 0.0

        # 配当の集計（税・手数料控除後金額を計算）
        dividend_query = select(
            func.sum(
                models.Dividend.total_amount
                - func.coalesce(models.Dividend.tax, 0)
                - func.coalesce(models.Dividend.fee, 0)
            )
        ).where(models.Dividend.user_id == user_id)
        if account_id is not None:
            dividend_query = dividend_query.where(models.Dividend.account_id == account_id)
        dividend_result = await self.db.execute(dividend_query)
        total_dividend = float(dividend_result.scalar() or 0.0)

        # 全体損益の計算
        total_unrealized_pl = total_market_value - total_cost
        total_pl = total_unrealized_pl + total_realized_pl + total_dividend
        total_pl_percentage = (total_pl / total_cost * 100) if total_cost > 0 else 0.0

        logger.info(
            "PortfolioSummaryを集計しました action=aggregate user_id={} account_id={} holdings_count={}",
            user_id,
            account_id,
            len(holdings),
        )
        return {
            "total_cost": total_cost,
            "total_market_value": total_market_value,
            "total_unrealized_pl": total_unrealized_pl,
            "total_unrealized_pl_percentage": (total_market_value - total_cost) / total_cost * 100
            if total_cost > 0
            else 0.0,
            "total_realized_pl": total_realized_pl,
            "total_dividend": total_dividend,
            "total_pl": total_pl,
            "total_pl_percentage": total_pl_percentage,
            "holdings_by_market": holdings_by_market,
            "holdings_by_currency": holdings_by_currency,
        }

    async def get_portfolio_summary(
        self,
        user_id: int,
        holdings: list[models.Holding] | list[schemas.Holding] | None = None,
        account_id: int | None = None,
    ) -> schemas.PortfolioSummary:
        """ポートフォリオのサマリー情報を計算して取得"""
        summary = await self._calculate_portfolio_summary(user_id, holdings=holdings, account_id=account_id)
        return schemas.PortfolioSummary(**summary)

    async def get_portfolio_history(self, user_id: int) -> list[models.PortfolioHistory]:
        """ポートフォリオの履歴一覧を取得（全口座合算行のみ、日付昇順）"""
        query = (
            select(models.PortfolioHistory)
            .where(
                models.PortfolioHistory.user_id == user_id,
                models.PortfolioHistory.account_id.is_(None),
            )
            .order_by(models.PortfolioHistory.date.asc())
        )
        result = await self.db.execute(query)
        histories = list(result.scalars().all())
        logger.info(
            "PortfolioHistoryを取得しました action=select user_id={} count={}",
            user_id,
            len(histories),
        )
        return histories

    async def create_portfolio_history(
        self, user_id: int, holdings: list[models.Holding] | None = None
    ) -> models.PortfolioHistory:
        """現在のポートフォリオ状態を全体合算＋各口座別スナップショットとして保存"""
        recorded_at = now_jst()
        summary = await self._calculate_portfolio_summary(user_id, holdings=holdings)

        portfolio_history = models.PortfolioHistory(
            user_id=user_id,
            account_id=None,
            date=recorded_at,
            **{k: v for k, v in summary.items() if k not in ["holdings_by_market", "holdings_by_currency"]},
        )
        self.db.add(portfolio_history)

        # 口座別スナップショットを同一タイムスタンプで先行記録
        accounts = await list_accounts(self.db, user_id)
        for account in accounts:
            account_summary = await self._calculate_portfolio_summary(user_id, account_id=account.account_id)
            self.db.add(
                models.PortfolioHistory(
                    user_id=user_id,
                    account_id=account.account_id,
                    date=recorded_at,
                    **{
                        k: v
                        for k, v in account_summary.items()
                        if k not in ["holdings_by_market", "holdings_by_currency"]
                    },
                )
            )

        await self.db.flush()
        await self.db.refresh(portfolio_history)

        logger.info(
            "PortfolioHistoryを登録しました action=create user_id={} history_id={} account_snapshots={}",
            user_id,
            portfolio_history.history_id,
            len(accounts),
        )
        return portfolio_history

    async def get_latest_portfolio_history(self, user_id: int) -> models.PortfolioHistory | None:
        """最新のポートフォリオ履歴を取得（全口座合算行のみ）"""
        query = (
            select(models.PortfolioHistory)
            .where(
                models.PortfolioHistory.user_id == user_id,
                models.PortfolioHistory.account_id.is_(None),
            )
            .order_by(models.PortfolioHistory.date.desc())
            .limit(1)
        )
        result = await self.db.execute(query)
        history = result.scalar_one_or_none()
        if not history:
            logger.info(
                "PortfolioHistoryが見つかりませんでした action=select user_id={} found=false",
                user_id,
            )
            return None
        logger.info(
            "PortfolioHistoryを取得しました action=select user_id={} history_id={} found=true",
            user_id,
            history.history_id,
        )
        return history

    async def update_and_notify(self, user_id: int) -> dict:
        """
        ポートフォリオの全銘柄を更新し、履歴を保存し、
        資産サマリ＋週間騰落ランキング＋AI解説を1通のSlack Block Kitメッセージで通知する
        """
        # update_all_holdings_pl が holdings を in-place で書き換える前提で、
        # 同じリストを履歴保存・サマリー集計まで使い回し、再フェッチを避ける
        holdings = await list_holdings(self.db, user_id)
        await update_all_holdings_pl(self.db, user_id, holdings=holdings)
        portfolio_history = await self.create_portfolio_history(user_id, holdings=holdings)

        # 前週のデータを取得して差額を計算（全口座合算行のみ対象）
        week_ago = now_jst() - timedelta(days=6)
        prev_query = (
            select(models.PortfolioHistory)
            .where(
                models.PortfolioHistory.user_id == user_id,
                models.PortfolioHistory.account_id.is_(None),
                models.PortfolioHistory.date <= week_ago,
            )
            .order_by(models.PortfolioHistory.date.desc())
            .limit(1)
        )
        prev_result = await self.db.execute(prev_query)
        prev_history = prev_result.scalar_one_or_none()
        weekly_change = portfolio_history.total_pl - prev_history.total_pl if prev_history else None

        portfolio_data = {
            "total_cost": portfolio_history.total_cost,
            "total_market_value": portfolio_history.total_market_value,
            "total_pl": portfolio_history.total_pl,
            "total_pl_percentage": portfolio_history.total_pl_percentage,
            "total_realized_pl": portfolio_history.total_realized_pl,
            "total_dividend": portfolio_history.total_dividend,
            "weekly_change": weekly_change,
            # レポートの対象期間を「前週の基準日 → 当日」で表示するために渡す
            "previous_date": prev_history.date if prev_history else None,
        }

        performances = await calculate_weekly_performance(self.db, user_id)
        top_performers, bottom_performers = get_top_bottom_performers(performances, n=5)
        # NullPool環境ではcommit後に別接続となりRLS設定が消えるため、返却用サマリーはcommit前に確定する
        summary = await self.get_portfolio_summary(user_id, holdings=holdings)

        # 変動理由の生成は外部APIへの問い合わせで数分かかる。トランザクションを開いたまま
        # 待つとDB接続がアイドル切断されるため、ここで確定させて接続を手放す。
        # NullPool構成なので、通知フェーズの最初のクエリで接続が張り直される
        await self.db.commit()

        sections = await generate_change_reasons(top_performers, bottom_performers)

        notification_sent = await send_weekly_summary_notification(
            user_id=user_id,
            portfolio_data=portfolio_data,
            top_performers=top_performers,
            bottom_performers=bottom_performers,
            sections=sections,
            db=self.db,
        )

        logger.info(
            "Portfolioを更新しました action=bulk_update user_id={} notification_sent={}",
            user_id,
            notification_sent,
        )
        return {
            "summary": summary,
            "notification_sent": notification_sent,
            "timestamp": now_jst().isoformat(),
        }
