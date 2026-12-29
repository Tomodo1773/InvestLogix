"""取引履歴から移動平均法でポジションと実現損益を算出する純粋計算モジュール。

DB に依存せず、1銘柄の取引リストを口座（account_id）ごとに時系列リプレイする。
旧NISA・ジュニアNISA の非課税期間満了による特定口座への自動払出（課税口座払出）では
取引履歴に移管行が出ないため、同一口座内は預かり区分を跨いで移動平均を計算し、
別口座間（親・子供など）のポジションのみ独立管理する。
通常登録・株式分割再計算・バッチ更新・口座付け替えジョブのすべてから共用する。
"""

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime
from typing import Protocol

from .errors import InsufficientHoldingQuantityError

QUANTITY_EPSILON = 1e-9


class TransactionLike(Protocol):
    """リプレイ計算に必要な取引オブジェクトの最小インタフェース。"""

    transaction_id: int
    account_id: int
    transaction_type: object
    quantity: float
    price: float
    adjusted_quantity: float | None
    adjusted_price: float | None
    transaction_date: datetime


@dataclass
class _AccountState:
    """口座（account_id）単位の保有状態。"""

    quantity: float = 0.0
    total_cost: float = 0.0
    realized_pl: float = 0.0


@dataclass(frozen=True)
class PositionTotals:
    """口座単位または全口座合算の集計結果。"""

    quantity: float
    total_cost: float
    average_cost: float
    realized_pl: float


@dataclass(frozen=True)
class PositionReplayResult:
    """1銘柄分の時系列リプレイ結果。"""

    realized_pl_by_tx_id: dict[int, float]
    by_account: dict[int, PositionTotals]
    total: PositionTotals


def _enum_or_str(value: object) -> str:
    return value.value if hasattr(value, "value") else str(value)


def _to_totals(states: Sequence[_AccountState]) -> PositionTotals:
    quantity = sum(state.quantity for state in states)
    total_cost = sum(state.total_cost for state in states)
    realized_pl = sum(state.realized_pl for state in states)
    if abs(quantity) < QUANTITY_EPSILON:
        quantity = 0.0
        total_cost = 0.0
    average_cost = total_cost / quantity if quantity > 0 else 0.0
    return PositionTotals(
        quantity=quantity,
        total_cost=total_cost,
        average_cost=average_cost,
        realized_pl=realized_pl,
    )


def replay_symbol_transactions(
    transactions: Sequence[TransactionLike],
    *,
    symbol: str = "",
) -> PositionReplayResult:
    """1銘柄の全取引を時系列でリプレイし、口座単位の移動平均法でポジションと実現損益を計算する。

    Args:
        transactions: 同一銘柄の取引一覧（順序は内部で transaction_date, transaction_id 昇順に整列する）
        symbol: エラーメッセージ用の銘柄コード

    Returns:
        PositionReplayResult: 各売却取引の実現損益、口座別集計、全口座合算集計

    Raises:
        InsufficientHoldingQuantityError: 同一口座内で売却数量が保有数量を超えた場合
    """
    # SBI証券CSVは時刻を持たないため、同日売買は登録順によらず買付→売却の順でリプレイする
    sorted_txs = sorted(
        transactions,
        key=lambda tx: (
            tx.transaction_date,
            0 if _enum_or_str(tx.transaction_type) == "buy" else 1,
            tx.transaction_id,
        ),
    )

    states: dict[int, _AccountState] = {}
    realized_pl_by_tx_id: dict[int, float] = {}

    for tx in sorted_txs:
        tx_type = _enum_or_str(tx.transaction_type)
        qty = float(tx.adjusted_quantity if tx.adjusted_quantity is not None else tx.quantity)
        price = float(tx.adjusted_price if tx.adjusted_price is not None else tx.price)

        state = states.setdefault(tx.account_id, _AccountState())

        if tx_type == "buy":
            state.quantity += qty
            state.total_cost += qty * price
            realized_pl_by_tx_id[tx.transaction_id] = 0.0
        elif tx_type == "sell":
            if state.quantity + QUANTITY_EPSILON < qty:
                raise InsufficientHoldingQuantityError(
                    f"売却数量が保有数量を超えています: symbol={symbol} "
                    f"account_id={tx.account_id} available={state.quantity} requested={qty}"
                )
            average_cost = state.total_cost / state.quantity if state.quantity > 0 else 0.0
            realized_pl = (price - average_cost) * qty
            state.quantity -= qty
            state.total_cost -= average_cost * qty
            state.realized_pl += realized_pl
            if abs(state.quantity) < QUANTITY_EPSILON:
                state.quantity = 0.0
                state.total_cost = 0.0
            realized_pl_by_tx_id[tx.transaction_id] = realized_pl

    by_account = {account_id: _to_totals([state]) for account_id, state in states.items()}
    total = _to_totals(list(states.values()))

    return PositionReplayResult(
        realized_pl_by_tx_id=realized_pl_by_tx_id,
        by_account=by_account,
        total=total,
    )
