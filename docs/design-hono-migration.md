# バックエンド Hono（TypeScript / Node.js）移行設計書

> ステータス: v4（最終確定・Claude + Codex レビュー収束済み・実装準備完了）
> 関連 ADR: [ADR 0007](adr/0007-backend-hono-migration.md)

## 1. 目的とスコープ

### 目的
1. バックエンド（`src/api`）を Python / FastAPI から **TypeScript / Hono / Node.js / Drizzle ORM** へ刷新し、リポジトリ全体を **Node.js + pnpm + Biome + Vitest** の単一ツールチェーンへ完全統一する。
2. **Hono RPC + Zod + Drizzle** により、DB スキーマ〜API〜フロントエンド（`src/web`）の End-to-End 型検証を導入する。
3. 現行の **完全無料枠インフラ（Cloudflare Workers Static Assets + Cloudflare Access + Cloud Run / Jobs / Scheduler + Supabase PostgreSQL）** とデータ・認可境界（RLS）を維持したまま、**1 本の PR** で切り替える。

### スコープ内
- ルート pnpm workspace 化（`src/api`, `src/web` の既存パスは維持）
- `src/api` の全機能移植と旧 Python コードの撤去：
  - REST API 35 エンドポイント（`snake_case` JSON 契約・HTTP ステータスコード互換）
  - Cloudflare Access JWT 検証・ユーザー解決・トランザクション単位 RLS 設定
  - MCP サーバー（参照専用 5 ツール・Streamable HTTP stateless・ミドルウェア境界での認証強制）
  - バッチジョブ 3 本（`recalc-holdings`, `update-and-notify`, `reassign-account`）
  - オフライン検証環境（`dev` / `dev --built` / `job` / `verify`、ADR 0005 準拠・fail-closed）
- Drizzle スキーマ定義＋現行本番 PostgreSQL スキーマ（Alembic 25 本適用済み状態）のベースライン SQL＋軽量マイグレーション runner
- `src/web/src/lib/api/client.ts` の Hono RPC (`hc<AppType>`) 化と手書き型定義（`types.ts`）の削減
- コンテナ・CI/CD・インフラ・周辺設定ファイル・ドキュメントの更新

### スコープ外
- インフラ移行（Cloudflare Workers API 化、D1 化、Cloud SQL 化）
- Node メジャーバージョンのアップグレード（移行と無関係のため別 PR。ただし型ストリップ＋undici 要件を満たす **Node 22.19+** を使用）
- API レスポンスの `camelCase` 化や URL リデザイン
- OpenAPI / Swagger UI（`/docs`）の維持（廃止する）
- 新機能の追加（投信価格の `price_history` 化等は移行後に別 PR）

---

## 2. ターゲット技術スタック（単一ツールチェーン）

| 分類 | 現行（Python） | 移行後（TypeScript） | 備考 |
|---|---|---|---|
| パッケージ管理 | `uv`（API）+ `pnpm`（Web） | **pnpm workspaces（ルート統一）** | ロックファイル 1 本化、`sfw pnpm` と `minimumReleaseAge: 10080` を継承 |
| 実行ランタイム | Python 3.13 / uvicorn | **Node.js 22.19+（Web と同一）** | 標準型ストリップで `node src/server.ts` を直接実行（ビルド・tsx 不要） |
| Web フレームワーク | FastAPI | **Hono（`strict: false`）+ `@hono/node-server`** | Hono RPC による End-to-End 型共有 |
| バリデーション | Pydantic v2 / pydantic-settings | **Zod + `@hono/zod-validator`** | 数値クエリは `z.coerce.number()`、真偽値クエリは **`z.stringbool()`** 等を使用 |
| DB クライアント / ORM | SQLAlchemy 2 + asyncpg / psycopg | **Drizzle ORM + `postgres` (`postgres.js`)** | Drizzle は型安全クエリ専用。ループバック以外は `ssl: "require"` で暗号化 |
| マイグレーション | Alembic（25 本） | **手書き連番 SQL + 軽量 runner** | ベースラインは `pg_dump --schema-only` から整形（psql メタコマンド除去） |
| JWT 検証 | `pyjwt[crypto]` | **`jose`（`createRemoteJWKSet`）** | JWKS キャッシュは `jose` に委譲 |
| MCP サーバー | `mcp` Python SDK | **`@modelcontextprotocol/sdk`** | `WebStandardStreamableHTTPServerTransport`（stateless・毎リクエスト生成） |
| 外部 HTTP 通信 | `httpx` / `jquantsapi` | **標準 `fetch`**（OpenAI は公式 `openai` TS SDK） | すべて undici ベースの `fetch` に統一 |
| HTML パース（投信） | `beautifulsoup4` | **`node-html-parser`** | `toushin-lib.fwg.ne.jp` の 2 セレクタ抽出のみ |
| CSV パース / CP932 | `pandas` / Python `cp932` | **`csv-parse` + `TextDecoder`** | UTF-8 判定は **`{ fatal: true }` 必須**、失敗時 `"shift-jis"`（CP932 互換） |
| ロギング | `loguru` | **軽量自前 JSON ロガー** | Cloud Run 認識用の `severity` / `message` キーを出力 |
| テスト | `pytest` + `testcontainers` | **Vitest + `testcontainers`**（API・Web 統一） | Playwright E2E は既存そのまま |
| リンタ・フォーマッタ | Ruff + Biome | **Biome（ルート統一）+ `tsc --noEmit` + `knip`** | `src/web/biome.json` をルートへ昇格 |

