# ADR 0007: バックエンドを Hono（TypeScript / Node.js）へ刷新し、インフラは現行構成を維持する

- ステータス: Accepted（v4: Claude + Codex レビュー収束済み）
- 日付: 2026-12-30
- 関連設計書: [`docs/design-hono-migration.md`](../design-hono-migration.md)

## 背景

InvestLogix は現在、フロントエンド（`src/web`: React / TypeScript / Vite / pnpm / Biome / Vitest）とバックエンド（`src/api`: Python 3.13 / FastAPI / SQLAlchemy / uv / Ruff / pytest / Alembic）の 2 言語・2 ツールチェーンで運用している。

この構成には次の課題がある。

1. **フロントエンド〜バックエンド間の型契約が手動同期になっている**
   - `src/web/src/lib/api/types.ts` と `client.ts` を手書きしており、API 側の変更がフロントの型チェックで検出されない（ADR 0005 の動機の一部でもある）。
2. **開発・CI ツールチェーンが二重化している**
   - Python と TypeScript の両方のランタイム・パッケージ管理・リンタ・テスト基盤を維持する必要があり、設定と認知負荷が 2 倍になっている。

一方で、AI による移植コストが下がったことで、バックエンドを TypeScript へ全面刷新する選択肢が現実的になった。あわせて「インフラごと Cloudflare（Workers + D1 + Workflows）や GCP（Cloud SQL）へ集約すべきか」および「実行ランタイムに Bun を使うべきか」も検証した。

## 決定

**インフラ構成（Cloudflare Workers Static Assets + Cloudflare Access + Google Cloud Run / Jobs / Scheduler + Supabase PostgreSQL）は現行の無料枠構成を維持したまま、バックエンド（REST API / MCP / バッチジョブ / ローカル検証環境）を TypeScript + Hono（実行ランタイム: Node.js）へ刷新する。**

- **言語・ランタイム・モノレポ**: ルートに `pnpm-workspace.yaml` を置き、`src/api` と `src/web` を pnpm workspace で統合する（既存パス維持・ロックファイル 1 本・Socket Firewall `sfw pnpm` と `minimumReleaseAge` を維持）。実行ランタイムは `src/web` と同じ **Node.js（型ストリップ対応の 22.19+）** に完全統一し、`node src/server.ts` を直接実行する（バンドラ・ビルド段不要）
- **Web フレームワーク・型検証**: **Hono（`strict: false`・末尾スラッシュなし統一）+ `@hono/node-server` + `@hono/zod-validator` + Hono RPC (`hc<AppType>`)** を採用し、DB スキーマ〜API〜フロントエンドを TypeScript で一気通貫に型検証する。`src/web` は `@investlogix/api` の `src/app.ts` を `import type` で直接参照する。ローカルの OpenAPI / Swagger UI（`/docs`）は廃止する
- **DB 層とマイグレーション**: **Drizzle ORM（型安全クエリ専用）+ `postgres`（`postgres.js`）** を採用し、既存の Supabase PostgreSQL（テーブル・データ・RLS・`investlogix_app` ロール・`pg_advisory_xact_lock`）をそのまま利用する。トランザクションは Hono ミドルウェアではなく各サービス/ルート境界で閉じる。マイグレーションは現行 Alembic（25 本）適用後の `pg_dump --schema-only`（psql メタコマンド除去・`DO` ブロックでのロール作成付き）をベースライン SQL 1 本とし、以後は手書きの連番 SQL と軽量 runner で管理する
- **MCP**: 公式 TypeScript SDK（`@modelcontextprotocol/sdk`）の `WebStandardStreamableHTTPServerTransport`（stateless モード・リクエストごとに `McpServer` と transport を生成）を Hono 上で動かす
- **テスト・オフライン検証（ADR 0005）**: テストランナーを API・Web ともに **Vitest** へ統一する。ADR 0005 の二層方針（通常テストは RLS 迂回ロール、専用テストとジョブ結合テストは `investlogix_app` ロール）と fail-closed を維持し、`undici` dispatcher 差し替えモジュールを `node --import`（ローカル検証）と Vitest `setupFiles`（テスト）で共用する
- **移行・切替方式**: フィーチャーブランチ上の最初のコミットで縦スパイク（空 DB 復元 → RLS → 例外時ロールバック → RPC 1 本 → 本番 Docker 起動）を通してから全面移植し、**1 本の PR** で完結させる。本番切替時は認可境界の崩壊（MCP 用 AUD で REST API が起動する事故）を防ぐため、サービス・ジョブ単位でイメージと起動設定を同時更新する

