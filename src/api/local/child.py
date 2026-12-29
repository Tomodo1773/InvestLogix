"""代替応答を入れてから、本番と同じ入口を起動する子プロセス。

直接は使わず、local/environment.py が接続先などの環境変数を渡して起動する。
"""

import asyncio
import os
import runpy
import sys
from pathlib import Path

import uvicorn
from alembic.config import Config
from sqlalchemy.engine import make_url

from alembic import command
from local import fakes
from stock.database import session_scope, settings
from stock.schemas import UserBase
from stock.services.user_service import UserService

API_ROOT = Path(__file__).resolve().parents[1]


def _ensure_local_database() -> None:
    """alembicはDB_*、アプリはDATABASE_URLを見るため、両方がローカルであることを確かめる。"""
    for host in (settings.DB_HOST, make_url(settings.SQLALCHEMY_DATABASE_URL).host):
        if host not in fakes.LOOPBACK_HOSTS:
            sys.exit("検証環境の接続先がローカルのDBではないため中止しました")


def _migrate() -> None:
    config = Config(str(API_ROOT / "alembic.ini"))
    config.set_main_option("script_location", str(API_ROOT / "alembic"))
    command.upgrade(config, "head")


async def _create_user(username: str, email: str) -> None:
    async with session_scope() as db:
        user = await UserService(db).create_user(UserBase(username=username, email=email), is_admin=True)
        user.slack_user_id = f"U_{username.upper()}"


def main(action: str, *args: str) -> None:
    _ensure_local_database()
    fakes.install(Path(os.environ["LOCAL_OUTBOX"]))
    match action:
        case "migrate":
            _migrate()
        case "create-user":
            asyncio.run(_create_user(*args))
        case "serve":
            uvicorn.run(args[0], host="127.0.0.1", port=int(args[1]), log_level="warning")
        case "job":
            module = f"stock.jobs.{args[0]}"
            sys.argv = [module, *args[1:]]
            runpy.run_module(module, run_name="__main__", alter_sys=True)
        case _:
            sys.exit(f"未知の操作です: {action}")


if __name__ == "__main__":
    main(*sys.argv[1:])