---

## 3. モノレポ・ディレクトリ構成

既存パス（`src/api`, `src/web`）を維持し、リポジトリルートにワークスペース設定を置く。

```text
InvestLogix/
├── package.json                 # ルートスクリプト（local:dev / local:job / verify / check / test）
├── pnpm-workspace.yaml          # packages: ["src/api", "src/web"] + sfw/クールダウン設定
├── pnpm-lock.yaml               # 単一ロックファイル（src/web/pnpm-lock.yaml, src/web/pnpm-workspace.yaml は削除）
├── biome.json                   # API / Web 共通設定
├── infra/                       # OpenTofu（MCP 環境変数・Jobs 起動コマンドのみ更新）
└── src/
    ├── api/
    │   ├── package.json         # name: "@investlogix/api", exports: { "./rpc": "./src/app.ts" }
    │   ├── tsconfig.json        # NodeNext + erasableSyntaxOnly + verbatimModuleSyntax + allowImportingTsExtensions
    │   ├── vitest.config.ts     # globalSetup (testcontainers PG) + setupFiles (undici preload)
    │   ├── Dockerfile           # node:22-slim 単一ステージ（sfw・pnpm を明示導入、ビルド不要）
    │   ├── migrations/
    │   │   └── 0000_baseline.sql  # Alembic head 適用後の整形済みスキーマ + ROLE/GRANT/RLS
    │   ├── src/
    │   │   ├── config.ts        # Zod 環境変数一元管理（process.env 直接参照を Biome で禁止）
    │   │   ├── logger.ts        # Cloud Run 構造化 JSON ロガー（severity / message / action）
    │   │   ├── db/
    │   │   │   ├── index.ts     # postgres.js 接続・Drizzle 初期化・withUserTransaction()
    │   │   │   ├── schema.ts    # 全 11 テーブル（プロパティ名は DB と同じ snake_case）
    │   │   │   └── migrate.ts   # 連番 SQL マイグレーション runner（simple protocol 対応）
    │   │   ├── auth/
    │   │   │   ├── cloudflare-access.ts  # jose createRemoteJWKSet + jwtVerify
    │   │   │   ├── user-context.ts       # email → User 解決（REST/MCP 共通）
    │   │   │   └── middleware.ts         # Hono 認証ミドルウェア（トランザクションは持たない）
    │   │   ├── app.ts           # Hono REST API 本体（AppType を export）
    │   │   ├── server.ts        # Cloud Run エントリポイント（@hono/node-server, APP_TARGET=api|mcp）
    │   │   ├── mcp/
    │   │   │   ├── app.ts       # Hono + WebStandardStreamableHTTPServerTransport（毎リクエスト生成）
    │   │   │   └── tools.ts     # 参照系 5 ツール
    │   │   ├── routes/          # 9 ルーター（メソッドチェーン必須）
    │   │   ├── services/        # ドメインロジック・外部クライアント
    │   │   ├── jobs/
    │   │   │   ├── runner.ts    # finally で sql.end()、失敗時は process.exitCode = 1
    │   │   │   ├── recalc-holdings.ts
    │   │   │   ├── update-and-notify.ts
    │   │   │   └── reassign-account.ts
    │   │   ├── utils/
    │   │   │   ├── datetime.ts  # nowJst(), formatJstIso()
    │   │   │   └── cache.ts     # timedCache（為替・Tiingo キャッシュのみ）
    │   │   └── local/           # ADR 0005 オフライン検証環境
    │   │       ├── cli.ts       # dev / job / verify
    │   │       ├── child.ts     # ローカルDB強制チェック + migrate / create-user / serve / job
    │   │       ├── preload.ts   # undici MockAgent/dispatcher 差し替え（fail-closed）
    │   │       ├── fakes.ts     # 外部 API 代替応答
    │   │       └── environment.ts
    │   └── tests/
    └── web/
        ├── package.json         # devDependencies に "@investlogix/api": "workspace:*"
        ├── tsconfig.json        # allowImportingTsExtensions を追加して API の .ts 参照を許可
        └── src/lib/api/
            └── client.ts        # hc<AppType>("/") に差し替え（401時SWRクリア・共通エラー処理は維持）
```

