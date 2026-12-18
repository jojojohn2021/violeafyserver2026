# LeafyServer — WhatsApp Marketing Setup & Deployment Guide

## 1. Overview
The **WhatsApp Marketing** module provides administrator-only template campaign scheduling, explicit WhatsApp marketing opt-in consent enforcement, immutable versioned template header image management, a persistent Firestore-backed lease worker, and HMAC-SHA256 signed Meta Cloud API webhook tracking.

## 2. Required Environment Variables (Server Only)
Configure these in your server runtime (`.env` locally, or Cloud Run / Secret Manager in staging/production). **Never store webhook secrets or Meta App Secrets in client-readable Firestore documents.**

| Variable | Required | Description |
|---|---|---|
| `WHATSAPP_WEBHOOK_VERIFY_TOKEN` | Yes (for webhooks) | Secret string used by `GET /api/whatsapp/webhook` to verify Meta webhook subscription challenges. |
| `WHATSAPP_APP_SECRET` | Yes (for webhooks) | Meta App Secret used by `POST /api/whatsapp/webhook` to verify `X-Hub-Signature-256` against the raw request body. |
| `WHATSAPP_MARKETING_DRY_RUN` | Optional (`true`/`false`) | Set to `true` in development/staging to prevent live Meta message dispatches. |
| `WHATSAPP_WORKER_DISABLED` | Optional (`true`/`false`) | Set to `true` if you prefer triggering `/api/whatsapp/worker/tick` exclusively via Cloud Scheduler instead of the in-process polling loop. |
| `WHATSAPP_WORKER_POLL_MS` | Optional (default `30000`) | Polling interval (ms, minimum `10000`) for the persistent Firestore-backed worker. |
| `WHATSAPP_CONCURRENCY` | Optional (default `3`) | Max concurrent Meta API requests per campaign (clamped `1..10`). |

## 3. Firestore `global/config` Credentials & Template Mapping
The server reads these three string fields from `global/config` (never returned in plaintext to clients; displayed as star-marked `****************` non-editable fields in **Setup**):
- `whatsappToken` — Meta WhatsApp Business Cloud API Bearer token
- `whatsappPhoneId` — Meta WhatsApp Business Phone Number ID
- `whatsappApiUrl` — Must be `https://graph.facebook.com/v17.0` (or newer Graph version on `graph.facebook.com`)

### Approved Meta Template Mapping
Internal identifiers (e.g. `whatsappTemplate_Festival_Christmas`) are **not** assumed to be valid Meta template names. Before sending or scheduling any of the 13 templates:
1. Open **WhatsApp Marketing → Setup** as an Admin.
2. Enter the exact Meta-approved lowercase template name (e.g., `leafymart_christmas_offer`), approved language code (e.g., `en`), and whether the template supports an image header.
3. Click **Save** and upload a JPEG or PNG header image (≤ 5 MB).

The 13 image fields (`imgwhatsappTemplate_...`) are conditionally initialized as empty strings (`""`) via a Firestore transaction without overwriting existing values or unrelated fields; unexpected non-string types are flagged instead of silently replaced.

## 4. Explicit Customer Consent Schema
This repository did not previously store WhatsApp marketing opt-in consent on `customers` documents. Consent is **never assumed**:
- `whatsappMarketingOptIn: boolean` (must be `true` to be eligible)
- `whatsappMarketingOptOut: boolean` (must not be `true`)
- `whatsappMarketingConsentAt: string | null` (ISO UTC timestamp)
- `whatsappMarketingConsentSource: string | null`

Admins can record explicit opt-in or opt-out in the **Schedule** tab (or via `POST /api/whatsapp/customers/:customerId/consent`). Consent is rechecked live in Firestore immediately before every Meta API dispatch; customers who opt out after scheduling are marked `skipped`.

## 5. Persistent Scheduler & Deployment Architecture
- **Same Queue for Immediate & Scheduled**: Both `POST /api/whatsapp/send` (`scheduledAt = now`) and `POST /api/whatsapp/schedule` write to `whatsappCampaigns/{campaignId}` in `preparing` → batched `recipients` → `scheduled`.
- **Worker Execution**:
  - **Continuous Node.js / Cloud Run (`min-instances >= 1`)**: `server.ts` runs the lease-based Firestore worker every `WHATSAPP_WORKER_POLL_MS` (default 30s).
  - **Cloud Scheduler (recommended for scale-to-zero)**: Set `WHATSAPP_WORKER_DISABLED=true` and configure a Cloud Scheduler job (every 1 minute) calling `POST https://<your-server>/api/whatsapp/worker/tick` with an authenticated admin OIDC/ID token.
- **Lease Recovery & Ambiguous Outcomes**: Expired campaign and recipient leases are automatically recovered after restart. Network timeouts after dispatch mark the recipient `unknown` (rather than blindly retrying) so webhooks can reconcile the true outcome.

## 6. Meta Webhook Setup
1. In Meta Developer Portal → WhatsApp → Configuration → Webhook:
   - Callback URL: `https://www.vionaturescience.in/api/whatsapp/webhook`
   - Verify Token: exact value of `WHATSAPP_WEBHOOK_VERIFY_TOKEN`
2. Subscribe to the **`messages`** field (delivers `sent`, `delivered`, `read`, `failed` status events).
3. All events are signature-verified against `req.rawBody` (`X-Hub-Signature-256`), persisted in `whatsappWebhookEvents` before acknowledgement, deduplicated, and applied monotonically without regressing `delivered`/`read` milestones.

## 7. Security Rules, Indexes & Staging Deployment
**Do not deploy to production without explicit approval.** Test in Firebase Emulator / staging first:
1. Deploy Firestore rules (`firestore.rules` denies client reads/writes on `global/*`, `whatsappCampaigns/*`, `whatsappCampaignIdempotency/*`, `whatsappMessageLookup/*`, `whatsappWebhookEvents/*`):
   ```bash
   firebase deploy --only firestore:rules
   ```
2. Deploy Firestore composite indexes (`firestore.indexes.json`):
   ```bash
   firebase deploy --only firestore:indexes
   ```
3. Deploy Storage rules (`storage.rules` allows public read on `whatsappMarketing/{templateId}/{fileName}` and denies direct client writes):
   ```bash
   firebase deploy --only storage
   ```
4. **Data Retention**: Schedule periodic cleanup of `whatsappWebhookEvents` (e.g., 90 days) and completed `whatsappCampaigns` recipient logs per your privacy policy.
