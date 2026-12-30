resource "google_cloud_run_v2_job" "jobs" {
  for_each = local.jobs

  name                = each.key
  location            = var.region
  deletion_protection = false

  template {
    task_count = 1

    template {
      service_account = google_service_account.jobs_runtime.email
      timeout         = "1800s"
      max_retries     = each.value.max_retries

      containers {
        image   = var.image_uri
        command = ["node"]
        args    = [each.value.script]

        resources {
          limits = {
            cpu    = "1"
            memory = "512Mi"
          }
        }

        # Cloud Run Jobs は HTTP 経由の認証を持たないため、CF_ACCESS_* を必須にする
        # ENVIRONMENT=production は付けない（ログ形式は ENVIRONMENT に依らず JSON）。
        env {
          name  = "DB_USER"
          value = var.db_user
        }
        env {
          name  = "DB_HOST"
          value = var.db_host
        }
        env {
          name  = "DB_PORT"
          value = var.db_port
        }
        env {
          name  = "DB_NAME"
          value = var.db_name
        }
        env {
          name = "DB_PASSWORD"
          value_source {
            secret_key_ref {
              secret  = data.google_secret_manager_secret.all[var.db_password_secret].secret_id
              version = "latest"
            }
          }
        }

        dynamic "env" {
          for_each = local.jobs_secrets
          content {
            name = env.value
            value_source {
              secret_key_ref {
                secret  = data.google_secret_manager_secret.all[env.value].secret_id
                version = "latest"
              }
            }
          }
        }
      }
    }
  }

  # Secret Manager の IAM 伝播待ち（eventual consistency）の前に新リビジョンが起動して
  # secretAccessor 権限不足で失敗するのを防ぐ。
  depends_on = [google_secret_manager_secret_iam_member.jobs_runtime]

  lifecycle {
    # main への push で api-cd.yml（gcloud run jobs update）が image を更新するため
    # Terraform 側は image とラベルを無視する。
    ignore_changes = [
      template[0].template[0].containers[0].image,
      template[0].labels,
      labels,
      client,
      client_version,
    ]
  }
}

# Scheduler が Job を起動するための invoker 権限（各 Job に個別付与）
resource "google_cloud_run_v2_job_iam_member" "scheduler_invoker" {
  for_each = local.jobs

  project  = google_cloud_run_v2_job.jobs[each.key].project
  location = google_cloud_run_v2_job.jobs[each.key].location
  name     = google_cloud_run_v2_job.jobs[each.key].name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${google_service_account.jobs_invoker.email}"
}