### `pnpm-workspace.yaml` の設定引き継ぎ
- `minimumReleaseAge: 10080`、`trustLockfile: true`、`minimumReleaseAgeExclude`（既存 `vite`, `rolldown`, `@rolldown/*`）をルートへ昇格する。
- `allowBuilds`: 既存の `esbuild: false`, `workerd: false` に加え、`testcontainers` 系のネイティブ依存（`ssh2`, `cpu-features` 等）も明示管理する。

---

## 4. 重要コンポーネントの詳細設計

### 4.1 DB 接続・トランザクション・RLS（ADR 0006 継承）

- **接続設定（Supabase 接続条件・TLS）**:
  - `postgres`（`postgres.js`）を `max: 5`、`idle_timeout: 20` で初期化する。
  - 現行 `infra/variables.tf` の既定ポートは `5432`（Supabase Session Pooler / 直接接続）。本番の実接続ポートが `6543`（Transaction Pooler）か `5432` かに関わらず動くよう **`prepare: false`** を固定する。
  - TLS は本番環境（ループバック以外）で暗号化を有効にする（現行 `asyncpg` と同等の `ssl: "require"`。CA 証明書検証まで厳格化する場合は別途 Supabase ルート CA 同梱を検討）。
- **トランザクション境界（Hono ミドルウェアで囲まない！）**:
  - **重要**: Hono の `await next()` は下流ハンドラの例外を捕捉して `app.onError()` へ渡すため再送出しない。認証ミドルウェア内で `db.transaction()` を囲むと、売却数量不足（400）等の業務エラーでもロールバックされず部分コミットが起きる。
  - 認証ミドルウェアは JWT 検証と `user_id` 解決までを担当し、**トランザクションは各サービス／ルート内の `withUserTransaction(userId, async (tx) => { ... })`（単一接続の先頭で `SELECT set_config('app.current_user_id', $1, true)` を実行）で閉じる**。
  - 例外送出時に `INSERT` 等が確実にロールバックされることを、結合テスト（売却数量不足後の DB 状態検証等）で必ず確認する。
  - `update-and-notify` は現行と同じく、保有更新・履歴保存・週間騰落率計算を 1 つ目のトランザクションでコミットして接続を手放してから OpenAI `web_search`（最大 300 秒）を実行し、Slack 送信用のユーザー参照は短い別トランザクションで行う。
- **ジョブ終了処理**: `jobs/runner.ts` は `finally` で必ず `await sql.end()` を呼び、失敗時は `process.exitCode = 1` を設定して自然終了させる。
- **PostgreSQL 固有の型マッピング規約**:
  - **日時（JST `+09:00` ＆ 6 桁マイクロ秒精度）**: Drizzle の `customType`（`jstTimestamp`、`toJstIso` で 6 桁マイクロ秒＋`+09:00` へ整形）に集約する（Supabase Pooler の起動時パラメータ非転送リスクを回避し、各ルートでの呼び忘れも防ぐ）。
  - **DATE 列**: `transactions.settlement_date` と `price_history.date` は必ず `date("...", { mode: "string" })` とし、コンテナ TZ（UTC）での日付ズレを防ぐ。
  - **BigInteger / SQL 集計**: `price_history.volume` は `bigint("volume", { mode: "number" })` とする。`postgres.js` は `int8` や `count(*)` / `sum()` を文字列で返すため、集計クエリでは `::int` / `::double precision` キャストまたは明示的 `Number(...)` 変換を徹底する。
  - **snake_case ＆ 余分な列の排除**: `schema.ts` のプロパティ名は DB 列と同じ `snake_case` に揃える。レスポンスは明示的に `select` した列（または DTO マッパー）から組み立て、`user_id` 等の意図しない露出を防ぐ。

