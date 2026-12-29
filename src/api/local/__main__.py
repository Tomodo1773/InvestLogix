"""鍵なしで画面・API・MCPを起動し、手元で確かめるためのコマンド。

- `python -m local dev`: 使い捨てのDBを作り、検証用データを入れて起動する。止めるとデータも消える
- `python -m local job recalc_holdings`: 起動中のDBに対して定時ジョブを実行する
- `python -m local verify`: PR前の一括検証
"""

import argparse
import contextlib
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import time
from datetime import timedelta
from pathlib import Path
from typing import Any

import httpx
import psycopg
from testcontainers.community.postgres import PostgresContainer

from local.environment import (
    API_ROOT,
    APP_ROLE,
    LOCAL_EMAIL,
    OWNER_ROLE,
    allow_app_login,
    as_role,
    blocked_requests,
    child_command,
    child_environment,
    create_owner_role,
    run_child,
)
from stock.utils.datetime import now_jst

WEB_ROOT = API_ROOT.parent / "web"
WORK_DIR = API_ROOT / ".local"
OUTBOX = WORK_DIR / "outbox.jsonl"
STATE = WORK_DIR / "environment.json"
DB_NAME = "investlogix"
WEB_PORT, API_PORT, MCP_PORT = 5180, 8010, 8011
WEB_URL, API_URL, MCP_URL = (f"http://127.0.0.1:{port}" for port in (WEB_PORT, API_PORT, MCP_PORT))
STARTUP_TIMEOUT_SECONDS = 60


def _pnpm(*args: str) -> list[str]:
    pnpm = shutil.which("pnpm")
    if pnpm is None:
        sys.exit("pnpm が見つかりません")
    return [pnpm, *args]


def _ensure_ports_are_free() -> None:
    """別のAPIが動いていると、検証用の取引をそちらへ書き込んでしまうため、先に確かめる。"""
    for port in (WEB_PORT, API_PORT, MCP_PORT):
        with socket.socket() as probe:
            if probe.connect_ex(("127.0.0.1", port)) == 0:
                sys.exit(f"ポート {port} が使用中です。起動中の検証環境などを止めてください")


def _run_child_or_exit(env: dict[str, str], *args: str) -> None:
    result = run_child(env, *args)
    if result.returncode != 0:
        sys.exit(f"{' '.join(args)} に失敗しました\n{result.stderr}")


def _create_database(postgres: PostgresContainer) -> dict[str, str]:
    base_url = postgres.get_connection_url(driver=None)
    create_owner_role(base_url)
    with psycopg.connect(base_url, autocommit=True) as conn:
        conn.execute(f"CREATE DATABASE {DB_NAME} OWNER {OWNER_ROLE}")
    _run_child_or_exit(child_environment(as_role(base_url, OWNER_ROLE, DB_NAME), OUTBOX), "migrate")
    allow_app_login(base_url)
    env = child_environment(as_role(base_url, APP_ROLE, DB_NAME), OUTBOX)
    _run_child_or_exit(env, "create-user", "local", LOCAL_EMAIL)
    _run_child_or_exit(
        env, "job", "reassign_account", "--user-id=1", "--create-account=長男:minor", "--apply"
    )
    return env


def _start(command: list[str], env: dict[str, str], cwd: Path) -> subprocess.Popen:
    # pnpmやwranglerは子プロセスを作る。まとめて止められるよう、別のプロセスグループにする
    return subprocess.Popen(command, env=env, cwd=cwd, start_new_session=True)


def _stop(servers: list[subprocess.Popen]) -> None:
    for server in servers:
        with contextlib.suppress(ProcessLookupError):
            os.killpg(server.pid, signal.SIGTERM)
    for server in servers:
        server.wait(timeout=10)


def _exit_once(*_: object) -> None:
    """終了の合図は重ねて届くことがある。片付けの途中で中断しないよう、2回目以降は無視する。"""
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    sys.exit(0)


def _start_api(env: dict[str, str]) -> list[subprocess.Popen]:
    return [
        _start(child_command("serve", app, str(port)), env, WORK_DIR)
        for app, port in (("stock.app:app", API_PORT), ("stock.mcp.app:app", MCP_PORT))
    ]


def _start_web(env: dict[str, str], *, built: bool) -> subprocess.Popen:
    if built:
        # .dev.vars があっても、--var で渡した宛先が優先される
        command = _pnpm("exec", "wrangler", "dev", "--ip=127.0.0.1", f"--port={WEB_PORT}")
        command += ["--var", f"API_ORIGIN:{API_URL}", "--var", f"MCP_ORIGIN:{MCP_URL}"]
    else:
        command = _pnpm("exec", "vite", "--host=127.0.0.1", f"--port={WEB_PORT}", "--strictPort")
    return _start(command, env | {"API_PROXY_TARGET": API_URL}, WEB_ROOT)


def _wait_until_ready(servers: list[subprocess.Popen], ports: tuple[int, ...]) -> None:
    deadline = time.monotonic() + STARTUP_TIMEOUT_SECONDS
    for port in ports:
        while True:
            if any(server.poll() is not None for server in servers):
                sys.exit("サーバーが起動中に終了しました")
            with socket.socket() as probe:
                if probe.connect_ex(("127.0.0.1", port)) == 0:
                    break
            if time.monotonic() > deadline:
                sys.exit(f"ポート {port} のサーバーが起動しませんでした")
            time.sleep(0.1)


