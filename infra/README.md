# infra/ — Google Cloud インフラ (OpenTofu)

InvestLogix の本番 Google Cloud リソース（API/MCP Cloud Run Service / Jobs / Scheduler / Service Accounts / Secret Manager IAM）を OpenTofu で管理する。

> CLI は `tofu`。HCL は Terraform 互換なので、`hashicorp/google` プロバイダ等はそのまま使える。

## 用語ミニ解説

このドキュメントで頻出する用語:

- **state**: OpenTofu が「いま何が作られていて、それぞれどんな設定か」を記録するファイル。GCS バケットに置く。
- **backend**: state の置き場所のこと。`backend "gcs" {}` で GCS を指定。
- **provider**: Google Cloud API を叩くためのプラグイン。`hashicorp/google` を使う。`tofu init` で自動ダウンロードされる。
- **SA (Service Account)**: Google Cloud の「プログラム用アカウント」。Cloud Run などが「この権限で動く」を表す主体。
- **`tofu plan`**: 「もし apply したら何が変わるか」をドライランで表示するコマンド。**実行しても何も変わらない**。
- **`tofu apply`**: plan で出た差分を実際に適用するコマンド。`yes` を打つまでは適用されない。

## 構成

| ファイル | 役割 |
|---|---|
| `versions.tf` | OpenTofu / Provider バージョン制約、GCS backend 宣言 |
| `variables.tf` | 入力変数 |
| `locals.tf` | ジョブ・スケジュール・シークレットの一覧（map 化） |
| `service_accounts.tf` | ランタイム / invoker / CD deployer の Service Account と IAM |
| `secrets.tf` | 既存シークレットの data 参照と IAM 付与 |
| `cloud_run_service.tf` | API 用 Cloud Run Service |
| `cloud_run_mcp.tf` | MCP 用 Cloud Run Service（APIと同じイメージ、別プロセス） |
| `cloud_run_jobs.tf` | バッチジョブ × 2 と invoker IAM |
| `cloud_scheduler.tf` | Cloud Scheduler × 2（OAuth 認証で Job をキック） |
| `artifact_registry.tf` | コンテナイメージ置き場 |
| `workload_identity.tf` | GitHub Actions が鍵レスで成り代わるための WIF |
| `monitoring.tf` | Cloud Run Jobs の失敗を検知する Notification Channel と Alert Policy |
| `outputs.tf` | 最小限の output（sensitive） |

## 設計方針

### 公開リポジトリ向けの秘匿
- プロジェクト ID・Supabase ホスト等の識別子は `variable` 化し、`infra/.env` に書いた `TF_VAR_*` を `set -a; source .env; set +a` で読み込んで注入する（`TF_VAR_*` は OpenTofu でもそのまま読まれる）。
- Secret 値は Secret Manager に置き、`data "google_secret_manager_secret"` で参照のみ。state には機密値が乗らない（state 自体も非公開 GCS バケットに置く）。
- state バックエンドのバケット名は `backend.hcl`（gitignore 対象）に書き、`tofu init -backend-config backend.hcl` で渡す。`.tf` には書かない。PowerShell は `-flag=value` を2つの引数に割ってしまうため、`=` ではなくスペースで区切る。

### GitHub Actions CD との役割分担
- コンテナイメージタグ (`<image>:<commit-sha>`) は GitHub Actions の `api-cd.yml` が docker push → API/MCPの `gcloud run deploy` / `gcloud run jobs update` で直接反映する。
- OpenTofu は image を `ignore_changes` で無視する。**OpenTofu は構造（env, SA, scaling, schedule, WIF, AR）を管理、GitHub Actions は image を管理。**
- 同じ理由で Cloud Run の `client` / `client_version` / `revision` 等の自動更新フィールドも無視する。

### 認証 (Cloudflare Access)
- Web の認証は Cloudflare Zero Trust の Access application が担当する。**Zero Trust ダッシュボードでの手動設計**で、OpenTofu 管理外（Google Cloud のリソースではないため）。
- Access で保護するのは Cloudflare Workers 側のドメイン全体。`/api/*` も同じドメインを通るので、Worker が受け取った `Cf-Access-Jwt-Assertion` をそのまま Cloud Run へ転送する。
- Cloud Run の `*.run.app` は公開されたままなので、**API 側が全リクエストで Access JWT の署名・issuer・audience・有効期限を検証する**。Cloudflare を迂回した直アクセスはここで 401 になる。
- 検証に必要な 2 つの値を Cloud Run に env で渡す。秘密ではないが環境依存なので `.env` の `TF_VAR_*` で注入する:

  | 変数 | 取得元 |
  |---|---|
  | `TF_VAR_cf_access_team_domain` | Zero Trust → Settings → Custom Pages のチームドメイン (`<team>.cloudflareaccess.com`) |
  | `TF_VAR_cf_access_aud` | Zero Trust → Access → Applications → 対象アプリの **Application Audience (AUD) Tag** |