### 4.2 マイグレーション設計（生 SQL + 軽量 runner）

1. **ベースライン SQL の作成（`src/api/migrations/0000_baseline.sql`）**
   - 空の Postgres 16 コンテナへ現行 Alembic（25 本）を `alembic upgrade head` した状態から、`pg_dump --schema-only --no-owner`（`--no-privileges` は付けず `GRANT` を自動出力させる）で SQL をダンプし、以下を整形する：
     - `alembic_version` テーブル定義を除外
     - PG16 の `pg_dump` が出力する psql 専用メタコマンド（`\restrict`, `\unrestrict` 等）を除去
     - ロール作成（現行 Alembic と同じ `DO $$ BEGIN IF NOT EXISTS (...) THEN CREATE ROLE investlogix_app NOLOGIN; END IF; END $$;` ブロック）を先頭に配置
   - `src/db/schema.ts` は全 11 テーブルを現行 `models.py` から直接定義する（DB とのズレは実 DB に対する結合テスト・RLS テストで検出）。
2. **軽量 runner（`src/db/migrate.ts`）**
   - `schema_migrations(filename TEXT PRIMARY KEY, applied_at TIMESTAMPTZ DEFAULT now())` テーブルを作成し、`migrations/*.sql` をファイル名昇順で未適用分だけ実行する。
   - **複文 SQL の実行**: `postgres.js` のデフォルト（extended protocol）は複数文を含む SQL を 1 回で流せないため、**simple protocol（`sql.file(path)` または `sql.unsafe(content).simple()`）** を使用する。
   - マイグレーション実行は管理者（`postgres` ロール）で行い、Cloud Run コンテナ起動時には実行しない。
3. **本番 Supabase への引継ぎ（切替後に 1 回のみ）**
   - 本番テーブル構造は一切変更しない。管理者（`postgres` ロール・直接接続 5432）で `node src/db/migrate.ts --baseline` を実行し、`alembic_version` が最新版（`c7d8e9f0a1b2`）であることを検証したうえで `schema_migrations` に `0000_baseline.sql` を記録する（安定稼働後に旧 `alembic_version` を削除）。

### 4.3 Hono RPC・型検証・互換性規約

1. **RPC 型参照と tsconfig 整合**:
   - `src/web/package.json` の `devDependencies` に `"@investlogix/api": "workspace:*"` を追加する。
   - `src/api/package.json` の `exports["./rpc"]` は `./src/app.ts` を指し、`src/web` からは `import type { AppType } from "@investlogix/api/rpc"` のみを使う。
   - `src/api/tsconfig.json` は `module: "NodeNext"`, `moduleResolution: "NodeNext"`, `erasableSyntaxOnly: true`, `verbatimModuleSyntax: true`, `allowImportingTsExtensions: true` とし、`src/web/tsconfig.json` にも `allowImportingTsExtensions: true` を追加して API の `.ts` ソース参照を両立させる（最初の縦スパイクで RPC 1 本の疎通・型チェックを即検証する）。
   - ※35 ルート統合時に型深度エラーが出た場合のみ、ルーター型を分割して対処する（YAGNI）。
2. **メソッドチェーン規約 & 末尾スラッシュ**:
   - 各ルーターは `new Hono<AppEnv>({ strict: false }).get(...).post(...)` のチェーン形式で記述し、戻り値型から `export type AppType = typeof routes` を公開する。
   - ルート定義は **末尾スラッシュなし** に統一し、`new Hono({ strict: false })` でスラッシュ有無の両方を受け付ける。
3. **エラーハンドリング・401 処理・バリデーション**:
   - Hono RPC は `app.onError()` のエラーレスポンス型を自動推論しないため、`src/web/src/lib/api/client.ts` では現行の **共通エラーレスポンス処理（`{ detail: string }`）および 401 時の SWR キャッシュクリア（`mutate(SWR_KEYS.me, undefined, { revalidate: false })`）** をそのまま維持する。
   - ドメイン例外は現行と同じステータス（400 / 401 / 403 / 404 / 409）＋ `{ detail: string }`、バリデーション失敗は **HTTP 422** ＋ `{ detail: string }` に統一する。
   - クエリパラメータの型変換について、**`z.coerce.boolean()` は `"false"` を `true` に変換する罠があるため使用禁止**。`include_unrealized_pl` 等の真偽値クエリは **`z.stringbool()`**（Zod v4）または明示パーサを使用する。

