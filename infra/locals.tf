locals {
  # Cloud Run Jobs 一覧。
  # キーが Cloud Run Job 名。script はイメージ内のスクリプトのパス（node <path> で起動。作業ディレクトリは /app）。
  # max_retries は、やり直しても結果が変わらない（冪等な）ジョブだけ 1 にする。
  # update-and-notify は一部銘柄の失敗でも履歴保存・Slack送信の後に終了コード1になるため、
  # やり直すと履歴の重複と二重通知になる。失敗はログで確かめ、必要なら手で実行する。
  # ジョブを増やすときはここに 1 行追加し、schedules にも追加する。
  jobs = {
    "recalc-holdings"   = { script = "src/api/src/jobs/recalc-holdings.ts", max_retries = 1 }
    "update-and-notify" = { script = "src/api/src/jobs/update-and-notify.ts", max_retries = 0 }
  }

  # Cloud Scheduler の cron 式 (Asia/Tokyo)。
  schedules = {
    "recalc-holdings"   = "0 7 * * *"
    "update-and-notify" = "30 7 * * 6"
  }

  # DB のパスワードは環境変数名とシークレット名が一致しないため、下の一覧とは別に扱う。
  # 読み取り権限は、接続を postgres に戻せるよう DB_PASSWORD にも残している。戻す必要が無くなったら外す。
  db_password_secrets = toset(["DB_PASSWORD", var.db_password_secret])

  # Service / Jobs 共通の Secret Manager シークレット名。
  # Service と Jobs で参照するシークレットは部分的に違うので、それぞれ定数化する。
  # OPENAI_API_KEY は Gemini 移行後のデプロイ完了まで一時併存させ、稼働確認後に削除する。
  service_secrets = [
    "JQUANTS_API_KEY",
    "ALPHAVANTAGE_API_KEY",
    "TIINGO_API_KEY",
    "SLACK_BOT_TOKEN",
    "GEMINI_API_KEY",
    "OPENAI_API_KEY",
  ]

  # MCPは参照系ツールだけを提供する。get_price_historyが株価を外部APIから取得するため、
  # その取得元（日本株はJ-Quants、米国株はTiingo）のキーだけを渡す。
  mcp_secrets = [
    "JQUANTS_API_KEY",
    "TIINGO_API_KEY",
  ]

  jobs_secrets = [
    "SLACK_BOT_TOKEN",
    "JQUANTS_API_KEY",
    "ALPHAVANTAGE_API_KEY",
    "TIINGO_API_KEY",
    "GEMINI_API_KEY",
    "OPENAI_API_KEY",
  ]

  all_secrets = setunion(local.service_secrets, local.mcp_secrets, local.jobs_secrets, local.db_password_secrets)

  # CD 用リソースの ID。環境ごとに変える必要がないため variable ではなく local。
  artifact_registry_image_name = "investlogix/investlogix-api"
  deployer_sa_id               = "investlogix-deployer"
  wif_pool_id                  = "github-actions-pool"
  wif_provider_id              = "github-actions-provider"

  image_base = "${var.region}-docker.pkg.dev/${var.project_id}/${var.artifact_registry_repo_id}/${local.artifact_registry_image_name}"
}
