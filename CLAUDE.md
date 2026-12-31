# InvestLogix

ユーザからの問いかけには必ず日本語で返答してください。

## 完了条件

コードを変えたら、次がそろうまで完了にしない。動きを変えない整理でも同じ。

1. 起動して自分で操作し、依頼どおりに動くのを確かめた。
2. 同じ操作をなぞるテストがあり、処理を壊すと落ちる。画面はブラウザから、それ以外は届くイベントや呼び出しから始めて、表示・保存・送信の結果まで見る。
3. 失敗したとき、利用者に失敗だと分かる。「無い」と「調べられなかった」を混ぜない。
4. 外部サービスの呼び方と設定値は、記憶でなく、公式の資料か本物の応答で確かめた。
5. `sfw pnpm verify` が通った。
6. この会話を見ていない別のAIが、依頼と差分を見比べた。

そろわない条件、人の手が要る作業、本物でまだ試していないことは、PRと最後の返信に書く。

### このリポジトリでは

- 起動: `pnpm local:dev`（画面 http://127.0.0.1:5180）。ジョブは `pnpm local:job <名前>`。操作のしかたは `check-app` スキル。
- テストの手本: 画面は `src/web/e2e/app.spec.ts`、APIは `src/api/tests/api/holdings.test.ts`、ジョブは `src/api/tests/integration/jobs.test.ts`、既存データを書き換えるマイグレーションは `src/api/tests/db/migrate.test.ts`。`vi.mock("@/lib/…")` で自分のコードを差し替えた画面のテストは手本にしない。
- 見直しの観点: `lean-code-review` スキル。手元に無ければ、repo-standardsの `skills/lean-code-review/SKILL.md` を読む。
- マージしても本番に入らないもの: `src/api/migrations/`（`pnpm migrate`）、`infra/`（`tofu apply`）
- 鍵は、API・MCP・ジョブに別々に渡している（`infra/locals.tf`）。使う処理を増やしたら、そこにも足す。
- 利用者のデータを返すGETを足したら、`src/api/tests/api/user-isolation.ts` の一覧にも足す。
- 検査や検証環境のしくみを変えるときは、先に `docs/adr/0005-offline-verification.md` と、repo-standardsの `verification.md` を読む。

## サービスレベル

「**設計の質は 1,000 人規模を意識、運用コストと手段は 1 人規模に合わせる**」というバランスを取ります。

学習目的で、N+1 解消・適切なインデックス・認可境界・構造化ログ・主要ユースケースのテストといった「中規模 SaaS の教科書的な品質基準」を満たすことを設計判断の軸とします。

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

## 手元で動かして確かめる

鍵は不要（Dockerは必要）。リポジトリのルートで実行する。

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

## 構成

日本株と米国株のポートフォリオを管理するWebアプリケーションです。取引記録、保有株管理、配当管理、ポートフォリオ分析、Slack通知などの機能を持ちます。

- `src/api`: REST API、MCPサーバー、ジョブ（Hono）
- `src/web`: SPA（React + Vite）と、APIへ中継するWorker
- `infra`: Google Cloud（OpenTofu）

ルートが pnpm ワークスペース（`src/api` と `src/web`）です。依存の追加は `add-npm-package` スキルを使い、ルートで行います。ロックファイルはルートの `pnpm-lock.yaml` だけです。Biomeのバージョンはルートの `package.json` を唯一の情報源とし、pre-commitもルートの `pnpm exec biome` を使います。

SBI証券のcsvのサンプルは `samples/sbi_export_file/` にあります（円建てと外貨建て。どちらもcp932）。

## フロントエンド (src/web)

React + Vite ベースのSPAです。Cloudflare Workers（Static Assets）でデプロイされています。

`worker/index.ts` が `/api/*` と `/mcp` を、それぞれAPI/MCP用Cloud Runへプロキシします。フロント側はAPIを**常に相対パスで叩きます**（`API_BASE_URL` のような基底URLは持ちません）。オリジンは Worker の Secret（`API_ORIGIN` / `MCP_ORIGIN`）にあり、リポジトリにもクライアントバンドルにも入れません。