### 4.4 認証・認可・MCP（ADR 0004 継承）

- **JWT 検証**: `jose` の `createRemoteJWKSet(new URL(\`https://${teamDomain}/cdn-cgi/access/certs\`))` + `jwtVerify` を使用（`algorithms: ["RS256"]`, `issuer`, `audience`, `exp`, `email` 必須）。
- **本番起動ガード**: `ENVIRONMENT === "production"` で `DEV_AUTH_EMAIL` が設定されている場合、または `CF_ACCESS_TEAM_DOMAIN` / `CF_ACCESS_AUD` が未設定の場合は起動時に即終了する。
- **MCP**:
  - `app.use("/mcp", accessAuthMiddleware)` を境界に掛け、`initialize` / `tools/list` を含め未認証リクエストを 401 で遮断する。
  - stateless モードの仕様に従い、**リクエストごとに `McpServer` と `WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })` を新規生成** する。
  - 5 ツール（`list_holdings`, `get_holding`, `list_transactions`, `list_dividends`, `get_price_history`）の返却フォーマット（`structuredContent` / `text`）を `tests/mcp/mcp-server.test.ts` で明示固定する。

### 4.5 Python 固有依存の移植マッピング

| 現行モジュール | 移行後の実装 |
|---|---|
| `csv_utils.py`, `csv_import_service.py`, `dividend_csv_import_service.py` | **`new TextDecoder("utf-8", { fatal: true })`** で UTF-8 厳格判定 → 失敗時に `new TextDecoder("shift-jis")`（CP932 互換）へフォールバック。`String.prototype.normalize("NFKC")` + `csv-parse`。既存の CP932 SBI サンプル 2 本を必ず単体テストで検証する |
| `price_history_service.py`（週足・月足集計） | 月曜始まり週キー／月初キーで `first/max/min/last/sum` を集計する純関数 |
| `jquants_service.py` | V2 REST API（`x-api-key`）を標準 `fetch` で直叩き |
| `investment_trust_service.py` | 標準 `fetch`（MUFG 公式 API 優先）＋フォールバック時は `node-html-parser` で 2 セレクタ抽出 |
| `classification_service.py`, `change_reason_service.py` | 公式 `openai` TS SDK（`responses.create`, `gpt-5.4`, `reasoning: { effort: "medium" }`, `tools: [{ type: "web_search" }]`, timeout 300s） |
| `position_calculator.py` | 純 TS 関数へ 1:1 移植（`QUANTITY_EPSILON = 1e-9`、同日買付→売却優先ソート、移動平均リプレイ） |

### 4.6 テスト・オフライン検証環境（ADR 0005 継承・二層 RLS ＆ fail-closed）

- **ADR 0005 のテスト二層構成を厳守**:
  - **通常 API テスト**: RLS を迂回する管理ロール（`owner`）で接続し、アプリ側の `WHERE user_id` 絞り込み漏れを確実に検出できるようにする（全件 RLS 有効にすると漏れが隠れる）。
  - **RLS 専用テスト＆ジョブ結合テスト**: 権限を落とした `investlogix_app` ロールで接続し、2 ユーザー間のデータ分離・全 `user_id` テーブルへのポリシー存在・`users` 更新制限を検証する。
- **fail-closed 外部通信遮断（`undici` 明示依存）**:
  - `undici` を明示的に `devDependencies` へ追加し（8 系は Node 22.19+ 要求）、`src/api/src/local/preload.ts` で `setGlobalDispatcher`（`MockAgent` + `disableNetConnect()` 相当）を適用する。
  - ローカル起動時は `node --import ./src/local/preload.ts ...`、テスト時は Vitest `setupFiles` で **同じモジュールを共用** する。本番コード側にはテスト用分岐を一切置かない。
  - 現行 `src/api/local/child.py` / `environment.py` の安全策（**DB 接続先がループバックであることの事前強制・本番秘密情報の環境変数上書き・`src/api/.local/outbox.jsonl` の `blocked: true` 事後検査**）をすべて引き継ぐ。