- Access application を作り直すと AUD タグが変わる。変えたら `.env` を更新して `tofu apply` する。
- MCP は専用ホストの `/mcp` を Worker から別Cloud Runへ転送する。Access applicationもWeb用と分け、Managed OAuthを有効にする。
- Managed OAuthのアクセストークンはCloudflare側で利用者へ解決され、オリジンにはWebと同じ `Cf-Access-Jwt-Assertion` が届く。MCP側も署名・issuer・専用AUDを検証する。

### MCPの初期構築

1. MCP用ホスト名（例: `mcp.example.com`）を決め、同じWorkerのCustom Domainとして追加する。
2. Zero Trust → Access controls → AI controls → MCP servers で `https://<MCPホスト>/mcp` を登録し、Webと同じIdP/許可ポリシーを設定する。
3. 作成したMCP applicationのAdvanced settingsでManaged OAuthを有効化する。ローカルクライアントを使う場合はlocalhost/loopback redirectも許可する。
4. MCP applicationのAUDを `TF_VAR_cf_access_mcp_aud` に設定し、`tofu apply` で専用Cloud RunとSAを作る。
5. `tofu output -raw mcp_service_uri` の値を `cd src/web && pnpm wrangler secret put MCP_ORIGIN` でWorker Secretへ登録する。
6. MCP InspectorまたはOAuth対応MCPクライアントから `https://<MCPホスト>/mcp` へ接続し、ブラウザ認証後に2つの参照ツールが見えることを確認する。

MCPのAccess token lifetimeは5〜15分、grant sessionは1〜2週間を目安にする。OAuthはAccessが提供するため、MCPサーバー自身にOAuthエンドポイントやクライアントシークレットは置かない。

### CD 用リソースと GitHub Actions Variables の同期
- WIF / Artifact Registry / Deployer SA は OpenTofu 管理下にある。
- ワークフロー側は GCP プロジェクト ID 等の識別子を YAML に書かない（public リポのため）。`tofu output` の値を GitHub の **Settings → Secrets and variables → Actions → Variables** に手動で登録する。
- 必要な Variables: `WIF_PROVIDER`, `DEPLOYER_SA`, `IMAGE_BASE`, `GCP_REGION`, `SERVICE_NAME`, `MCP_SERVICE_NAME`。
- 取得手順:
  ```bash
  cd infra
  set -a; source .env; set +a
  tofu output -raw wif_provider
  tofu output -raw deployer_sa_email
  tofu output -raw image_base
  ```
  これらの値と、`var.region` (`asia-northeast1`) / `var.service_name` (`investlogix-api`) / `var.mcp_service_name` (`investlogix-mcp`) を Variables に登録する。WIF / AR / SA の構成を変えたときだけ再同期すればよい。

---

# 通常運用

## 前提

- gcloud CLI 認証済み（`gcloud auth login` + `gcloud auth application-default login` の **両方**）
- `infra/.env` に `TF_VAR_*` を設定済み（テンプレートは `infra/.env.example`）
- `infra/backend.hcl` に state バケット名を設定済み
- 作業開始時に環境変数を読み込む:
  ```bash
  cd infra
  set -a; source .env; set +a
  ```
  ターミナルを開き直したら都度実行する。

## 構成変更（env 追加、CPU 変更、スケジュール変更など）

```bash
cd infra
# *.tf を編集
tofu plan        # 差分確認
tofu apply       # yes と回答
git add infra/*.tf
git commit -m "..."
```

## 新規ジョブの追加

1. `src/api/src/jobs/<new>.ts` を実装（`runJob` を `import.meta.main` から呼ぶ）
2. `infra/locals.tf` の `jobs` map と `schedules` map に 1 行ずつ追加
3. `tofu plan` → `tofu apply`

invoker IAM は `for_each` で自動付与されるので追加作業は不要。

## Secret 値の更新

OpenTofu は Secret 値を管理しない。値の追加は gcloud で:

```bash
read -rs VALUE && echo
printf '%s' "$VALUE" | gcloud secrets versions add <シークレット名> --data-file=-
unset VALUE
```

