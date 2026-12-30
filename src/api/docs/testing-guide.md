# テストガイド（バックエンド）

AI がテストコードを実装するときに読む最小限のガイド。何をどこまでテストするかの方針はリポジトリルートの `AGENTS.md`「テスト方針」を参照。ここにはバックエンド固有の実装情報だけを書く。

## テスト環境

- Vitest + Testcontainers（PostgreSQL 16）。`tests/global-setup.ts` がコンテナを1つ立て、`migrations/` を流してから全テストを走らせる
- コンテナを共有するため、ファイルは並列に流さない。DBを使うテストは `beforeEach` で `resetDatabase(owner)` を呼んで空にする
- 実行は api-test-runner サブエージェント推奨（直接実行する場合は `src/api` で `sfw pnpm test`）

- スキーマは `migrations/*.sql` で作る。`src/db/schema.ts` だけを変えてマイグレーションを足さないと、実DBとずれて失敗する
- 通常のテストは所有者（`ownerDatabase()`）でデータを準備・確認し、RLSを迂回する（`user_id` の絞り込み漏れをRLSに隠させないため）。RLSを確かめるときだけ `appDatabase()` を使う。本番のアプリと同じ `investlogix_app` でつながる
- `tests/integration/` は、ジョブを本番と同じ `node src/jobs/<job>.ts` の別プロセスで動かし、保存と通知の内容・終了コードを確かめる。外部APIは `src/local/fakes.ts` が代替し、通信は outbox（JSON Lines）に記録される

## テストの書き方

- テストデータの作成は原則 API 経由で行う（DB に直接挿入しない）。実際のビジネスロジック（保有株の自動更新など）が動作することを保証するため
  - API 呼び出し: `call(method, path, json)`（`tests/api/fixtures.ts`）
  - 取引: `createTransaction(accountId, trade(...))`
  - CSV: `uploadCsv(path, accountId, csv)`
- 複数テストで再利用するセットアップは `tests/api/fixtures.ts` に追加する

### 認証

- `authUser(username, email)` で利用者を登録し、その利用者として API を呼ぶ状態にする（既定の口座の `accountId` も返す）
- 登録済みの利用者に切り替えるときは `authenticateAs(email)`、未認証に戻すときは `authenticateAs("")`
- 差し替えるのは Cloudflare Access の JWT 検証だけ（開発用の `DEV_AUTH_EMAIL` 経路）。メールアドレスからアプリ内ユーザーへの解決とRLSは本番と同じ経路を通る
- JWT の署名・issuer・audience・有効期限の検証そのものは `tests/auth/access-token.test.ts` で確認する

### セットアップ済みデータ

| ヘルパー | 内容 |
|-------------|------|
| `setupJapaneseStock(accountId)` | 8058 を 100株、3000円で買付 |
| `setupUsStock(accountId)` | AAPL を 10株、36054円（240.36ドル）で買付 |

### 外部 API のモック

- `tests/setup.ts` が undici の MockAgent を全体の通信先にし、本物へは出さない。代替応答を登録していない通信は、アプリが例外を握りつぶしても各テストの後で失敗にする
- API のテストは `useExternalApis()` を呼ぶ。J-Quants / Tiingo / Alpha Vantage / 三菱UFJアセットマネジメント / OpenAI / Slack の代替応答を登録する
- 応答は `external`（株価・会社概要・Slackのエラーなど）を書き換えて変える。テストごとに初期値へ戻る。Slack への送信は `external.calls.slack` に残る
  - 日本株: 3000円、米国株: 240ドル、ドル円: 150円
- 外部APIを足したら、`tests/api/fixtures.ts` と検証環境の `src/local/fakes.ts` の両方に代替応答を足す

## テストを書かない対象

- 外部 API を実際に呼び出すテスト（すべてモック化されているため不要）
- 静的マップやマスタへのエントリ追加だけ（例: `FUND_SYMBOL_MAP` への銘柄追加）のようにロジックが変わらない変更に対する個別エントリごとのテスト（変換・正規化の振る舞い自体は既存テストで確認し、PR にどのテストで確認できるかを書く）
