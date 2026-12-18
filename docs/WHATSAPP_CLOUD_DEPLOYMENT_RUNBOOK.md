# VioleafyServer — WhatsApp Cloud Deployment & Rollback Runbook

## 1. Architecture Summary
- **Project**: `violeafybasket` | **Firestore DB**: `violeafydb` | **Bucket**: `violeafybasket.firebasestorage.app`
- **Services**:
  1. `violeafy-api` — Main CRM Express API (`server.ts`, Firebase Auth + Admin RBAC)
  2. `violeafy-whatsapp-worker` — Private Cloud Run (`src/cloud/workerServer.ts`, IAM/OIDC only, scale-to-zero supported via Cloud Scheduler)
  3. `violeafy-whatsapp-webhook` — Public Cloud Run (`src/cloud/webhookServer.ts`, Meta GET verify + POST HMAC-SHA256 ingress)
  4. `violeafy-whatsapp-events` — Private Cloud Run (`src/cloud/eventsServer.ts`, Pub/Sub push receiver for delivery statuses & inbound STOP opt-outs)

## 2. Recipient Group Business Rules
- **Customers tab (`GET /api/whatsapp/customers`)**: Lists **all** records in Firestore `customers`.
- **Leads tab (`GET /api/whatsapp/leads`)**: Lists **only** records in Firestore `leads` whose unique `leadId` does **not** exist in `customers.leadId` or `customers.leadslinkid`.
- **Separate Groups & Deduplication**: Both groups are managed separately in UI & API (`recipients: [{ sourceType: 'customer' | 'lead', sourceId }]`), validated server-side via `resolveRecipientEligibility`, and deduplicated by normalized E.164 phone per campaign.

## 3. Pre-Deployment Checklist (Staging First)
1. **Verify Secret Manager Secrets** (never recreate or reveal):
   - Reuse existing `WHATSAPP_APP_SECRET` and `WHATSAPP_WEBHOOK_VERIFY_TOKEN`.
   - Populate `WHATSAPP_ACCESS_TOKEN` (from permanent System User token) and `WHATSAPP_SUPPRESSION_HMAC_KEY` (32+ random bytes).
2. **Pin Meta Graph API Version**:
   - Set `WHATSAPP_GRAPH_API_VERSION=v22.0` (replacing legacy `v17.0` in `global/config.whatsappApiUrl`).
   - Set `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_WABA_ID`, `FIRESTORE_DATABASE_ID=violeafydb`, `WHATSAPP_DEFAULT_TIMEZONE=Asia/Kolkata`.
3. **Deploy Firestore Indexes & Rules**:
   ```bash
   firebase deploy --only firestore:indexes,firestore:rules,storage
   ```
4. **Deploy Cloud Run Services & Scheduler (Staging)**:
   - Apply `infra/terraform/whatsapp_cloud.tf` with staging variables.
   - Verify `WHATSAPP_DRY_RUN=true` during staging validation.
   - Verify Cloud Scheduler OIDC tick returns HTTP 200 on `/internal/whatsapp/scheduler/tick`.
5. **Deploy Firebase Hosting Rewrites**:
   ```bash
   npm run build
   firebase deploy --only hosting
   ```
   Confirm `firebase.json` routes `/api/whatsapp/webhook` -> `violeafy-whatsapp-webhook` and `/api/**` -> `violeafy-api` before the `** -> /index.html` SPA catch-all.
   - **Meta Developer Dashboard Webhook Callback URL**: `https://www.vionaturescience.in/api/whatsapp/webhook`

## 4. Controlled Production Cutover
1. Disable legacy in-process worker (`WHATSAPP_WORKER_DISABLED=true` on `violeafy-api`) before enabling Cloud Scheduler on `violeafy-whatsapp-worker`.
2. Reconcile any in-flight `scheduled`/`processing` campaigns via `POST /internal/whatsapp/reconcile` without resetting terminal states.
3. Run a controlled test send to an approved internal test recipient.
4. Rotate the legacy token previously stored in `global/config.whatsappToken` and remove the plaintext field once `tokenSource === 'secret_manager_env'` is confirmed via `GET /api/whatsapp/health`.

## 5. Rollback Procedure
1. Pause Cloud Scheduler job `whatsapp-marketing-scheduler-tick`.
2. Revert Firebase Hosting release via `firebase hosting:rollback`.
3. If needed, temporarily re-enable `WHATSAPP_WORKER_DISABLED=false` on the previous `violeafy-api` revision.
4. Never delete `whatsappSuppressions`, `whatsappConsentHistory`, or active `whatsappCampaigns` during rollback.
