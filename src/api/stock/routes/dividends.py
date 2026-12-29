from typing import Annotated

from fastapi import APIRouter, Depends, Form, HTTPException, Query, UploadFile
from loguru import logger
from sqlalchemy.ext.asyncio import AsyncSession

from ..auth import get_current_user, get_db_for_user
from ..schemas import (
    CsvDividendPreview,
    Dividend,
    DividendBySymbol,
    DividendCreate,
    DividendImportConfirmRequest,
    DividendImportConfirmResponse,
    DividendImportPreviewResponse,
    MonthlyDividend,
    User,
)
from ..services.account_service import ensure_account_exists
from ..services.dividend_csv_import_service import detect_new_dividends, parse_dividend_csv_content
from ..services.dividend_service import DividendService
from ..services.errors import StockNotFoundError

router = APIRouter()


@router.post("/", response_model=Dividend)
async def create_dividend(
    dividend: DividendCreate,
    current_user: Annotated[User, Depends(get_current_user)],
    db: AsyncSession = Depends(get_db_for_user),
):
    """配当情報を登録する"""
    dividend_service = DividendService(db)
    return await dividend_service.create_dividend(dividend, current_user.user_id)


@router.get("/", response_model=list[Dividend])
async def list_dividends(
    current_user: Annotated[User, Depends(get_current_user)],
    symbol: str | None = Query(None, description="シンボルでフィルタリング"),
    account_id: int | None = Query(None, description="口座IDでフィルタリング"),
    db: AsyncSession = Depends(get_db_for_user),
):
    """ユーザーの配当履歴を取得する（支払日降順）"""
    dividend_service = DividendService(db)
    return await dividend_service.list_dividends(current_user.user_id, symbol, account_id=account_id)


@router.get("/monthly", response_model=list[MonthlyDividend])
async def get_monthly_dividends(
    current_user: Annotated[User, Depends(get_current_user)],
    account_id: int | None = Query(None, description="口座IDでフィルタリング"),
    db: AsyncSession = Depends(get_db_for_user),
):
    """月次の配当金集計を取得する"""
    dividend_service = DividendService(db)
    return await dividend_service.get_monthly_dividends(current_user.user_id, account_id=account_id)


@router.get("/by-symbol", response_model=list[DividendBySymbol])
async def get_dividends_by_symbol(
    current_user: Annotated[User, Depends(get_current_user)],
    year: int | None = Query(None, ge=2000, le=2100),
    month: int | None = Query(None, ge=1, le=12),
    account_id: int | None = Query(None, description="口座IDでフィルタリング"),
    db: AsyncSession = Depends(get_db_for_user),
):
    """銘柄別の配当金集計を取得する（税・手数料控除後の純額、金額降順）"""
    if (year is None) != (month is None):
        raise HTTPException(status_code=422, detail="year and month must be specified together")
    dividend_service = DividendService(db)
    return await dividend_service.get_dividends_by_symbol(
        current_user.user_id, year, month, account_id=account_id
    )


@router.post("/import/preview", response_model=DividendImportPreviewResponse)
async def preview_dividend_csv_import(
    file: UploadFile,
    account_id: Annotated[int, Form()],
    current_user: Annotated[User, Depends(get_current_user)],
    db: AsyncSession = Depends(get_db_for_user),
):
    """配当金CSVをアップロードして指定口座の既存配当との差分プレビューを取得する"""
    await ensure_account_exists(db, current_user.user_id, account_id)

    MAX_FILE_SIZE = 1 * 1024 * 1024  # 1MB
    content = await file.read()
    if len(content) > MAX_FILE_SIZE:
        logger.error(
            "配当金CSVファイルサイズ超過 action=dividend_csv_preview user_id={} size={} max_size={}",
            current_user.user_id,
            len(content),
            MAX_FILE_SIZE,
        )
        raise HTTPException(status_code=400, detail="ファイルサイズが1MBを超えています")

    try:
        parsed_dividends, parse_errors = parse_dividend_csv_content(content)
        logger.info(
            "配当金CSVをパースしました action=dividend_csv_preview user_id={} account_id={} parsed_count={} error_count={}",
            current_user.user_id,
            account_id,
            len(parsed_dividends),
            len(parse_errors),
        )
    except ValueError as e:
        logger.error(
            "配当金CSVパースエラー action=dividend_csv_preview user_id={} error={}",
            current_user.user_id,
            str(e),
        )
        raise HTTPException(status_code=400, detail=str(e))

    dividend_service = DividendService(db)
    existing_dividends = await dividend_service.list_dividends(current_user.user_id, account_id=account_id)

    new_dividends = detect_new_dividends(parsed_dividends, existing_dividends)
    logger.info(
        "配当金CSV差分を検出しました action=dividend_csv_preview user_id={} account_id={} new_count={} existing_count={} csv_total_count={}",
        current_user.user_id,
        account_id,
        len(new_dividends),
        len(existing_dividends),
        len(parsed_dividends),
    )

    preview_list = [
        CsvDividendPreview(
            symbol=div.symbol,
            name=div.name,
            payment_date=div.payment_date,
            shares_owned=div.shares_owned,
            total_amount=div.total_amount,
        )
        for div in new_dividends
    ]

    return DividendImportPreviewResponse(
        new_dividends=preview_list,
        existing_count=len(existing_dividends),
        csv_total_count=len(parsed_dividends),
        skipped_count=len(parse_errors),
        errors=parse_errors,
    )


@router.post("/import/confirm", response_model=DividendImportConfirmResponse)
async def confirm_dividend_csv_import(
    request: DividendImportConfirmRequest,
    current_user: Annotated[User, Depends(get_current_user)],
    db: AsyncSession = Depends(get_db_for_user),
):
    """プレビューで確認した配当金を指定口座へ一括登録する（行単位SAVEPOINTで部分成功を安全に保証）"""
    await ensure_account_exists(db, current_user.user_id, request.account_id)

    dividend_service = DividendService(db)
    created_count = 0
    failed_count = 0
    errors: list[str] = []

    logger.info(
        "配当金CSV一括登録を開始します action=dividend_csv_confirm user_id={} account_id={} target_count={}",
        current_user.user_id,
        request.account_id,
        len(request.dividends),
    )

    for item in request.dividends:
        div_create = DividendCreate(account_id=request.account_id, **item.model_dump())
        try:
            async with db.begin_nested():
                await dividend_service.create_dividend(div_create, current_user.user_id)
            created_count += 1
        except StockNotFoundError:
            failed_count += 1
            errors.append(f"銘柄が見つかりません: {item.symbol}")
            logger.error(
                "配当金CSV登録失敗 action=dividend_csv_confirm user_id={} account_id={} symbol={} error=stock_not_found",
                current_user.user_id,
                request.account_id,
                item.symbol,
            )
        except Exception as e:
            failed_count += 1
            errors.append(f"登録失敗: {item.symbol} - {e!s}")
            logger.error(
                "配当金CSV登録失敗 action=dividend_csv_confirm user_id={} account_id={} symbol={} error={}",
                current_user.user_id,
                request.account_id,
                item.symbol,
                str(e),
            )

    logger.info(
        "配当金CSV一括登録が完了しました action=dividend_csv_confirm user_id={} account_id={} created_count={} failed_count={}",
        current_user.user_id,
        request.account_id,
        created_count,
        failed_count,
    )

    return DividendImportConfirmResponse(
        created_count=created_count, failed_count=failed_count, errors=errors
    )
