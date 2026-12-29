"""
口座の作成・既存ジュニアNISAデータ移行・誤取込の口座訂正を行う統合運用ジョブ。

実行例:
  python -m stock.jobs.reassign_account --user-id 1 --create-account "長男:minor" --create-account "次男:minor" --apply
  python -m stock.jobs.reassign_account --user-id 1 --move-junior-nisa-to 2
  python -m stock.jobs.reassign_account --user-id 1 --transaction-ids 10,11 --dividend-ids 5 --to-account-id 3 --apply

デフォルトは --dry-run（コミットせずロールバックして変更内容・違反・前後差分のみ出力）。
--apply を指定した場合のみコミットする。
"""

import argparse
import asyncio
import sys
from collections.abc import Sequence
from dataclasses import dataclass, field

from loguru import logger
from sqlalchemy import distinct, select
from sqlalchemy.ext.asyncio import AsyncSession

from .. import models, schemas
from ..database import AsyncSessionLocal, set_rls_user_id
from ..services.account_service import ensure_account_exists
from ..services.errors import InsufficientHoldingQuantityError
from ..services.holding_service import rebuild_position


@dataclass(frozen=True)
class HoldingDiff:
    symbol: str
    before_avg_cost: float
    after_avg_cost: float
    before_realized_pl: float
    after_realized_pl: float


@dataclass(frozen=True)
class AmbiguousDividend:
    dividend_id: int
    symbol: str
    payment_date: str
    shares_owned: float
    total_amount: float
    current_account_id: int


@dataclass
class ReassignReport:
    created_accounts: list[tuple[int, str, str]] = field(default_factory=list)
    moved_transaction_ids: list[int] = field(default_factory=list)
    moved_dividend_ids: list[int] = field(default_factory=list)
    ambiguous_dividends: list[AmbiguousDividend] = field(default_factory=list)
    violations: list[tuple[str, str]] = field(default_factory=list)
    holding_diffs: list[HoldingDiff] = field(default_factory=list)


def _parse_id_list(raw: str | None) -> list[int]:
    if not raw:
        return []
    return [int(part.strip()) for part in raw.split(",") if part.strip()]


def _parse_account_spec(spec: str) -> tuple[str, schemas.NisaType]:
    if ":" not in spec:
        raise ValueError(f"--create-account は '口座名:adult|minor' 形式で指定してください: {spec}")
    name, nisa_type_str = spec.rsplit(":", 1)
    name = name.strip()
    if not name:
        raise ValueError(f"口座名が空です: {spec}")
    return name, schemas.NisaType(nisa_type_str.strip())


