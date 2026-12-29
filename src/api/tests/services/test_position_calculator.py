"""時系列ポジション計算エンジン（position_calculator）のユニットテスト"""

from dataclasses import dataclass
from datetime import datetime

import pytest

from stock.services.errors import InsufficientHoldingQuantityError
from stock.services.position_calculator import replay_symbol_transactions
from stock.utils.datetime import JST


@dataclass
class FakeTx:
    transaction_id: int
    account_id: int
    account_type: str
    transaction_type: str
    quantity: float
    price: float
    transaction_date: datetime
    adjusted_quantity: float | None = None
    adjusted_price: float | None = None


def test_partial_sell_then_buy_then_sell_moving_average():
    """部分売却 → 追加購入 → 再売却 で移動平均取得単価と実現損益が正確に計算されること"""
    txs = [
        # 100株 @ 100円 (cost=10,000)
        FakeTx(1, 1, "特定", "buy", 100.0, 100.0, datetime(2024, 1, 1, tzinfo=JST)),
        # 50株 @ 150円で部分売却 → 実現損益=(150-100)*50=2,500, 残50株, cost=5,000
        FakeTx(2, 1, "特定", "sell", 50.0, 150.0, datetime(2024, 2, 1, tzinfo=JST)),
        # 50株 @ 200円で追加購入 → 残100株, cost=15,000, avg=150
        FakeTx(3, 1, "特定", "buy", 50.0, 200.0, datetime(2024, 3, 1, tzinfo=JST)),
        # 40株 @ 250円で再売却 → 実現損益=(250-150)*40=4,000, 残60株, cost=9,000, avg=150
        FakeTx(4, 1, "特定", "sell", 40.0, 250.0, datetime(2024, 4, 1, tzinfo=JST)),
    ]

    result = replay_symbol_transactions(txs, symbol="8058")

    assert result.realized_pl_by_tx_id[2] == pytest.approx(2500.0)
    assert result.realized_pl_by_tx_id[4] == pytest.approx(4000.0)
    assert result.total.quantity == pytest.approx(60.0)
    assert result.total.average_cost == pytest.approx(150.0)
    assert result.total.total_cost == pytest.approx(9000.0)
    assert result.total.realized_pl == pytest.approx(6500.0)


def test_full_sell_resets_cost_before_repurchase():
    """全売却後に異なる単価で再購入しても過去の取得単価が残らないこと"""
    txs = [
        FakeTx(1, 1, "特定", "buy", 100.0, 1000.0, datetime(2024, 1, 1, tzinfo=JST)),
        FakeTx(2, 1, "特定", "sell", 100.0, 1200.0, datetime(2024, 2, 1, tzinfo=JST)),
        FakeTx(3, 1, "特定", "buy", 50.0, 2000.0, datetime(2024, 3, 1, tzinfo=JST)),
    ]

    result = replay_symbol_transactions(txs, symbol="8058")

    assert result.total.quantity == pytest.approx(50.0)
    assert result.total.average_cost == pytest.approx(2000.0)
    assert result.total.total_cost == pytest.approx(100000.0)
    assert result.total.realized_pl == pytest.approx(20000.0)


def test_separate_positions_per_account_and_reject_account_oversell():
    """別口座間（親・子）では取得単価・売却可能数が独立していること"""
    txs = [
        FakeTx(1, 1, "特定", "buy", 100.0, 1000.0, datetime(2023, 1, 1, tzinfo=JST)),
        FakeTx(2, 2, "ジュニアNISA", "buy", 100.0, 2000.0, datetime(2023, 6, 1, tzinfo=JST)),
        # 口座1の50株を1500円で売却 → 口座1の取得単価1000円基準で実現損益+25,000円
        FakeTx(3, 1, "特定", "sell", 50.0, 1500.0, datetime(2024, 6, 1, tzinfo=JST)),
    ]

    result = replay_symbol_transactions(txs, symbol="8058")

    assert result.realized_pl_by_tx_id[3] == pytest.approx(25000.0)
    assert result.by_account[1].quantity == pytest.approx(50.0)
    assert result.by_account[1].total_cost == pytest.approx(50000.0)
    assert result.by_account[2].quantity == pytest.approx(100.0)
    assert result.by_account[2].total_cost == pytest.approx(200000.0)
    assert result.total.quantity == pytest.approx(150.0)
    assert result.total.total_cost == pytest.approx(250000.0)

    # 口座1の残50株に対し60株売却はエラー（口座2の100株と合算されない）
    txs_over = [
        *txs,
        FakeTx(4, 1, "特定", "sell", 60.0, 1500.0, datetime(2024, 7, 1, tzinfo=JST)),
    ]
    with pytest.raises(InsufficientHoldingQuantityError):
        replay_symbol_transactions(txs_over, symbol="8058")


def test_cross_account_type_sell_within_same_account_for_nisa_rollover():
    """旧NISA購入→非課税期間満了の課税口座払出→特定口座売却が同一口座内で正常計算されること"""
    txs = [
        FakeTx(1, 1, "旧NISA", "buy", 10.0, 10000.0, datetime(2020, 3, 3, tzinfo=JST)),
        FakeTx(2, 1, "特定", "sell", 9.5, 30000.0, datetime(2025, 1, 29, tzinfo=JST)),
    ]

    result = replay_symbol_transactions(txs, symbol="JP90C000J569")

    assert result.realized_pl_by_tx_id[2] == pytest.approx(190000.0)
    assert result.by_account[1].quantity == pytest.approx(0.5)
    assert result.by_account[1].average_cost == pytest.approx(10000.0)
    assert result.total.quantity == pytest.approx(0.5)


def test_backdated_buy_recomputes_later_sell_realized_pl():
    """過去日付の買付を後から追加しても時系列順にリプレイされ実現損益が正しくなること"""
    txs = [
        # IDは新しいが日付が古い買付（CSV等で後から投入されたケース）
        FakeTx(10, 1, "特定", "buy", 100.0, 1000.0, datetime(2024, 1, 1, tzinfo=JST)),
        FakeTx(2, 1, "特定", "buy", 100.0, 2000.0, datetime(2024, 2, 1, tzinfo=JST)),
        FakeTx(3, 1, "特定", "sell", 100.0, 2500.0, datetime(2024, 3, 1, tzinfo=JST)),
    ]

    result = replay_symbol_transactions(txs, symbol="8058")

    # 移動平均1500円に対し2500円で100株売却 → +100,000円
    assert result.realized_pl_by_tx_id[3] == pytest.approx(100000.0)
    assert result.total.quantity == pytest.approx(100.0)
    assert result.total.average_cost == pytest.approx(1500.0)


def test_same_day_buy_and_sell_always_replays_buy_before_sell():
    """同日売買で売却IDが買付IDより先でも、買付→売却の順でリプレイされること"""
    same_day = datetime(2025, 5, 1, 0, 0, tzinfo=JST)
    txs = [
        # CSVプレビュー順等で売却が先に登録されて transaction_id が小さくても安全に処理される
        FakeTx(1, 1, "特定", "sell", 100.0, 1200.0, same_day),
        FakeTx(2, 1, "特定", "buy", 100.0, 1000.0, same_day),
    ]

    result = replay_symbol_transactions(txs, symbol="8058")

    assert result.realized_pl_by_tx_id[1] == pytest.approx(20000.0)
    assert result.total.quantity == pytest.approx(0.0)
    assert result.total.total_cost == pytest.approx(0.0)
