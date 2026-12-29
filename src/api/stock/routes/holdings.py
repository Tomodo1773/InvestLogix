from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy.ext.asyncio import AsyncSession

from ..auth import get_current_user, get_db_for_user
from ..models import User
from ..schemas import Holding, HoldingNoteUpdate
from ..services import holding_service

router = APIRouter()


@router.post("/{symbol}/recalculate", response_model=Holding)
async def recalculate_holding_pl(
    symbol: str, current_user: User = Depends(get_current_user), db: AsyncSession = Depends(get_db_for_user)
):
    """
    保有株の損益を再計算します。

    Args:
        symbol (str): 銘柄コード
        current_user (User): 認証済みユーザー
        db (AsyncSession): データベースセッション

    Returns:
        Holding: 更新された保有情報
    """
    holding = await holding_service.rebuild_position(
        db, current_user.user_id, symbol, fallback_to_external=True
    )
    if not holding:
        raise HTTPException(status_code=404, detail=f"Symbol {symbol} not found in user's holdings")
    return holding


@router.put("/{symbol}/note", response_model=Holding)
async def update_holding_note(
    symbol: str,
    payload: HoldingNoteUpdate,
    current_user: Annotated[User, Depends(get_current_user)],
    db: AsyncSession = Depends(get_db_for_user),
):
    """
    保有銘柄のメモ（投資意図）を更新します。

    Args:
        symbol (str): 銘柄コード
        payload (HoldingNoteUpdate): メモ本文（最大2000文字、Noneでクリア）

    Returns:
        Holding: 更新された保有情報
    """
    holding = await holding_service.update_holding_note(db, current_user.user_id, symbol, payload.note)
    if not holding:
        raise HTTPException(status_code=404, detail=f"Symbol {symbol} not found in user's holdings")
    return holding


@router.get("/", response_model=list[Holding])
async def list_holdings(
    current_user: Annotated[User, Depends(get_current_user)],
    db: AsyncSession = Depends(get_db_for_user),
    symbol: str | None = Query(None, description="フィルタリングする銘柄コード"),
    account_id: int | None = Query(None, description="フィルタリングする口座ID（未指定時は全口座合算）"),
):
    """
    ユーザーの保有銘柄一覧を取得する
    - symbol: 特定の銘柄コードでフィルタリングする場合に指定（オプション）
    - account_id: 特定の口座でフィルタリングする場合に指定（未指定時は全口座合算）
    - 成功時: 保有銘柄情報のリストを返却
    """
    return await holding_service.list_holdings(db, current_user.user_id, symbol, account_id=account_id)


@router.post("/recalculate-all", response_model=list[Holding])
async def recalculate_all_holdings_pl(
    current_user: Annotated[User, Depends(get_current_user)], db: AsyncSession = Depends(get_db_for_user)
):
    """
    保有する全銘柄の損益を一括で再計算します。
    各銘柄の更新は非同期で並行処理されます。

    Args:
        current_user (User): 認証済みユーザー
        db (AsyncSession): データベースセッション

    Returns:
        List[Holding]: 更新された保有情報のリスト
    """
    holdings, _ = await holding_service.update_all_holdings_pl(db, current_user.user_id)
    return holdings