## 検討した代替案

### バックエンド実行ランタイムに Bun を使う

Hono との親和性や高速起動は魅力的だが、既存の `src/web` が Node + pnpm + Vitest + Wrangler + Playwright で動いているため、Bun を混ぜると Docker マルチステージ化、テストランナー・CI・preload の二重化、`bun-types` と DOM 型の衝突回避（`.d.ts` 中間ビルド）、Windows での `testcontainers` 不確実性が連鎖的に発生する。Node 22.19+ の型ストリップなら TS 直接実行・ビルド不要も同等に得られ、ランタイム 1 系統の全体最適が圧倒的に優れるため Node を採用する。

### Drizzle Kit でマイグレーションを自動生成管理する

RLS ポリシー・`GRANT`・`CREATE ROLE` はどうせ手書き SQL になるうえ、スキーマ変更は年数回程度。`drizzle-kit generate` の `meta/` スナップショット維持や本番 `__drizzle_migrations` の `when` 合わせの罠を背負うより、ベースラインを `pg_dump --schema-only` から整形した SQL にして連番 SQL＋軽量 runner で管理する方が単純で壊れにくいため不採用。

### Cloudflare へ全面集約する（Workers + D1 + Workflows）

- **Workers Free の 50 サブリクエスト制限**: アクティブ保有 62 銘柄（日本株 40・米国株 13・投信 9）に対し、日次バッチ `recalc_holdings` は 1 回の実行で 68 回（最適化しても 63 回）の外部 `fetch()` を行うため Free 枠の上限（50 回）を超過する
- **Workers Paid（$5/月）**: 無料枠前提の個人開発方針に対して固定費が見合わない
- **D1（SQLite）の制約**: PostgreSQL RLS（ADR 0006）・対話型トランザクション・`pg_advisory_xact_lock` が失われ、データ移行も発生する
- **IP ブロックリスク**: 保有投信 9 本中 5 本が依存する `toushin-lib.fwg.ne.jp` が Cloudflare IP で弾かれる懸念がある

### DB を Supabase から Google Cloud SQL for PostgreSQL へ移す

Cloud SQL（東京 `db-f1-micro`）はスケールトゥゼロできず月 $10〜$13 程度の常時課金となり、Gemini と共用している Google AI Pro の月 $10 クレジットを単独で食い潰すため不採用。

### 既存の FastAPI を維持し、`openapi-typescript` でフロント型のみ自動生成する

最小コストで型検証は得られるが、Python / TypeScript の二重ツールチェーンが残るため不採用。

## 影響

### 良い面

- ランニングコスト **$0（完全無料枠）** と Google AI Pro クレジット（Gemini 用）をそのまま維持できる
- 本番 DB のデータ移行が不要で、ADR 0006 の RLS・`investlogix_app` ロール・`pg_advisory_xact_lock` を無傷で引き継げる
- 62 銘柄の日次更新、`toushin-lib.fwg.ne.jp` 取得、OpenAI 300 秒待ちの週次レポートが現行の Cloud Run Jobs のまま安定稼働する
- リポジトリ全体が **Node.js + TypeScript + pnpm + Biome + Vitest** の単一ツールチェーンに完全統一され、DB スキーマ〜API〜Web まで Hono RPC で型検証が通る
- コンテナも `node:22-slim` 単一ステージでビルド不要、将来 Cloudflare Workers へ移したくなっても Hono の入口差し替えだけで済む

### 注意する面

- GCP・Supabase・Cloudflare の 3 クラウド構成自体は残る
- Node の型ストリップを使うため、API の tsconfig では `erasableSyntaxOnly`・`verbatimModuleSyntax`・`allowImportingTsExtensions` を有効にし、`src/web` 側でも `.ts` 拡張子参照を許可する
- 既存 Python コード（約 8,500 行）とテスト（約 7,600 行）の全面移植になるため、互換性検証（JST 日時・移動平均リプレイ・SBI CP932 CSV・例外時ロールバック・RLS・MCP・E2E）を厳密に行う必要がある
- 本番切替およびロールバック時は、MCP 用 AUD で REST API が起動する認可境界崩壊を防ぐため、サービス・ジョブ単位でイメージと起動設定を同時に切り替える必要がある
- ローカルの Swagger UI（`/docs`）が無くなる（API 仕様の正は Hono ルート定義＋Zod スキーマ＝TypeScript の型になる）