- **Playwright E2E**:
  - `src/web/playwright.config.ts` は `cwd: "../api"` を維持し、ラッパーを挟まず **`node src/local/cli.ts dev --built`** を直接起動する。
  - Windows 環境では Playwright の `gracefulShutdown` が無視される点と、既存 E2E からの `../api/.local/outbox.jsonl` 参照を踏まえ、終了後に子プロセス・Docker コンテナが残留しないことを Windows 実機で確認する。

---

## 5. コンテナ・CI/CD・インフラ・周辺ファイルの更新対象

### 5.1 Dockerfile（単一ステージ・ビルド不要）
- ベースイメージ: `node:22-slim`（`22.19+` をピン留め）
- 現行 `src/api/Dockerfile` と同じく、`sfw`（Socket Firewall）と `pnpm`（`corepack` または明示インストール）をコンテナ内へ明示導入する。
- リポジトリルートをビルドコンテキストとし、`pnpm-workspace.yaml`, `pnpm-lock.yaml`, `package.json`, `src/api/package.json` をコピー → `sfw pnpm install --frozen-lockfile --filter @investlogix/api... --prod` → `src/api/src/` をコピー。
- デフォルト起動: `CMD ["node", "src/api/src/server.ts"]`（`APP_TARGET=mcp` で MCP、それ以外で REST API を `PORT` 起動）。

### 5.2 OpenTofu（`infra/`）
- `infra/cloud_run_mcp.tf`: `APP_MODULE` → `APP_TARGET = "mcp"`
- `infra/cloud_run_jobs.tf`: `command = ["node"]`, `args = [each.value]`
- `infra/locals.tf`: `jobs` マップを `"src/api/src/jobs/recalc-holdings.ts"` / `"src/api/src/jobs/update-and-notify.ts"` へ更新

### 5.3 CI/CD・リポジトリ周辺ファイル
- `.github/workflows/ci.yml`:
  - `setup-python`/`setup-uv` を撤去し `setup-node`（22.19+）+ `pnpm/action-setup` + `socketdev/action` へ統一（`check` / `test` / `e2e` / `build` の 4 ジョブ構成）。
  - 本番 `src/api/Dockerfile` のビルド＆起動スモークチェックも PR CI に含める。
