# テストガイド（バックエンド）

AI がテストコードを実装するときに読む最小限のガイド。何をどこまでテストするかの方針はリポジトリルートの `AGENTS.md`「テスト方針」を参照。ここにはバックエンド固有の実装情報だけを書く。

## テスト環境

- pytest + testcontainers（PostgreSQL）
- 各テストは独立したデータベースで実行され、`db_session` フィクスチャはテスト終了後に自動ロールバックされる
- 実行は api-test-runner サブエージェント推奨（直接実行する場合は `src/api` で `uv run pytest`）

- DBは `alembic upgrade head` で作る。モデルだけを変えてマイグレーションを作らないと、全テストが失敗する
- 通常のテストは管理ロールで接続し、RLSを迂回する（`user_id` の絞り込み漏れをRLSに隠させないため）。RLSを確かめるときだけ `rls_engine` を使う。本番のアプリと同じ `investlogix_app` でつながる
- `tests/integration/` は、ジョブを本番と同じコマンドで子プロセスとして動かし、保存と通知の内容を確かめる。外部APIは `local/fakes.py` が代替する

## テストの書き方

- テストデータの作成は原則 API エンドポイント経由で行う（DB に直接挿入しない）。実際のビジネスロジック（保有株の自動更新など）が動作することを保証するため
  - 取引: `create_transaction` フィクスチャ
  - 配当: `create_dividend` フィクスチャ
- `conftest.py` の共通フィクスチャを使う。複数テストで再利用するセットアップは `conftest.py` に追加する

### 認証

- 一般ユーザー: `auth_user` フィクスチャ / 管理者: `auth_admin_user` フィクスチャ
- フィクスチャを引数で受け取るだけで認証済みになる（ヘッダー指定は不要）
- 差し替えるのは Cloudflare Access の JWT 検証（`get_access_identity`）だけ。外部 ID からアプリ内ユーザーへの解決は本番と同じ経路を通る
- どのフィクスチャも受け取らなければ未認証になり、認証必須の確認に使える（`tests/auth/test_auth.py`）
- JWT の署名・issuer・audience・有効期限の検証そのものは `tests/auth/test_access_token.py` で確認する

### HTTP クライアント

- 非同期テスト: `client`（AsyncClient）/ 同期テスト: `sync_client`（TestClient）

### セットアップ済みデータのフィクスチャ

| フィクスチャ | 内容 |
|-------------|------|
| `setup_japanese_stock_data` | 8058 を 100株、3000円で買付 |
| `setup_us_stock_data` | AAPL を 10株、36054円で買付 |
| `setup_dividend_data` | 日本株・米国株の配当データ |
| `setup_portfolio_test_data` | 上記すべて（日本株・米国株・配当） |

### 外部 API のモック

- `mock_external_apis` フィクスチャが全テストに自動適用（autouse）。AlphaVantage / J-Quants / Yahoo Finance が対象
- 株価は初回と 2回目以降で異なる値を返す
  - 日本株: 1回目 3000.0円、2回目以降 3100.0円
  - 米国株: 1回目 36000.0円、2回目以降 37500.0円（円換算済み）

## テストを書かない対象

- 外部 API を実際に呼び出すテスト（すべてモック化されているため不要）
