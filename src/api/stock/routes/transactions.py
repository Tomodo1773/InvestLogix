from typing import Annotated

from fastapi import APIRouter, Depends, Form, HTTPException, Query, UploadFile
from loguru import logger
from sqlalchemy.ext.asyncio import AsyncSession

from ..auth import get_current_user, get_db_for_user
from ..schemas import (
    AccountType,
    CsvTransactionPreview,
    ImportConfirmRequest,
    ImportConfirmResponse,
    ImportPreviewResponse,
    MonthlySummary,
    Transaction,
    TransactionCreate,
    TransactionType,
    TransactionWithPL,
    User,
    YearlySummary,
)
from ..services.account_service import ensure_account_exists
from ..services.alphavantage_service import fetch_usdjpy_daily_rates
from ..services.csv_import_service import apply_usdjpy_rates, detect_new_transactions, parse_csv_content
from ..services.errors import InsufficientHoldingQuantityError, StockNotFoundError
from ..services.transaction_service import TransactionService

router = APIRouter()


@router.post("/", response_model=Transaction)
async def create_transaction(
    transaction: TransactionCreate,
    current_user: Annotated[User, Depends(get_current_user)],
    db: AsyncSession = Depends(get_db_for_user),
):
    """
    新規取引を登録する
    - transaction: 取引情報（口座ID、銘柄、数量、価格、取引種別等）
    - 登録成功時: 作成された取引情報を返却
    - 口座/銘柄不存在時: 404 Not Found（app.pyのハンドラが変換する）
    - 売却時の保有数量不足: 400 Bad Request（app.pyのハンドラが変換する）
    """
    transaction_service = TransactionService(db)
    return await transaction_service.create_transaction(transaction, current_user.user_id)


@router.get("/", response_model=list[Transaction | TransactionWithPL])
async def list_transactions(
    current_user: Annotated[User, Depends(get_current_user)],
    symbol: str | None = Query(None, description="シンボルでフィルタリング"),
    account_id: int | None = Query(None, description="口座IDでフィルタリング"),
    include_unrealized_pl: bool = Query(False, description="買付に未実現損益を含める（symbolと併用）"),
    db: AsyncSession = Depends(get_db_for_user),
):
    """ユーザーの取引履歴を取得する（日付降順）"""
    transaction_service = TransactionService(db)
    return await transaction_service.list_transactions(
        current_user.user_id, symbol, include_unrealized_pl, account_id=account_id
    )


@router.get("/monthly-summary", response_model=list[MonthlySummary])
async def get_monthly_transaction_summary(
    current_user: Annotated[User, Depends(get_current_user)],
    account_id: int | None = Query(None, description="口座IDでフィルタリング"),
    db: AsyncSession = Depends(get_db_for_user),
):
    """月ごとのトランザクション集計を取得する"""
    transaction_service = TransactionService(db)
    return await transaction_service.get_monthly_summary(current_user.user_id, account_id=account_id)


@router.get("/yearly-summary", response_model=list[YearlySummary])
async def get_yearly_transaction_summary(
    current_user: Annotated[User, Depends(get_current_user)], db: AsyncSession = Depends(get_db_for_user)
):
    """年ごとのトランザクション集計を取得する"""
    transaction_service = TransactionService(db)
    return await transaction_service.get_yearly_summary(current_user.user_id)