- Workersランタイムの型 `worker-configuration.d.ts` は生成物なのでコミットしない（gitignore済み）。14000行超あるうえ、`wrangler types` がローカルの `.dev.vars` の変数名を取り込むためマシン間で内容が一致しない。`sfw pnpm typecheck` が毎回先頭で生成するので、手動実行は不要（単体で回したいときは `sfw pnpm cf-typegen`）
- `compatibility_date` は同梱 workerd がサポートする上限日以下にする。超えると `wrangler dev` が起動しない。制約は一方向（wrangler を上げると上限が上がるだけ）なので、**依存更新に追随して上げる必要はない**。日付でゲートされた挙動が欲しいときだけ意図して上げる
- `worker/` は Workers ランタイム、`src/` は DOM で型が衝突するため tsconfig を分けている。`sfw pnpm typecheck` は両方を検査する
- ファイル名はkebab-case（コンポーネントはPascalCaseも可）
- `src/web` の `pnpm dev` は、`/api` を `localhost:8000` のAPIへ転送する

## バックエンドAPI (src/api)

Hono ベースのREST APIとMCPサーバーです。Node.js 22.19 以上でTypeScriptを型除去のまま直接実行し（ビルド工程なし）、PostgreSQLへ Drizzle ORM（postgres.js）で接続します。API・MCP・ジョブは同じDockerイメージで動き、`APP_TARGET`（`api` / `mcp`）で起動するサーバーを切り替えます。

### 実装の指針

- 設定値は `src/config.ts` に集約する。`process.env` を直接読まない（Biomeの `noProcessEnv` で検査）
- 利用者のデータは `src/db/index.ts` の `withUserTransaction` の中で読み書きする。RLS用の利用者IDはそのトランザクションの間だけ有効
- 一括処理やバッチで外部APIを待つ処理はトランザクションの外で済ませる（例: `holding-service.ts` の `prefetchQuotes`、`portfolio-service.ts` の `updateAndNotify`）。接続を握ったまま大量・長時間の外部応答を待たない
- 複数口座（名義）は `accounts` テーブル（`nisa_type`: `adult` / `minor`）で管理し、`transactions` / `dividend` / `portfolio_history` から複合FK `(user_id, account_id)` で所有関係を保証する。`holdings` は `(user_id, symbol)` の全口座合算を保持し、ポジション・実現損益は `src/services/position-calculator.ts`（口座×銘柄ごとの時系列移動平均）と `holding-service.ts` の `rebuildPosition()` に一本化する。NISA年間投資枠は受渡日（`settlement_date`、未設定の過去分は約定日フォールバック）基準で集計する
- 画面はHono RPC（`hc<AppType>`）でAPIを呼ぶ。ルートの入出力の型がそのまま画面の型になるので、ルートは `zValidator` と戻り値の型を省略しない
- `src/api` の `pnpm dev` は `.env` を読んで起動する（ポートは `PORT`）。MCPサーバーは `APP_TARGET=mcp pnpm dev`
- マイグレーションは `migrations/` に連番のSQLを手で足し、`pnpm migrate` で未適用のものだけをファイル名順に流す（所有者ロールで実行）。旧Alembicで作った本番DBには、切替時に1回だけ `node src/db/migrate.ts --baseline` でベースラインを記録する（`infra/README.md`）

### 認証認可

本人確認とログインセッションは **Cloudflare Access** に委譲する。アプリはパスワードも独自トークンも持たない。判断の経緯は `docs/adr/0004-cloudflare-access-authentication.md`。

- 利用者は、Accessが確認済みのメールアドレスで `users` と結び付ける。JWTの `sub` はAccess applicationごとに変わりうるため使わない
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

### 書き方

- Node.jsの型除去で動く構文だけを使う（`enum`・名前空間・パラメータプロパティは不可）。importは拡張子 `.ts` まで書く
- ファイル名はkebab-case。APIのJSONのキーは画面との互換のためsnake_case

### ジョブ

`src/jobs/` のジョブは、Google Cloud Run Jobsから `node src/api/src/jobs/<job-name>.ts` で起動します（作業ディレクトリはイメージの `/app`）。`reassign-account` は既定が `--dry-run` で、`--apply` を付けると確定します。

株価は `price_history` テーブル（直近21日分を保持）から読みます。外部APIへの問い合わせは日次ジョブに集約しているので、APIハンドラからは外部を呼びません。

### 日時の取り扱い

- 現在時刻は `src/utils/datetime.ts` の `nowJst()` / `todayJst()` を使う。`new Date()` から直接日付文字列を作らない
- DB に保存する時刻はタイムゾーン付き（JST）

## 指示ファイルの同期

`AGENTS.md` と `CLAUDE.md`、`.agents/skills` と `.claude/skills` は同じ内容の別実体です。片方を変更したら、もう一方も同じ内容に揃えてください。

クローン後に `git config core.hooksPath .githooks` を実行してください。