`:latest` 参照なので Cloud Run / Jobs の再 apply は不要（次回実行から新値が使われる）。

### 新規 Secret への段階移行（例: `OPENAI_API_KEY` → `GEMINI_API_KEY`）

`secrets.tf` は既存シークレットを `data` 参照し、OpenTofu は `image` 変更を無視する（CD がイメージを更新する）。無停止で切り替える手順は次の通り:

1. 先に Secret Manager へ新規シークレットを作成し、バージョンを登録する（未作成のまま `tofu apply` すると失敗する）:
   ```bash
   gcloud secrets create GEMINI_API_KEY --replication-policy=automatic
   read -rs VALUE && echo
   printf '%s' "$VALUE" | gcloud secrets versions add GEMINI_API_KEY --data-file=-
   unset VALUE
   ```
2. `locals.tf` に新旧シークレットを併存させた状態で `tofu apply` する。
3. 新コードをデプロイし、API・週次ジョブの両方で動作確認する。
4. 旧シークレット（`OPENAI_API_KEY`）の参照を `locals.tf` から外し、再度 `tofu apply` する。

## DBの接続ロール

API・MCP・ジョブは、RLSを迂回できない `investlogix_app` でつなぐ。マイグレーションは `postgres` で行う。理由は [ADR 0006](../docs/adr/0006-app-database-role.md)。

`TF_VAR_db_user` と `TF_VAR_db_password_secret` は必ず組で変える。pooler経由のユーザー名は、ロール名の後ろに `.<project-ref>` が付く。

### `postgres` から切り替える

土曜は週次ジョブがあるので避け、平日の7時（日次ジョブ）より後に行う。CDの実行中は `tofu apply` しない。

1. `infra/.env` に `TF_VAR_db_password_secret="DB_PASSWORD"` を足す（この時点では接続先は変わらない）。
2. 本番にマイグレーションを適用する（`postgres` の接続情報を `DB_*` に入れて `node src/api/src/db/migrate.ts`）。`postgres` はRLSを迂回するので、動作は変わらない。
3. パスワードを作り、ロールに設定する。接続URLに埋め込むため英数字だけにする。SQL Editorに書くとDBのログに平文で残りうるので、`psql` の `\password` を使う。

   ```bash
   openssl rand -hex 32
   docker run --rm -it postgres:16-alpine psql "host=<DB_HOST> port=5432 dbname=postgres user=postgres.<project-ref> sslmode=require"
   ```
   ```sql
   \password investlogix_app
   ALTER ROLE investlogix_app LOGIN;
   ```
4. 同じパスワードをSecret Managerに登録する。既存の `DB_PASSWORD` は、戻すときに使うので変更しない。

   ```bash
   gcloud secrets create DB_APP_PASSWORD --replication-policy=automatic
   read -rs VALUE && echo
   printf '%s' "$VALUE" | gcloud secrets versions add DB_APP_PASSWORD --data-file=-
   unset VALUE
   ```
5. 新しいロールで `psql` につなぎ（`user=investlogix_app.<project-ref>`）、自分のIDなら取引が見え、存在しないIDなら0件になることを確かめる。設定漏れでも0件になるので、必ず両方を見る。

   ```sql
   BEGIN;
   SELECT set_config('app.current_user_id', '1', true);
   SELECT current_user, count(*) FROM transactions;
   SELECT set_config('app.current_user_id', '999999', true);
   SELECT count(*) FROM transactions;
   ROLLBACK;
   ```
6. `infra/.env` の2行を `investlogix_app.<project-ref>` と `DB_APP_PASSWORD` に変え、読み込み直して `tofu plan` → `tofu apply`。
7. Cloud Runの起動確認はDBへの接続を見ないため、すぐに自分で確かめる。画面とMCPを1回ずつ開き、日次ジョブを手で動かす。

   ```bash
   gcloud run jobs execute recalc-holdings --region=asia-northeast1 --wait
   ```

### `postgres` に戻す

`infra/.env` の2行を `postgres.<project-ref>` と `DB_PASSWORD` に戻し、読み込み直して `tofu apply` する。DBは戻さなくてよい。

Cloud Runのリビジョンを切り替えて戻すと、その後のCDの結果が配信されなくなるので使わない。

戻す必要が無くなったら、`locals.tf` の `db_password_secrets` から `"DB_PASSWORD"` を外し、ランタイムSAが `postgres` のパスワードを読めないようにする。

## イメージのデプロイ

