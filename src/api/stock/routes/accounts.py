from typing import Annotated

from fastapi import APIRouter, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession

from ..auth import get_current_user, get_db_for_user
from ..schemas import Account, AccountNisaSummary, User
from ..services import account_service

router = APIRouter()


@router.get("/", response_model=list[Account])
async def list_accounts(
    current_user: Annotated[User, Depends(get_current_user)],
    db: AsyncSession = Depends(get_db_for_user),
):
    """ユーザーの証券口座一覧を取得する（作成順）"""
    return await account_service.list_accounts(db, current_user.user_id)


@router.get("/nisa-summary", response_model=list[AccountNisaSummary])
async def get_nisa_summary(
    current_user: Annotated[User, Depends(get_current_user)],
    year: int | None = Query(None, ge=2000, le=2100, description="集計対象年（未指定時は当年）"),
    db: AsyncSession = Depends(get_db_for_user),
):
    """口座ごとの年間NISA投資枠利用状況を取得する（受渡年基準）"""
    return await account_service.get_nisa_summary(db, current_user.user_id, year=year)
