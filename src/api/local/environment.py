"""検証用のDBと、そこへつなぐ子プロセスの環境変数。dev:localと結合テストで共有する。"""

import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

import psycopg
from sqlalchemy.engine import URL, make_url

API_ROOT = Path(__file__).resolve().parents[1]
APP_ROLE = "app"
LOCAL_EMAIL = "local@example.com"
API_KEYS = ("JQUANTS_API_KEY", "ALPHAVANTAGE_API_KEY", "TIINGO_API_KEY", "OPENAI_API_KEY", "SLACK_BOT_TOKEN")


def create_app_role(admin_url: str) -> None:
    """RLSを迂回できないロールを作る。"""
    with psycopg.connect(admin_url, autocommit=True) as conn:
        conn.execute(f"CREATE ROLE {APP_ROLE} LOGIN PASSWORD '{APP_ROLE}' NOSUPERUSER NOBYPASSRLS")


def as_app_role(url: str, database: str) -> URL:
    return make_url(url).set(username=APP_ROLE, password=APP_ROLE, database=database)


def child_environment(database_url: URL, outbox: Path) -> dict[str, str]:
    """子プロセスに渡す環境変数。本番につながりうる設定はすべてここで上書きする。"""
    inherited = {key: value for key, value in os.environ.items() if not key.lower().endswith("_proxy")}
    host = database_url.host or ""
    return (
        inherited
        | {
            "PYTHONPATH": str(API_ROOT),
            "PYTHONUTF8": "1",
            "ENVIRONMENT": "development",
            "DB_USER": database_url.username or "",
            "DB_PASSWORD": database_url.password or "",
            "DB_HOST": host,
            "DB_PORT": str(database_url.port),
            "DB_NAME": database_url.database or "",
            "DATABASE_URL": database_url.set(drivername="postgresql+asyncpg").render_as_string(
                hide_password=False
            ),
            "CF_ACCESS_TEAM_DOMAIN": "",
            "CF_ACCESS_AUD": "",
            "DEV_AUTH_EMAIL": LOCAL_EMAIL,
            "LOCAL_OUTBOX": str(outbox),
        }
        | dict.fromkeys(API_KEYS, "local")
    )


def child_command(*args: str) -> list[str]:
    return [sys.executable, "-m", "local.child", *args]


def run_child(env: dict[str, str], *args: str) -> subprocess.CompletedProcess[str]:
    """子プロセスを最後まで動かす。cwdを変えるのは、手元の .env を読ませないため。"""
    return subprocess.run(
        child_command(*args),
        env=env,
        cwd=Path(env["LOCAL_OUTBOX"]).parent,
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
    )


def read_outbox(outbox: Path) -> list[dict[str, Any]]:
    if not outbox.exists():
        return []
    return [json.loads(line) for line in outbox.read_text(encoding="utf-8").splitlines()]


def blocked_requests(outbox: Path) -> list[str]:
    return [entry["to"] for entry in read_outbox(outbox) if entry["blocked"]]
