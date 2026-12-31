# InvestLogix

ユーザからの問いかけには必ず日本語で返答してください。

## サービスレベル

「**設計の質は 1,000 人規模を意識、運用コストと手段は 1 人規模に合わせる**」というバランスを取ります。

学習目的で、N+1 解消・適切なインデックス・認可境界・構造化ログ・主要ユースケースの正常系テストといった「中規模 SaaS の教科書的な品質基準」を満たすことを設計判断の軸とします。

ただし以下は個人利用の現実に合わせます。「1,000 人規模に耐えない」という理由で否定しないでください：

- インフラ・外部 API は無料プラン優先。コストが見合わない選択は採らない
- 一部の外部データ取得は規約上グレーな手段（スクレイピング等）を使うことがある（個人利用の範囲で運用する前提）
- Redis キャッシュ層、ジョブキュー、DB シャーディング等の本格的な分散システム設計は対象外。ボトルネック顕在化まで導入しない

## 実装方針

- 過度に高品質な実装は不要
- 必要な要件をよく考え最小のコードで要件を達成することが望ましい
- 開発者は1人。1,000人規模の利用を想定したエラーハンドリングとセキュリティ対応を行う
- ファイル分割や関数の単一責任化など、初心者にも読みやすく理解しやすいコードにする
- 場当たり的対応はしない。問題が発生したときは根本的な解決をして人に見せて恥ずかしくないコードにする
- 病的なまでの正確さよりも、常にシンプルさを優先すること。
- YAGNI、KISS、DRYを徹底せよ。
- サイクロマチック複雑度（循環的複雑度）を増大させずに済む場合を除き、後方互換性のためのシムやフォールバックパスは設けないこと。
- レビュー等で指摘された問題は「今回のタスクで新規に導入したものではない既存コードの問題」であっても、直すべきものは直す。「スコープ外」を理由に見送らない。

## テスト方針

- カバレッジだけを追い求めず、開発者が認知・管理できる範囲に留める
- 正常系を中心にテストを実装
- 異常系は必要最低限のものに限定
- 1人開発のため、過度な品質は追求しない
- 外部リソース中心でモック中心になるテストは見送る

### 変更に合わせた検証

- 機能追加では、新しい振る舞いを検証するテストを追加・更新する。既存のテストで十分なら、どのテストで確認できるかをPRに書く
- 不具合修正では、まず修正前に失敗する再現テストを書き、修正後に通ることを確認する
- 利用者のデータを返すGETを足したら `src/api/tests/api/user-isolation.ts` の一覧に加える
- ジョブの追加・変更は `src/api/tests/integration/`、画面・Worker・APIのつなぎ目の変更は `src/web/e2e/` を検討する。既存のテストで確認できるなら増やさない
- 外部APIを足すときは `src/api/src/local/fakes.ts`（検証環境）と `src/api/tests/api/fixtures.ts`（テスト）に代替応答を足す。未登録の通信は検査が失敗する
- 既存データを書き換えるマイグレーションは、直前の版にデータを入れてから適用するテストを書く（例: `src/api/tests/db/migrate.test.ts`）
- `.claude/skills/check-app/feature-map.md` に載っている機能の行き方や確かめ方を変えたら、同じPRでそのファイルも直す
- 本番のコードにテスト用の分岐を作らない

### 手元で動かして確かめる

画面、API、ジョブの振る舞いを変えたら、テストだけで済ませず、起動して自分で操作し、結果を見て直す。鍵は不要（Dockerは必要）。リポジトリのルートで実行する。

```bash
pnpm local:dev                       # 検証用データ入りで起動。画面 http://127.0.0.1:5180、API :8010、MCP :8011
pnpm local:dev --built               # ビルドした画面を本番と同じWorker経由で配信する
pnpm local:job recalc_holdings       # 起動中の環境でジョブを実行（update_and_notify も可）
sfw pnpm verify                      # PR前の一括検証（リント・型・全テスト・ブラウザ）
```