def _seed() -> None:
    """保有・配当・NISA枠が画面に出るだけの取引を、本番と同じAPIから登録する。"""
    with httpx.Client(base_url=f"{API_URL}/api/v1", timeout=60, trust_env=False) as api:

        def call(method: str, path: str, body: dict[str, Any] | None = None) -> Any:
            response = api.request(method, path, json=body)
            response.raise_for_status()
            return response.json()

        if call("GET", "/users/me")["email"] != LOCAL_EMAIL:
            sys.exit("検証用ではないAPIが応答したため中止しました")

        parent, child = (account["account_id"] for account in call("GET", "/accounts/"))
        now = now_jst()
        for account_id, symbol, quantity, price, account_type, days_ago in (
            (parent, "8058", 100, 2000, "特定", 400),
            (child, "8058", 50, 2500, "ジュニアNISA", 380),
            (parent, "7203", 100, 1500, "NISA(成長投資枠)", 0),
            (parent, "AAPL", 10, 20000, "NISA(成長投資枠)", 300),
            (parent, "JP90C000H1T1", 5, 20000, "NISA(つみたて投資枠)", 0),
        ):
            traded_at = now - timedelta(days=days_ago)
            call(
                "POST",
                "/transactions/",
                {
                    "account_id": account_id,
                    "symbol": symbol,
                    "transaction_type": "buy",
                    "quantity": quantity,
                    "price": price,
                    "usd_price": price / 150 if symbol == "AAPL" else None,
                    "account_type": account_type,
                    "fee": 0,
                    "tax": 0,
                    "transaction_date": traded_at.isoformat(),
                },
            )
        for account_id, amount in ((parent, 5000), (child, 2500)):
            call(
                "POST",
                "/dividends/",
                {
                    "account_id": account_id,
                    "symbol": "8058",
                    "payment_date": (now - timedelta(days=60)).isoformat(),
                    "shares_owned": amount / 50,
                    "total_amount": amount,
                    "tax": 0,
                    "fee": 0,
                },
            )
        call("POST", "/portfolio/summary")

    if blocked := blocked_requests(OUTBOX):
        sys.exit(f"代替応答の無い通信がありました: {blocked}")


def dev(*, built: bool) -> None:
    _ensure_ports_are_free()
    WORK_DIR.mkdir(exist_ok=True)
    OUTBOX.unlink(missing_ok=True)
    if built:
        subprocess.run(_pnpm("build"), cwd=WEB_ROOT, check=True)

    servers: list[subprocess.Popen] = []
    with PostgresContainer("postgres:16-alpine") as postgres:
        try:
            env = _create_database(postgres)
            servers = _start_api(env)
            _wait_until_ready(servers, (API_PORT, MCP_PORT))
            _seed()
            # 画面は最後に開く。画面が応答した時点で、データもそろっている
            servers.append(_start_web(env, built=built))
            _wait_until_ready(servers, (WEB_PORT,))
            STATE.write_text(json.dumps(env), encoding="utf-8")
            print(f"起動しました: {WEB_URL} (API: {API_URL}/docs, MCP: {MCP_URL}/mcp)")
            print(f"外部へ送るはずだった内容: {OUTBOX}", flush=True)
            while all(server.poll() is None for server in servers):
                time.sleep(0.5)
            sys.exit("サーバーが終了したため、検証環境を止めました")
        finally:
            STATE.unlink(missing_ok=True)
            _stop(servers)


def job(name: str) -> None:
    if not STATE.exists():
        sys.exit("検証環境が起動していません。先に `python -m local dev` を実行してください")
    env = json.loads(STATE.read_text(encoding="utf-8"))
    sys.exit(subprocess.run(child_command("job", name), env=env, cwd=WORK_DIR, check=False).returncode)


def verify() -> None:
    python = [sys.executable, "-m"]
    steps = [
        ([*python, "ruff", "check"], API_ROOT),
        ([*python, "ruff", "format", "--check"], API_ROOT),
        (_pnpm("run", "ci"), WEB_ROOT),
        (_pnpm("typecheck"), WEB_ROOT),
        (_pnpm("knip"), WEB_ROOT),
        (_pnpm("test"), WEB_ROOT),
        ([*python, "pytest", "-n", "auto", "-q"], API_ROOT),
        (_pnpm("test:e2e"), WEB_ROOT),
    ]
    for command, cwd in steps:
        print(f"\n▶ {' '.join(command[1:])} ({cwd.name})", flush=True)
        if subprocess.run(command, cwd=cwd, check=False).returncode != 0:
            sys.exit(1)


def main() -> None:
    parser = argparse.ArgumentParser(prog="python -m local")
    commands = parser.add_subparsers(dest="command", required=True)
    dev_parser = commands.add_parser("dev", help="検証環境を起動する")
    dev_parser.add_argument("--built", action="store_true", help="ビルドした画面を本番と同じWorkerで配信する")
    job_parser = commands.add_parser("job", help="起動中の検証環境で定時ジョブを実行する")
    job_parser.add_argument("name", choices=["recalc_holdings", "update_and_notify"])
    commands.add_parser("verify", help="PR前の一括検証")
    args = parser.parse_args()

    match args.command:
        case "dev":
            # Ctrl+CでもPlaywrightからの停止でも、finallyでサーバーとコンテナを片付ける
            signal.signal(signal.SIGINT, _exit_once)
            signal.signal(signal.SIGTERM, _exit_once)
            dev(built=args.built)
        case "job":
            job(args.name)
        case "verify":
            verify()


if __name__ == "__main__":
    main()