- `.github/workflows/api-cd.yml`: `paths` に `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `src/api/**`, `.github/workflows/api-cd.yml` を指定。リポジトリルートで `docker build -f src/api/Dockerfile -t "$IMAGE" .` を実行。
- `.github/workflows/web-cd.yml`: `package_json_file`・`cache-dependency-path`・`paths` をルートの `package.json` / `pnpm-lock.yaml` へ更新。
- `.github/dependabot.yml`: `uv`（Python）を削除し、`npm` の `directory` を `/` に統合。
- `.github/workflows/codeql.yml`: 解析言語から `python` を削除。
- その他撤去・更新対象：
  - `.pre-commit-config.yaml`（Ruff フックを撤去し Biome へ統一）
  - `src/docker-compose.yaml`, `src/api/dockerfile.dev`
  - `src/web/pnpm-lock.yaml`, `src/web/pnpm-workspace.yaml`（ルートへ統合して削除）
  - `.agents/skills/` & `.claude/skills/`（`add-python-package` 削除、`add-npm-package` をモノレポ対応へ更新）、`.claude/agents/api-test-runner.md`、`src/api/docs/testing-guide.md`
  - `AGENTS.md`, `CLAUDE.md`, `README.md`, `infra/README.md`

---

## 6. 実装ステップと本番切替（1 PR 完結）

フィーチャーブランチ上で論理単位ごとにコミットを積み、**1 本の PR** で完結させる。

### ブランチ上の作業順序
1. **Commit 1（縦スパイク — 最優先で基盤成立を検証）**:
   - ルート `pnpm-workspace.yaml` / `biome.json` / `package.json` 整備
   - `migrations/0000_baseline.sql` 作成＋`migrate.ts` による空 PG16 復元確認
   - `withUserTransaction` の RLS 動作と**業務例外時のロールバック**を実 DB で確認
   - `GET /api/v1/users/me` の 1 エンドポイントで `src/web` からの Hono RPC（`hc<AppType>`）型検査＆Vite ビルドを確認
   - `src/api/Dockerfile` の本番イメージビルド＆起動確認
2. **Commit 2（認証・コアサービス・純関数）**:
   - `cloudflare-access.ts`, `user-context.ts`, `position-calculator.ts`, `datetime.ts`, 外部 API クライアント・CSV パーサ群（SBI CP932 サンプル 2 本のテスト必須）
3. **Commit 3（REST API・MCP・ジョブ全移植）**:
   - 全 9 ルーター（35 エンドポイント）＋ `AppType`、MCP 5 ツール、ジョブ 3 本＋Vitest テスト（通常テスト＝管理ロール、RLS/ジョブ結合テスト＝`investlogix_app` ロール）
4. **Commit 4（オフライン検証・Web Hono RPC・E2E・Python 撤去前の仕上げ検証）**:
   - `src/api/src/local/` 実装、`src/web/src/lib/api/client.ts` を `hc<AppType>("/")` へ全面差し替え
   - 既存 Playwright E2E（Windows での子プロセス・コンテナ後片付け含む）と `pnpm verify` 全件パス
   - **Python 撤去前の仕上げ検証（テスト・ガードレールの緩み防止）**:
     1. **同一 DB レスポンス diff**: 検証用 DB（`local dev` シード＋SBI CP932 CSV 取り込み後）に対して旧 Python API と新 Hono API（＋MCP 5 ツール）の両方を叩き、レスポンス JSON を機械 diff して互換性を確認
     2. **旧テスト網羅突合**: 現行 `src/api/tests/` のテストケース・異常系（400/401/403/404/409/422・移動平均・CP932 CSV・株式分割・RLS・MCP）が新テストから削られていないことを確認
     3. **わざと壊して落ちるか抜き打ち 3 点（ADR 0005 流）**: `WHERE user_id` 削除で通常テスト失敗 / RLS ポリシー削除で RLS テスト失敗 / 未登録 URL 通信で `outbox.jsonl` の `blocked: true` 検出失敗を確認
5. **Commit 5（CI/CD・インフラ・ドキュメント・Python 撤去）**:
   - `ci.yml`, `api-cd.yml`, `web-cd.yml`, `dependabot.yml`, `codeql.yml`, `.pre-commit-config.yaml`, `infra/`, ドキュメント更新
   - 旧 Python コード（`src/api/stock/`, `src/api/alembic/`, `src/api/local/`, `src/api/tests/`, `pyproject.toml`, `uv.lock`）削除

### 本番切替手順（認可境界を壊さない同時更新）
`infra/` は `image` が `ignore_changes` のため、**PR マージ（`api-cd`）だけ先行させると MCP サービスが `APP_TARGET` 未設定＝REST API として MCP 用 AUD で起動し、認可境界が一時的に崩壊する**。必ずサービス・ジョブごとに「イメージ＋起動設定」を同時に切り替える。

1. 朝 7 時台（日次・週次ジョブ実行時間帯）を避け、PR の CI 全グリーンを確認する。
2. 新イメージをビルドして Artifact Registry へ push する（`docker build -f src/api/Dockerfile -t "$IMAGE" .` → `docker push "$IMAGE"`）。
3. Cloud Run をサービス・ジョブ単位で **イメージ＋起動設定を同時更新** する：
   - API: `gcloud run deploy "$SERVICE" --image="$IMAGE" --region="$REGION"`
   - MCP: `gcloud run deploy "$MCP_SERVICE" --image="$IMAGE" --remove-env-vars=APP_MODULE --update-env-vars=APP_TARGET=mcp --region="$REGION"`
   - Jobs（2 本）: `gcloud run jobs update "$job" --image="$IMAGE" --command=node --args="src/api/src/jobs/<job>.ts" --region="$REGION"`
4. `infra/` で `tofu plan`（実環境との差分ゼロを確認）→ `tofu apply` → PR を `main` へマージする。
5. スモークテスト：ブラウザ（ダッシュボード・チャート・詳細画面・CSV プレビュー）、MCP（`list_holdings` / `get_price_history`）、Cloud Run Jobs の `recalc-holdings` 手動実行を確認。
6. 管理者（`postgres` ロール）で Supabase 本番 DB に `node src/db/migrate.ts --baseline` を 1 回だけ実行し、`alembic_version` の版を検証したうえで `0000_baseline.sql` を適用済みとして記録する（安定稼働後に `alembic_version` を削除）。
7. **ロールバック**: DB スキーマは不変のため、問題発生時はステップ 3 の逆順で直前の Python イメージ SHA・`APP_MODULE=stock.mcp.app:app`・`--command=python --args=-m,stock.jobs.<job>` を同時に戻し、`infra/` と PR をリバートする。
