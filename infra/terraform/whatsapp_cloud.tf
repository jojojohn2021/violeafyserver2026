# VioleafyServer — Google Cloud WhatsApp Integration Infrastructure (Terraform)
# Target Project: violeafybasket | Named Firestore DB: violeafydb
# IMPORTANT: Do NOT run `terraform apply` against production without explicit authorization.
# Existing secrets WHATSAPP_APP_SECRET and WHATSAPP_WEBHOOK_VERIFY_TOKEN are referenced via `data` blocks (never overwritten).

terraform {
  required_version = ">= 1.6.0"
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = ">= 5.30.0"
    }
  }
}

variable "project_id" {
  type    = string
  default = "violeafybasket"
}

variable "region" {
  type    = string
  default = "asia-south1"
}

variable "firestore_database_id" {
  type    = string
  default = "violeafydb"
}

variable "storage_bucket" {
  type    = string
  default = "violeafybasket.firebasestorage.app"
}

variable "container_image" {
  type        = string
  description = "Artifact Registry image URI built by Cloud Build"
}

provider "google" {
  project = var.project_id
  region  = var.region
}

# ==============================================================================
# 1. Existing Secret Manager Secrets (READ-ONLY data sources; never recreated)
# ==============================================================================
data "google_secret_manager_secret" "whatsapp_app_secret" {
  secret_id = "WHATSAPP_APP_SECRET"
}

data "google_secret_manager_secret" "whatsapp_webhook_verify_token" {
  secret_id = "WHATSAPP_WEBHOOK_VERIFY_TOKEN"
}

data "google_secret_manager_secret" "whatsapp_access_token" {
  secret_id = "WHATSAPP_ACCESS_TOKEN"
}

data "google_secret_manager_secret" "whatsapp_suppression_hmac_key" {
  secret_id = "WHATSAPP_SUPPRESSION_HMAC_KEY"
}

# ==============================================================================
# 2. Dedicated Least-Privilege Service Accounts (No Owner/Editor Grants)
# ==============================================================================
resource "google_service_account" "api_sa" {
  account_id   = "violeafy-api-sa"
  display_name = "Violeafy CRM API Runtime SA"
}

resource "google_service_account" "worker_sa" {
  account_id   = "violeafy-wa-worker-sa"
  display_name = "Violeafy WhatsApp Worker SA"
}

resource "google_service_account" "webhook_sa" {
  account_id   = "violeafy-wa-webhook-sa"
  display_name = "Violeafy WhatsApp Webhook Ingress SA"
}

resource "google_service_account" "events_sa" {
  account_id   = "violeafy-wa-events-sa"
  display_name = "Violeafy WhatsApp Event Processor SA"
}

resource "google_service_account" "invoker_sa" {
  account_id   = "violeafy-wa-invoker-sa"
  display_name = "Violeafy Scheduler/Tasks/PubSub OIDC Invoker SA"
}

# ==============================================================================
# 3. Pub/Sub Topic + Dead-Letter Topic for Durable Webhook Processing
# ==============================================================================
resource "google_pubsub_topic" "webhook_dlq" {
  name = "whatsapp-webhook-events-dlq"
}

resource "google_pubsub_topic" "webhook_events" {
  name = "whatsapp-webhook-events"
}

# ==============================================================================
# 4. Cloud Tasks Queues (Marketing, Transactional, Activation, Maintenance)
# ==============================================================================
resource "google_cloud_tasks_queue" "marketing_dispatch" {
  name     = "whatsapp-marketing-dispatch"
  location = var.region
  rate_limits {
    max_dispatches_per_second = 5
    max_concurrent_dispatches = 5
  }
  retry_config {
    max_attempts       = 4
    min_backoff        = "30s"
    max_backoff        = "1800s"
    max_doublings      = 5
  }
}

resource "google_cloud_tasks_queue" "transactional_dispatch" {
  name     = "whatsapp-transactional-dispatch"
  location = var.region
  rate_limits {
    max_dispatches_per_second = 10
    max_concurrent_dispatches = 10
  }
  retry_config {
    max_attempts  = 5
    min_backoff   = "10s"
    max_backoff   = "300s"
    max_doublings = 4
  }
}

resource "google_cloud_tasks_queue" "campaign_activation" {
  name     = "whatsapp-campaign-activation"
  location = var.region
  rate_limits {
    max_dispatches_per_second = 2
    max_concurrent_dispatches = 2
  }
}

resource "google_cloud_tasks_queue" "maintenance" {
  name     = "whatsapp-maintenance"
  location = var.region
  rate_limits {
    max_dispatches_per_second = 1
    max_concurrent_dispatches = 1
  }
}

# ==============================================================================
# 5. Cloud Scheduler (1-minute tick -> Private Cloud Run Worker via OIDC)
# ==============================================================================
resource "google_cloud_scheduler_job" "whatsapp_worker_tick" {
  name        = "whatsapp-marketing-scheduler-tick"
  description = "Triggers private violeafy-whatsapp-worker every minute across scale-to-zero"
  schedule    = "* * * * *"
  time_zone   = "Asia/Kolkata"
  region      = var.region

  http_target {
    http_method = "POST"
    uri         = "https://violeafy-whatsapp-worker-347630935812.asia-south1.run.app/internal/whatsapp/scheduler/tick"
    oidc_token {
      service_account_email = google_service_account.invoker_sa.email
      audience              = "https://violeafy-whatsapp-worker-347630935812.asia-south1.run.app"
    }
  }
}