main への push で `.github/workflows/api-cd.yml` が起動し、リポジトリルートをコンテキストに `docker build -f src/api/Dockerfile` → push → `gcloud run deploy` (API/MCP) → `gcloud run jobs update` (Jobs) を 1 本のワークフローで実行する。OpenTofu は image を `ignore_changes` しているので何もしない。

API・MCP・ジョブは同じイメージで動く。MCP は環境変数 `APP_TARGET=mcp`、ジョブは `node src/api/src/jobs/<job>.ts` で起動する（`cloud_run_mcp.tf` / `cloud_run_jobs.tf`）。

### Python から TypeScript（Hono）への切替（1回だけ）

`image` は `ignore_changes` のため、PR をマージして CD だけが先に走ると、MCP が `APP_TARGET` 未設定のまま REST API として起動し、ジョブも `python` で起動しようとして落ちる。**マージ前に**、サービス・ジョブごとにイメージと起動設定を同時に切り替える。

1. 朝7時台（日次・週次ジョブ）を避け、PR の CI がすべて通っていることを確かめる。
2. リポジトリルートで新しいイメージを作って push する（`docker build -f src/api/Dockerfile -t "$IMAGE" .` → `docker push "$IMAGE"`）。
3. イメージと起動設定を同時に更新する。

   ```bash
   gcloud run deploy "$SERVICE" --image="$IMAGE" --region="$REGION"
   gcloud run deploy "$MCP_SERVICE" --image="$IMAGE" --remove-env-vars=APP_MODULE --update-env-vars=APP_TARGET=mcp --region="$REGION"
   for job in recalc-holdings update-and-notify; do
     gcloud run jobs update "$job" --image="$IMAGE" --command=node --args="src/api/src/jobs/$job.ts" --region="$REGION"
   done
   ```
4. `tofu plan` で実環境との差分が無いことを確かめてから `tofu apply`。そのあと PR をマージする。
5. 画面・MCP（`list_holdings` / `get_price_history`）・`gcloud run jobs execute recalc-holdings --wait` を確かめる。
6. `postgres` の接続情報を `DB_*` に入れて `node src/api/src/db/migrate.ts --baseline` を1回実行し、既存DBをベースライン適用済みとして記録する（テーブルには触れない）。旧Alembicが最新版 `c7d8e9f0a1b2` まで適用されていないと（`alembic_version` が無い場合も）エラーで止まり、何も記録しない。その場合は旧Pythonの `alembic upgrade head` を済ませてからやり直す。安定したら `alembic_version` を消す。

戻すときは手順3を、直前の Python イメージと `APP_MODULE=stock.mcp.app:app`・ジョブごとの `--command=python` で逆に行う。Pythonのモジュール名はジョブ名と違いアンダースコアなので取り違えない（`recalc-holdings` → `--args=-m,stock.jobs.recalc_holdings`、`update-and-notify` → `--args=-m,stock.jobs.update_and_notify`）。そのうえで`infra/` と PR を戻す。DB のスキーマは変えていないので戻さなくてよい。

## Artifact Registry の初回 import

既存の `cloud-run-source-deploy` リポを OpenTofu 管理下に取り込む（既に Cloud Build が自動作成済みのため、新規作成ではなく import）:

```bash
cd infra
set -a; source .env; set +a
tofu import google_artifact_registry_repository.api \
  projects/$TF_VAR_project_id/locations/$TF_VAR_region/repositories/$TF_VAR_artifact_registry_repo_id
tofu plan   # 破壊的差分が無いことを確認
tofu apply
```

## 全削除（やり直したいとき）

```bash
cd infra
tofu destroy
```

これは Service / Jobs / Scheduler / SA / IAM を全部消す。Secret Manager のシークレット本体は OpenTofu 管理外なので消えない。

---

# トラブルシュート

| 症状 | 原因 / 対応 |
|---|---|
| `tofu plan` で `Error: Provider produced inconsistent final plan` | Provider バージョン更新で挙動が変わった可能性。`tofu init -upgrade` で再 init |
| `tofu apply` で IAM 反映エラー | 数分置いて再 apply。Google Cloud 側の IAM 反映遅延 |
| `Error: No value for required variable` (TF_VAR_xxx 系) | `.env` を読み込んでいない。`set -a; source .env; set +a` を実行 |
| state ロック取得失敗 | 別端末で `tofu plan/apply` 中。終わるのを待つか、緊急時のみ `tofu force-unlock <LOCK_ID>` |
| `Error: Failed to get existing workspaces: querying Cloud Storage failed` | ADC が無い。`gcloud auth application-default login` をやり直す |