async def run_reassign(
    db: AsyncSession,
    user_id: int,
    *,
    create_accounts: Sequence[tuple[str, schemas.NisaType]] = (),
    move_junior_nisa_to: int | None = None,
    transaction_ids: Sequence[int] = (),
    dividend_ids: Sequence[int] = (),
    to_account_id: int | None = None,
) -> ReassignReport:
    """口座作成・取引/配当の口座付け替え・ユーザー全銘柄の再構築を実行する。

    呼び出し元で dry-run なら rollback、apply なら commit する前提。
    """
    report = ReassignReport()

    # 1. 口座作成（同名があればスキップ）
    for name, nisa_type in create_accounts:
        existing = (
            await db.execute(
                select(models.Account).where(
                    models.Account.user_id == user_id,
                    models.Account.name == name,
                )
            )
        ).scalar_one_or_none()
        if existing is not None:
            logger.info(
                "口座は既に存在するためスキップします name={} account_id={}", name, existing.account_id
            )
            continue
        account = models.Account(user_id=user_id, name=name, nisa_type=nisa_type.value)
        db.add(account)
        await db.flush()
        report.created_accounts.append((account.account_id, account.name, account.nisa_type))

    # 2. ジュニアNISA取引＋ジュニアNISA専用銘柄配当の移行
    # NOTE: 初回の本番ジュニアNISA移行用の使い捨てオプション。本番移行完了後に削除してよい。
    if move_junior_nisa_to is not None:
        await ensure_account_exists(db, user_id, move_junior_nisa_to)

        junior_txs = list(
            (
                await db.execute(
                    select(models.Transaction).where(
                        models.Transaction.user_id == user_id,
                        models.Transaction.account_type == schemas.AccountType.JUNIOR_NISA.value,
                    )
                )
            )
            .scalars()
            .all()
        )
        junior_symbols: set[str] = set()
        for tx in junior_txs:
            junior_symbols.add(tx.symbol)
            if tx.account_id != move_junior_nisa_to:
                tx.account_id = move_junior_nisa_to
                report.moved_transaction_ids.append(tx.transaction_id)

        if junior_symbols:
            # ジュニアNISA以外（親等）でも取引がある銘柄を特定（重複保有銘柄）
            non_junior_symbols = set(
                (
                    await db.execute(
                        select(distinct(models.Transaction.symbol)).where(
                            models.Transaction.user_id == user_id,
                            models.Transaction.symbol.in_(junior_symbols),
                            models.Transaction.account_type != schemas.AccountType.JUNIOR_NISA.value,
                        )
                    )
                )
                .scalars()
                .all()
            )
            junior_only_symbols = junior_symbols - non_junior_symbols

            dividends = list(
                (
                    await db.execute(
                        select(models.Dividend)
                        .where(
                            models.Dividend.user_id == user_id,
                            models.Dividend.symbol.in_(junior_symbols),
                        )
                        .order_by(models.Dividend.payment_date.asc(), models.Dividend.dividend_id.asc())
                    )
                )
                .scalars()
                .all()
            )
            for div in dividends:
                if div.symbol in junior_only_symbols:
                    if div.account_id != move_junior_nisa_to:
                        div.account_id = move_junior_nisa_to
                        report.moved_dividend_ids.append(div.dividend_id)
                else:
                    report.ambiguous_dividends.append(
                        AmbiguousDividend(
                            dividend_id=div.dividend_id,
                            symbol=div.symbol,
                            payment_date=div.payment_date.isoformat(),
                            shares_owned=div.shares_owned,
                            total_amount=div.total_amount,
                            current_account_id=div.account_id,
                        )
                    )

    # 3. 明示指定された取引ID・配当IDの口座付け替え
    if transaction_ids or dividend_ids:
        if to_account_id is None:
            raise ValueError("--transaction-ids / --dividend-ids を指定する場合は --to-account-id が必須です")
        await ensure_account_exists(db, user_id, to_account_id)

        if transaction_ids:
            txs = list(
                (
                    await db.execute(
                        select(models.Transaction).where(
                            models.Transaction.user_id == user_id,
                            models.Transaction.transaction_id.in_(transaction_ids),
                        )
                    )
                )
                .scalars()
                .all()
            )
            for tx in txs:
                if tx.account_id != to_account_id:
                    tx.account_id = to_account_id
                    report.moved_transaction_ids.append(tx.transaction_id)

        if dividend_ids:
            divs = list(
                (
                    await db.execute(
                        select(models.Dividend).where(
                            models.Dividend.user_id == user_id,
                            models.Dividend.dividend_id.in_(dividend_ids),
                        )
                    )
                )
                .scalars()
                .all()
            )
            for div in divs:
                if div.account_id != to_account_id:
                    div.account_id = to_account_id
                    report.moved_dividend_ids.append(div.dividend_id)

    await db.flush()

    # 4. ユーザー全銘柄のポジションと実現損益を再構築し、前後差分と違反一覧を収集
    before_holdings = {
        h.symbol: (float(h.average_cost or 0.0), float(h.realized_pl or 0.0))
        for h in (await db.execute(select(models.Holding).where(models.Holding.user_id == user_id)))
        .scalars()
        .all()
    }
    tx_symbols = set(
        (
            await db.execute(
                select(distinct(models.Transaction.symbol)).where(models.Transaction.user_id == user_id)
            )
        )
        .scalars()
        .all()
    )
    all_symbols = sorted(set(before_holdings.keys()) | tx_symbols)

    for symbol in all_symbols:
        before_avg, before_rpl = before_holdings.get(symbol, (0.0, 0.0))
        try:
            async with db.begin_nested():
                rebuilt = await rebuild_position(
                    db,
                    user_id,
                    symbol,
                    fallback_to_external=False,
                )
        except InsufficientHoldingQuantityError as e:
            report.violations.append((symbol, str(e)))
            continue

        if rebuilt is not None:
            after_avg = float(rebuilt.average_cost or 0.0)
            after_rpl = float(rebuilt.realized_pl or 0.0)
            if abs(before_avg - after_avg) > 1e-6 or abs(before_rpl - after_rpl) > 1e-6:
                report.holding_diffs.append(
                    HoldingDiff(
                        symbol=symbol,
                        before_avg_cost=before_avg,
                        after_avg_cost=after_avg,
                        before_realized_pl=before_rpl,
                        after_realized_pl=after_rpl,
                    )
                )

    return report