- Slackへの投稿など外部へ送るはずだった内容は `src/api/.local/outbox.jsonl` に残る。`blocked: true` は代替応答が無い通信
- 画面とWorkerの変更は即座に反映される（`--built` は再起動が必要）。APIの変更は再起動で反映され、データも初期状態に戻る
- 初回のブラウザテストの前に `src/web` で `sfw pnpm exec playwright install chromium --only-shell` を実行する。同梱のChromiumを使う環境では `CHROMIUM_PATH` で場所を渡す
- 確認できない範囲は `docs/adr/0005-offline-verification.md` を参照

### PRを出す前のAIによる確認

`sfw pnpm verify` を通したあと、PRを出す前に、書いたAIの会話を引き継がない別のエージェントへ次を任せる。渡すのは元の依頼と差分の範囲だけにし、自分の説明や見立ては渡さない。起動できない環境では、新しいセッションで行う。

| スキル | 対象 |
|-------|------|
| `lean-code-review` | コードを変えたPR。手元に無ければ、[repo-standards](https://github.com/Tomodo1773/repo-standards) の `skills/lean-code-review/SKILL.md` を読む |
| `check-app` | 画面・API・MCP・ジョブの振る舞いが変わるPR |

- 文書だけの変更と、依存の更新では行わない。CIでも動かさない
- 2つは同時に進めてよい。検証環境はポートが固定で1つしか起動できないため、`check-app` だけが使う
- 指摘はうのみにせず確かめてから直す。見つかった不具合には、修正前に失敗するテストを足す
- 直して振る舞いが変わったら、もう1回だけ行う。それでも残る指摘は、PRに書いて利用者の判断に任せる
- 結果は、PRの「実施した検証」と「検証できていない部分とその理由」に書く。マージの合否には使わない

## プロジェクト概要

InvestLogixは、日本株と米国株のポートフォリオを管理するためのWebアプリケーションです。取引記録、保有株管理、配当管理、ポートフォリオ分析、Slack通知などの機能を提供します。

- **バックエンド (src/api)**: Hono（Node.js・TypeScript）ベースのREST APIとMCPサーバー

ルートが pnpm ワークスペース（`src/api` と `src/web`）です。依存の追加・インストールはルートで行い、ロックファイルはルートの `pnpm-lock.yaml` だけです。
- **フロントエンド (src/web)**: React + Vite ベースのSPA

## リポジトリ構成

```
InvestLogix/
├── src/
│   ├── api/                    # バックエンドAPI (Hono)
│   │   ├── src/                # メインアプリケーションコード（routes・services・mcp・jobs・db・auth）
│   │   ├── src/local/          # 鍵なしで動かす検証環境（pnpm local:dev）
│   │   ├── migrations/         # DBマイグレーション（SQL）
│   │   ├── tests/              # テストコード（Vitest）
│   │   ├── Dockerfile          # API・MCP・ジョブ共通のイメージ（ビルドはルートをコンテキストにする）
│   │   └── package.json
│   ├── web/                    # フロントエンド (React + Vite)
│   │   ├── src/                # ソースコード
│   │   └── package.json        # Node.js依存関係
│   ├── Dockerfile              # 開発用PostgreSQLのイメージ
│   └── docker-compose.yaml     # 開発用PostgreSQL（pnpm devで使う場合）
├── package.json / pnpm-workspace.yaml / pnpm-lock.yaml / biome.json  # ワークスペース共通
├── infra/                      # Google Cloud インフラ (OpenTofu)
├── csv/                        # データサンプル
├── samples/                    # SBI証券エクスポートcsvサンプル
│   └── sbi_export_file/
│       ├── SaveFile_000001_000137.csv  # 円建て口座のサンプル(cp932エンコーディング)
│       └── yakujo20260201135112.csv    # 外貨建て口座のサンプル(cp932エンコーディング)
└── .github/workflows/          # CI/CD定義
```

## CI/CD

`.github/workflows/` にCI/CD定義があります。

| ワークフロー | 説明 |
|-------------|------|
| `ci.yml` | 全検査。`check`（Biome・型・knip）、`test`（API・Web）、`e2e`（ブラウザ）、`docker-smoke`（本番イメージの起動確認）を `build` が集約する |
| `api-cd.yml` | バックエンドのCloud Runへのデプロイ（main push時） |
| `web-cd.yml` | フロントエンドのCloudflare Workersへのデプロイ（main push時） |
| `codeql.yml` | CodeQLによるコード解析 |
| `agent-docs-sync.yml` | 指示ファイルとスキルの同期チェック |

Biomeのバージョンはルートの `package.json` を唯一の情報源とします。pre-commit（`.pre-commit-config.yaml`）もルートの `pnpm exec biome` を使います。

## フロントエンド (src/web)

React + Vite ベースのSPAです。Cloudflare Workers（Static Assets）でデプロイされています。

`worker/index.ts` が `/api/*` と `/mcp` を、それぞれAPI/MCP用Cloud Runへプロキシします。フロント側はAPIを**常に相対パスで叩きます**（`API_BASE_URL` のような基底URLは持ちません）。オリジンは Worker の Secret（`API_ORIGIN` / `MCP_ORIGIN`）にあり、リポジトリにもクライアントバンドルにも入れません。

- Workersランタイムの型 `worker-configuration.d.ts` は生成物なのでコミットしない（gitignore済み）。14000行超あるうえ、`wrangler types` がローカルの `.dev.vars` の変数名を取り込むためマシン間で内容が一致しない。`sfw pnpm typecheck` が毎回先頭で生成するので、手動実行は不要（単体で回したいときは `sfw pnpm cf-typegen`）
- `compatibility_date` は同梱 workerd がサポートする上限日以下にする。超えると `wrangler dev` が起動しない。制約は一方向（wrangler を上げると上限が上がるだけ）なので、**依存更新に追随して上げる必要はない**。日付でゲートされた挙動が欲しいときだけ意図して上げる
- `worker/` は Workers ランタイム、`src/` は DOM で型が衝突するため tsconfig を分けている。`sfw pnpm typecheck` は両方を検査する

### 実装手順

1. 実装計画を立てる。セッション内ですでにプランニングが終わっている場合は不要
2. コードを実装する
3. ルートで `sfw pnpm install` を実行し、Socket Firewallを通して依存関係を更新する
4. テストコードを実装する（`src/web/docs/testing-guide.md`を参照）
5. `sfw pnpm check` を実行し、lint/format/typecheck/knipが通ることを確認する
6. `sfw pnpm test`でテストを実行する
7. ドキュメント(AGENTS.md/CLAUDE.md, README.md)を更新する
8. コミットする

### 実装の指針

- バックエンドAPIを呼び出す必要が出たときはsrc/apiを参照して仕様を確認する。
- パッケージを追加するときはadd-npm-packageスキルを利用すること

### コーディングスタイル

- **TypeScript**: 型定義を義務付け(strict mode有効)
- **フォーマッタ/リンタ**: Biome(行長110文字以内)
- **コードスタイル**:
  - インデント: スペース2文字
  - クォート: ダブルクォート
  - セミコロン: 必要な箇所のみ
  - 末尾カンマ: ES5形式
- **命名規則**:
  - コンポーネント: PascalCase
  - 関数/変数: camelCase
  - 定数: UPPER_SNAKE_CASE
  - ファイル名: kebab-case (コンポーネントはPascalCaseも可)

### コマンド

**注意**: 以下のコマンドは `src/web` ディレクトリで実行する必要があります（依存関係のインストールだけはルート）。

```bash
# 開発サーバーの起動（/api は localhost:8000 のAPIへ転送する）
pnpm dev

# ビルド
sfw pnpm build

# 型チェック、リンティング、フォーマット、依存関係チェック
sfw pnpm check

# テスト実行
sfw pnpm test

# プレビュー(ビルド後)
pnpm preview
```

## バックエンドAPI (src/api)

Hono ベースのREST APIとMCPサーバーです。Node.js 22.19 以上でTypeScriptを型除去のまま直接実行し（ビルド工程なし）、PostgreSQLへ Drizzle ORM（postgres.js）で接続します。API・MCP・ジョブは同じDockerイメージで動き、`APP_TARGET`（`api` / `mcp`）で起動するサーバーを切り替えます。

### 実装手順

1. 実装計画を立てる。セッション内ですでにプランニングが終わっている場合は不要
2. コードを実装する
3. ルートで `sfw pnpm install` を実行し、Socket Firewallを通して依存関係をインストールする
4. テストコードを実装する（`src/api/docs/testing-guide.md`を参照）
5. ルートで `sfw pnpm exec biome check --write .` を実行し、整形とリントを通す
6. `sfw pnpm check`（型・knip）を通し、api-test-runnerサブエージェントでテストを行う
7. ドキュメント(AGENTS.md/CLAUDE.md, README.md)を更新する
8. コミットする

### 実装の指針

- パッケージを追加するときはadd-npm-packageスキルを利用すること
- 設定値は `src/config.ts` に集約する。`process.env` を直接読まない（Biomeの `noProcessEnv` で検査）
- 利用者のデータは `src/db/index.ts` の `withUserTransaction` の中で読み書きする。RLS用の利用者IDはそのトランザクションの間だけ有効
- 一括処理やバッチで外部APIを待つ処理はトランザクションの外で済ませる（例: `holding-service.ts` の `prefetchQuotes`、`portfolio-service.ts` の `updateAndNotify`）。接続を握ったまま大量・長時間の外部応答を待たない
- 複数口座（名義）は `accounts` テーブル（`nisa_type`: `adult` / `minor`）で管理し、`transactions` / `dividend` / `portfolio_history` から複合FK `(user_id, account_id)` で所有関係を保証する。`holdings` は `(user_id, symbol)` の全口座合算を保持し、ポジション・実現損益は `src/services/position-calculator.ts`（口座×銘柄ごとの時系列移動平均）と `holding-service.ts` の `rebuildPosition()` に一本化する。NISA年間投資枠は受渡日（`settlement_date`、未設定の過去分は約定日フォールバック）基準で集計する
- 画面はHono RPC（`hc<AppType>`）でAPIを呼ぶ。ルートの入出力の型がそのまま画面の型になるので、ルートは `zValidator` と戻り値の型を省略しない

### コマンド

**注意**: 以下のコマンドは `src/api` ディレクトリで実行する必要があります（依存関係のインストールだけはルート）。

```bash
# 開発サーバ起動（.env を読み、変更で再起動。ポートは .env の PORT）
pnpm dev

# MCPサーバ起動（Streamable HTTP: http://localhost:<PORT>/mcp）
APP_TARGET=mcp pnpm dev

# 型チェック・未使用コード検査
sfw pnpm check

# テスト実行（api-test-runnerサブエージェントに任せることを推奨）
sfw pnpm test

# マイグレーション適用（migrations/*.sql を未適用のものだけファイル名順に流す。所有者ロールで実行）
pnpm migrate
```

マイグレーションは `migrations/` に連番のSQLを手で足します。適用済みは `schema_migrations` に記録されます。旧Alembicで作った本番DBには、切替時に1回だけ `node src/db/migrate.ts --baseline` でベースラインを記録します（`infra/README.md`）。

### 認証認可

本人確認とログインセッションは **Cloudflare Access** に委譲する。アプリはパスワードも独自トークンも持たない。判断の経緯は `docs/adr/0004-cloudflare-access-authentication.md`。

処理の流れはフレームワーク非依存の中核と、REST/MCP固有の入口に分かれる。

| ファイル | 責務 |
|---------|------|
| `src/auth/cloudflare-access.ts` | `Cf-Access-Jwt-Assertion` の検証（JWKS取得・署名・issuer・audience・有効期限）。DBにもHonoにも依存しない |
| `src/auth/user-context.ts` | Accessが確認済みのメールアドレスからアプリ内 `users` を解決する。JWTの `sub` はAccess applicationごとに変わりうるため紐付けキーにしない |
| `src/auth/middleware.ts` | Honoのミドルウェアとして利用者をコンテキストへ載せる（`requireUser` / `requireAdmin`）。REST/MCP共通 |
| `src/db/index.ts` | `withUserTransaction` で利用者IDをRLSへ設定したトランザクションを開く |
| `src/mcp/` | MCP全体へ認証を強制し、RLS済みのトランザクションからService層を呼ぶ |

- 認証は `app.use("/api/*", requireUser)` と `mcpApp.use("/mcp", requireUser)` で入口全体に掛ける。ルート単位で書き忘れても素通りしない
- Cloud Run の `*.run.app` は公開されたままなので、この検証がCloudflareを迂回した直アクセスの防波堤になる
- 未認証は401、Access認証済みだがアプリ未登録は403
- `is_admin`、データ所有権、PostgreSQL RLS はアプリ側の責務。Accessのメールアドレスやグループを検証なしに権限へ変換しない
- API・MCP・ジョブは、RLSを迂回できない `investlogix_app` でDBにつなぐ。マイグレーションだけは所有者の `postgres` で行う。テーブルを足すときは、同じマイグレーションでRLS・ポリシー・`investlogix_app` への権限も設定する（`docs/adr/0006-app-database-role.md`）
- `withUserTransaction` のRLS設定はトランザクションの間だけ有効。commit後に利用者のデータを読み書きするなら開き直す
- 定期ジョブはGoogle Cloud Run JobsでDB直結のため、HTTP経由のAPI認証経路は持たない
- MCPは公式TypeScript SDKのStreamable HTTPを使い、APIとは別のCloud Runサービスで動かす。公開ツールは参照系から始める

ローカル開発とテストでの差し替えは以下。

| 用途 | 手段 |
|------|------|
| ローカル開発 | `.env` の `DEV_AUTH_EMAIL`。そのメールアドレスのユーザーとして扱う。`ENVIRONMENT=production` では設定できず、設定されていると起動時に失敗する |
| テスト | `tests/helpers.ts` の `authenticateAs` / `tests/api/fixtures.ts` の `authUser`（`DEV_AUTH_EMAIL` を差し替える）。ユーザー解決とRLSは本番と同じ経路を通る |

### コーディングスタイル

- **TypeScript**: strict mode。Node.jsの型除去で動く構文だけを使う（`enum`・名前空間・パラメータプロパティは不可）。importは拡張子 `.ts` まで書く
- **フォーマッタ/リンタ**: Biome（行長110文字以内、設定はルートの `biome.json`）
- **命名規則**: ファイル名はkebab-case、関数/変数はcamelCase、型/クラスはPascalCase。APIのJSONのキーは画面との互換のためsnake_case

### バッチジョブ

`src/api/src/jobs/` 配下にバッチジョブを実装しています。Google Cloud Run Jobs から `node src/api/src/jobs/<job-name>.ts` の形で起動します（作業ディレクトリはイメージの `/app`）。

| ジョブ | 説明 |
|--------|------|
| `recalc-holdings` | 保有銘柄の最新価格を取得して `price_history` に upsert し、全 holdings の損益を再計算 |
| `update-and-notify` | ポートフォリオ全体を更新して履歴（全体合算＋口座別スナップショット）に保存し、Slack 通知を送信 |
| `reassign-account` | 口座の作成・既存ジュニアNISAデータ移行・誤取込の口座訂正と全銘柄リビルド（デフォルト `--dry-run`、`--apply` で確定） |

手元で試すときは、検証環境（`pnpm local:dev`）を起動したまま、ルートで `pnpm local:job recalc_holdings` を実行します。

株価は `price_history` テーブル（直近21日分を保持）から読み込みます。外部 API への問い合わせは原則として日次バッチに集約しているため、API ハンドラ側からは外部呼び出しを行わずに DB を引く設計です。

### 日時の取り扱い

- 現在時刻は `src/utils/datetime.ts` の `nowJst()` / `todayJst()` を使う。`new Date()` から直接日付文字列を作らない
- DB に保存する時刻はタイムゾーン付き（JST）

## 指示ファイルの同期

`AGENTS.md` と `CLAUDE.md`、`.agents/skills` と `.claude/skills` は同じ内容の別実体です。片方を変更したら、もう一方も同じ内容に揃えてください。

クローン後に `git config core.hooksPath .githooks` を実行してください。