@router.post("/import/preview", response_model=ImportPreviewResponse)
async def preview_csv_import(
    file: UploadFile,
    account_id: Annotated[int, Form()],
    current_user: Annotated[User, Depends(get_current_user)],
    db: AsyncSession = Depends(get_db_for_user),
):
    """CSVをアップロードして指定口座の既存取引との差分プレビューを取得する"""
    await ensure_account_exists(db, current_user.user_id, account_id)

    MAX_FILE_SIZE = 1 * 1024 * 1024  # 1MB
    content = await file.read()
    if len(content) > MAX_FILE_SIZE:
        logger.error(
            "CSVファイルサイズ超過 action=csv_preview user_id={} size={} max_size={}",
            current_user.user_id,
            len(content),
            MAX_FILE_SIZE,
        )
        raise HTTPException(status_code=400, detail="ファイルサイズが1MBを超えています")

    try:
        parsed_transactions, parse_errors = parse_csv_content(content)
        csv_total_count = len(parsed_transactions)
        if any(tx.price is None for tx in parsed_transactions):
            try:
                daily_rates = await fetch_usdjpy_daily_rates()
            except Exception as e:
                logger.warning(
                    "USD/JPY日次レート取得に失敗しました action=csv_preview user_id={} error={}",
                    current_user.user_id,
                    str(e),
                )
                daily_rates = {}
            parsed_transactions, rate_errors = apply_usdjpy_rates(parsed_transactions, daily_rates)
            parse_errors.extend(rate_errors)
        logger.info(
            "CSVをパースしました action=csv_preview user_id={} account_id={} parsed_count={} error_count={}",
            current_user.user_id,
            account_id,
            len(parsed_transactions),
            len(parse_errors),
        )
    except ValueError as e:
        logger.error("CSVパースエラー action=csv_preview user_id={} error={}", current_user.user_id, str(e))
        raise HTTPException(status_code=400, detail=str(e))

    transaction_service = TransactionService(db)
    existing_transactions = await transaction_service.list_transactions(
        current_user.user_id, account_id=account_id
    )

    new_transactions = detect_new_transactions(parsed_transactions, existing_transactions)
    logger.info(
        "CSV差分を検出しました action=csv_preview user_id={} account_id={} new_count={} existing_count={} csv_total_count={}",
        current_user.user_id,
        account_id,
        len(new_transactions),
        len(existing_transactions),
        len(parsed_transactions),
    )

    preview_list = [
        CsvTransactionPreview(
            symbol=tx.symbol,
            name=tx.name,
            transaction_type=TransactionType.BUY if tx.transaction_type == "買付" else TransactionType.SELL,
            quantity=tx.quantity,
            price=tx.price,
            usd_price=tx.usd_price,
            account_type=AccountType(tx.account_type),
            fee=tx.fee,
            tax=tx.tax,
            transaction_date=tx.transaction_date,
            settlement_date=tx.settlement_date,
        )
        for tx in new_transactions
    ]

    return ImportPreviewResponse(
        new_transactions=preview_list,
        existing_count=len(existing_transactions),
        csv_total_count=csv_total_count,
        skipped_count=len(parse_errors),
        errors=parse_errors,
    )


@router.post("/import/confirm", response_model=ImportConfirmResponse)
async def confirm_csv_import(
    request: ImportConfirmRequest,
    current_user: Annotated[User, Depends(get_current_user)],
    db: AsyncSession = Depends(get_db_for_user),
):
    """プレビューで確認した取引を指定口座へ一括登録する（行単位SAVEPOINTで部分成功を安全に保証）"""
    await ensure_account_exists(db, current_user.user_id, request.account_id)

    transaction_service = TransactionService(db)
    created_count = 0
    failed_count = 0
    errors: list[str] = []

    logger.info(
        "CSV取引一括登録を開始します action=csv_confirm user_id={} account_id={} target_count={}",
        current_user.user_id,
        request.account_id,
        len(request.transactions),
    )

    # 同日売買で売却が先に処理されて数量不足にならないよう、約定日時・買付優先で登録する
    ordered_transactions = sorted(
        request.transactions,
        key=lambda item: (
            item.transaction_date,
            0 if item.transaction_type == TransactionType.BUY else 1,
            item.symbol,
        ),
    )

    for item in ordered_transactions:
        tx_create = TransactionCreate(account_id=request.account_id, **item.model_dump())
        try:
            async with db.begin_nested():
                await transaction_service.create_transaction(tx_create, current_user.user_id)
            created_count += 1
        except InsufficientHoldingQuantityError:
            failed_count += 1
            errors.append(
                f"登録失敗: {item.symbol} - 保有なしの売却/数量不足などの理由で登録できませんでした"
            )
            logger.error(
                "CSV取引登録失敗 action=csv_confirm user_id={} account_id={} symbol={} error=insufficient_quantity",
                current_user.user_id,
                request.account_id,
                item.symbol,
            )
        except StockNotFoundError:
            failed_count += 1
            errors.append(f"銘柄が見つかりません: {item.symbol}")
            logger.error(
                "CSV取引登録失敗 action=csv_confirm user_id={} account_id={} symbol={} error=stock_not_found",
                current_user.user_id,
                request.account_id,
                item.symbol,
            )
        except Exception as e:
            failed_count += 1
            errors.append(f"登録失敗: {item.symbol} - {e!s}")
            logger.error(
                "CSV取引登録失敗 action=csv_confirm user_id={} account_id={} symbol={} error={}",
                current_user.user_id,
                request.account_id,
                item.symbol,
                str(e),
            )

    logger.info(
        "CSV取引一括登録が完了しました action=csv_confirm user_id={} account_id={} created_count={} failed_count={}",
        current_user.user_id,
        request.account_id,
        created_count,
        failed_count,
    )

    return ImportConfirmResponse(created_count=created_count, failed_count=failed_count, errors=errors)