def _print_report(report: ReassignReport, *, applied: bool) -> None:
    mode = "APPLY" if applied else "DRY-RUN"
    print(f"=== reassign_account ({mode}) ===")
    if report.created_accounts:
        print("作成口座:")
        for acc_id, name, nisa_type in report.created_accounts:
            print(f"  account_id={acc_id} name={name} nisa_type={nisa_type}")
    print(f"移動した取引件数: {len(report.moved_transaction_ids)}")
    print(f"移動した配当件数: {len(report.moved_dividend_ids)}")

    if report.ambiguous_dividends:
        print(f"要手動確認の重複保有銘柄配当 ({len(report.ambiguous_dividends)}件):")
        for div in report.ambiguous_dividends:
            print(
                f"  dividend_id={div.dividend_id} symbol={div.symbol} "
                f"payment_date={div.payment_date} shares={div.shares_owned} "
                f"amount={div.total_amount} current_account_id={div.current_account_id}"
            )

    if report.holding_diffs:
        print(f"計算方式切替・移行による保有差分 ({len(report.holding_diffs)}銘柄):")
        for diff in report.holding_diffs:
            print(
                f"  {diff.symbol}: avg_cost {diff.before_avg_cost:.2f} -> {diff.after_avg_cost:.2f}, "
                f"realized_pl {diff.before_realized_pl:.2f} -> {diff.after_realized_pl:.2f}"
            )

    if report.violations:
        print(f"口座別の数量不足違反 ({len(report.violations)}銘柄):")
        for symbol, message in report.violations:
            print(f"  {symbol}: {message}")


async def _run_cli(args: argparse.Namespace) -> int:
    create_specs = [_parse_account_spec(spec) for spec in (args.create_account or [])]
    tx_ids = _parse_id_list(args.transaction_ids)
    div_ids = _parse_id_list(args.dividend_ids)

    async with AsyncSessionLocal() as session:
        await set_rls_user_id(session, args.user_id)
        report = await run_reassign(
            session,
            args.user_id,
            create_accounts=create_specs,
            move_junior_nisa_to=args.move_junior_nisa_to,
            transaction_ids=tx_ids,
            dividend_ids=div_ids,
            to_account_id=args.to_account_id,
        )
        if args.apply and not report.violations:
            await session.commit()
            _print_report(report, applied=True)
            return 0
        await session.rollback()
        _print_report(report, applied=False)
        if args.apply and report.violations:
            print("違反が検出されたためロールバックしました。該当銘柄の取引データを確認してください。")
            return 1
        return 0


def main() -> None:
    parser = argparse.ArgumentParser(description="口座作成・ジュニアNISA移行・誤取込訂正ジョブ")
    parser.add_argument("--user-id", type=int, required=True, help="対象ユーザーID")
    parser.add_argument(
        "--create-account",
        action="append",
        help="作成する口座（'名前:adult|minor' 形式。複数指定可）",
    )
    parser.add_argument("--move-junior-nisa-to", type=int, help="ジュニアNISA取引の移行先口座ID")
    parser.add_argument("--transaction-ids", type=str, help="付け替える取引IDのカンマ区切りリスト")
    parser.add_argument("--dividend-ids", type=str, help="付け替える配当IDのカンマ区切りリスト")
    parser.add_argument("--to-account-id", type=int, help="明示指定した取引/配当の付け替え先口座ID")
    parser.add_argument("--apply", action="store_true", help="指定時のみコミット（未指定はdry-run）")
    args = parser.parse_args()
    sys.exit(asyncio.run(_run_cli(args)))


if __name__ == "__main__":
    main()
