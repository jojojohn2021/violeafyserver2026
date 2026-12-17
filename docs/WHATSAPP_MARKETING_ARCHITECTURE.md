# LeafyServer — WhatsApp Marketing Module Architecture Audit

> **Audit Scope & Integrity Notice:** This document is a strictly read-only technical audit of the existing **WhatsApp Marketing** module in `d:\Violeafyserver` (`leafyserver`). Every file path, symbol name, line number, collection schema, and limitation below is verified directly against the current repository. No application code, database schemas, or live configurations were modified during this audit, and no actual secrets or access tokens are exposed.

---

## Table of Contents

1. [Architecture Overview](#1-architecture-overview)
2. [Meta WhatsApp Integration](#2-meta-whatsapp-integration)
3. [Webhook Architecture](#3-webhook-architecture)
4. [Database Architecture](#4-database-architecture)
5. [Campaign Management](#5-campaign-management)
6. [WhatsApp Template Management](#6-whatsapp-template-management)
7. [Contact Management](#7-contact-management)
8. [Frontend Architecture](#8-frontend-architecture)
9. [Backend Architecture](#9-backend-architecture)
10. [End-to-End Data Flows](#10-end-to-end-data-flows)
11. [Configuration and Deployment](#11-configuration-and-deployment)
12. [Security and Compliance](#12-security-and-compliance)
13. [Current Implementation Status](#13-current-implementation-status)
14. [Technical Gaps and Risks](#14-technical-gaps-and-risks)
15. [Recommendations](#15-recommendations)

---

## 1. Architecture Overview

### 1.1 Current System Architecture
The **WhatsApp Marketing** module is embedded inside the monolithic **LeafyServer** CRM/e-commerce application (`server.ts` + React SPA). It supports two runtime modes:
1. **Full-Stack Node.js Mode (`npm run dev` / `node dist/server.cjs` / Firebase App Hosting / Cloud Run):** Express serves both the SPA and `/api/whatsapp/*` endpoints, runs an in-process Firestore-backed polling worker (`setInterval`), enforces server-side Firebase ID token + Admin RBAC checks, reads Meta credentials strictly server-side from Firestore `global/config`, validates uploaded images via binary magic bytes, and processes HMAC-SHA256 signed Meta webhooks.
2. **Static Hosting Fallback Mode (`firebase.json` Hosting SPA / standalone Vite):** Because `firebase.json` rewrites `**` to `/index.html` without proxying `/api/**` to a Node.js backend, `src/utils/apiFetch.ts` intercepts `text/html` responses on `/api/*` calls and synthesizes a `404` JSON response (`code: "STATIC_DEPLOYMENT"`). `src/utils/whatsappMarketingApi.ts` catches this and falls back to direct client-side Firestore/Storage operations for UI management, while **actual Meta Cloud API dispatch and webhooks still strictly require a running Node.js server**.

### 1.2 Technology Stack
| Layer | Technology | Repository Reference |
|---|---|---|
| Frontend Framework | React 19 + TypeScript + Tailwind CSS v4 + Lucide Icons | `package.json`, `src/components/WhatsAppMarketingView.tsx` |
| Bundler / Build | Vite 6 (`vite build`) + `esbuild` (`dist/server.cjs`) | `package.json:L12` |
| Backend Runtime | Node.js `>=22`, Express `4.21.2`, Multer `1.4.5-lts.1` | `package.json:L7-L29`, `server.ts` |
| Database | Cloud Firestore (named database `violeafydb`) | `firebase-admin.ts:L11`, `firebase.json:L4` |
| Object Storage | Firebase Storage (`violeafybasket.firebasestorage.app`) | `firebase-admin.ts:L12`, `storage.rules` |
| Authentication | Firebase Authentication (ID Tokens verified via Admin SDK) | `server.ts:L48-L62`, `src/services/whatsappMarketingService.ts:L1856-L1885` |
| External Messaging API | Meta WhatsApp Business Cloud API (Graph API) | `src/services/whatsappMarketingService.ts:L381-L416, L1105-L1180` |
| Test Runner | Node built-in `node:test` + `tsx` | `tests/whatsappMarketing.test.ts` |

### 1.3 Module Directory Structure & Responsibilities
| File Path | Responsibility |
|---|---|
| `src/services/whatsappMarketingService.ts` | Core backend service: 13-template allowlist, phone E.164 normalization, consent checks, magic-byte image validation, `global/config` conditional migration, Meta payload builder, campaign creation, lease-based worker, cancellation, counter reconciliation, signed Meta webhook handler, and Express route registration. |
| `src/utils/whatsappMarketingApi.ts` | Frontend API client: server-first `/api/whatsapp/*` calls with automatic `STATIC_DEPLOYMENT` direct Firestore/Storage fallback. |
| `src/components/WhatsAppMarketingView.tsx` | Admin-only UI with two tabs (**Schedule** and **Setup**), paginated multi-select customer table, template selector/preview, confirmation modal, campaign history table, and paginated recipient results modal. |
| `server.ts` | Express bootstrap, `express.json` `rawBody` capture (`L34-L41`), and `registerWhatsAppMarketingRoutes(...)` mounting (`L781-L788`). |
| `src/App.tsx` | Left sidebar navigation (`whatsapp_marketing`), Admin-only gating (`L171`, `L193`, `L466-L468`). |
| `src/utils/securityCatalog.ts` | RBAC module registration (`WhatsApp Marketing`, `L245-L254`, Admin-only default permissions). |
| `src/types.ts` | TypeScript interfaces for `WhatsAppMarketingCampaign`, `WhatsAppMarketingRecipient`, `WhatsAppMarketingTemplateItem`, `WhatsAppMarketingMaskedConfig`, and explicit consent fields on `CustomerPerformance` (`L285-L290`, `L1683-L1825`). |
| `src/components/BrandCustomizer.tsx` | Migrated `whatsappTemplateleadaddImage` consumer using `/api/whatsapp/lead-image` (`L51-L114`). |
| `firestore.rules`, `storage.rules`, `firestore.indexes.json` | Security rules and composite indexes for `whatsappCampaigns`, `recipients`, `global/config`, and `whatsappMarketing/*`. |
| `tests/whatsappMarketing.test.ts` | 7 acceptance test suites with in-memory transactional Firestore/Storage mocks (no live Meta calls). |
| `WHATSAPP_MARKETING_README.md` | Operational setup and deployment guide. |

### 1.4 Dependencies on Other Application Modules
- **Customer Directory (`customers` collection):** Read for recipient selection, phone extraction, and live pre-dispatch consent verification; updated with `whatsappMarketingOptIn`, `whatsappMarketingOptOut`, `whatsappMarketingConsentAt`, and `whatsappMarketingConsentSource`.
- **Global Settings (`global/config`):** Shared with transactional order notifications (`src/services/whatsappService.ts`), SMTP email (`src/services/emailService.ts`), and `BrandCustomizer.tsx`.
- **RBAC / Auth (`users` collection + `src/utils/securityCatalog.ts` + `src/store.tsx`):** Uses `currentUser.role === 'Admin'` and `hasAccess('WhatsApp Marketing', 'read')` on the frontend, and Firebase ID token + `users/{uid}.role === 'Admin'` (or custom claim `admin === true`) on the backend.
- **Coexistence with Legacy Module:** A separate legacy **WhatsApp Automation** module (`src/components/WhatsAppIntegrationView.tsx` and `src/services/whatsappService.ts`) exists in the repository for transactional order-stage alerts (`whatsapp_templates`, `whatsapp_sequences`, `whatsapp_messages`). **WhatsApp Marketing** is decoupled from those legacy collections and uses `whatsappCampaigns` instead.

### 1.5 High-Level Architecture Diagram

```mermaid
flowchart LR
    subgraph Client["React SPA (Vite / Firebase Hosting)"]
        UI["WhatsAppMarketingView.tsx\n(Schedule & Setup Tabs)"]
        API["whatsappMarketingApi.ts\n(Server-First + Static Fallback)"]
        AF["apiFetch.ts\n(Bearer Firebase ID Token)"]
        UI --> API --> AF
    end

    subgraph Server["Node.js Express Server (server.ts / dist/server.cjs)"]
        AUTH["requireWhatsAppMarketingAdmin\n(Firebase Auth + Admin Role)"]
        ROUTES["/api/whatsapp/* Endpoints\n(whatsappMarketingService.ts)"]
        WH["GET/POST /api/whatsapp/webhook\n(HMAC-SHA256 rawBody)"]
        WORKER["In-Process Lease Worker\n(setInterval + /worker/tick)"]
        AUTH --> ROUTES
    end

    subgraph Firebase["Firebase (Project: violeafybasket / DB: violeafydb)"]
        FS[("Cloud Firestore\nglobal/config\ncustomers\nwhatsappCampaigns/*/recipients\nwhatsappCampaignIdempotency\nwhatsappMessageLookup\nwhatsappWebhookEvents")]
        ST[("Firebase Storage\nwhatsappMarketing/{templateId}/{version}.{ext}")]
    end

    subgraph Meta["Meta Platforms"]
        CLOUD["WhatsApp Business Cloud API\nhttps://graph.facebook.com/{ver}/{phoneId}/messages"]
    end

    AF -->|HTTPS + Bearer Token| AUTH
    API -.->|"Static Hosting Fallback\n(Blocked if strict rules deployed)"| FS
    API -.->|"Static Hosting Fallback"| ST
    ROUTES --> FS
    ROUTES --> ST
    WORKER -->|Transactional Leases| FS
    WORKER -->|POST Template Message| CLOUD
    CLOUD -->|HTTPS Image Fetch| ST
    CLOUD -->|Signed Status Webhooks| WH
    WH --> FS
```

---

## 2. Meta WhatsApp Integration

### 2.1 WhatsApp Business Cloud API Integration
- **Implementation:** `defaultMetaDispatcher` (`src/services/whatsappMarketingService.ts:L1105-L1180`) sends HTTP `POST` requests using native Node.js `fetch` with a 15-second `AbortController` timeout.
- **Dry-Run Safeguard:** If `process.env.WHATSAPP_MARKETING_DRY_RUN === 'true'`, live HTTP dispatch is blocked and returns `{ outcome: 'permanent_error', errorCode: 'DRY_RUN_BLOCKED' }` (`L1111-L1117`).
- **Payload Construction:** `buildMetaTemplateMessagePayload` (`L599-L645`) constructs standard `messaging_product: "whatsapp"`, `type: "template"` payloads with optional `header` (`type: "image"`, `image.link`) and optional `body` (`type: "text"`, supporting both positional and Meta named `parameter_name` variables).

### 2.2 Meta App, WABA & Phone Number ID Management
- **Phone Number ID (`whatsappPhoneId`):** Stored in Firestore `global/config` as a numeric string (`5–30` digits validated by `/^[0-9]{5,30}$/` in `buildMetaMessagesEndpoint`, `L388`).
- **WABA ID:** **Not stored** in `global/config` or environment variables. Consequently, the system cannot programmatically list, create, or sync templates from Meta's `/{waba_id}/message_templates` API.
- **Meta App Secret (`WHATSAPP_APP_SECRET`):** Read from server environment variables (`L2391`) strictly for webhook signature verification (`X-Hub-Signature-256`).

### 2.3 Access Token Management & Expiration
- **Storage:** `whatsappToken` is stored as a plaintext string field in Firestore `global/config`.
- **Usage:** Attached as `Authorization: Bearer ${token}` on outbound Cloud API requests (`L1127`).
- **Exposure Controls:** Never returned by `/api/whatsapp/templates` (replaced with `'****************'`, `L540-L553`), redacted from error strings via `sanitizeErrorMessage` (`L419-L428`), and never logged.
- **Expiration / Rotation:** **Not implemented.** There is no automated token refresh, expiration tracking, or expiry alert. If a temporary token expires, dispatches fail with Meta OAuth errors until manually replaced in `global/config`.

### 2.4 API Endpoints & Versions
- **Endpoint Builder:** `buildMetaMessagesEndpoint(apiUrlRaw, phoneIdRaw)` (`L381-L416`):
  - Enforces `https:` protocol and strict host allowlist (`graph.facebook.com`, `L130`).
  - Strips trailing slashes and accidental duplicate `/{phoneId}` or `/messages` segments.
  - Defaults version path to `/v19.0` if `whatsappApiUrl` has no path; otherwise preserves the configured version (observed in `global/config` as `v17.0`).
  - Final URL shape: `https://graph.facebook.com/{version}/{phoneId}/messages`.

### 2.5 Authentication & Authorization Mechanisms
- **Outbound to Meta:** Static Bearer token (`whatsappToken`).
- **Inbound Admin API:** Firebase ID token (`Authorization: Bearer <idToken>`) verified via `adminAuth.verifyIdToken(...)`, followed by Admin role check (`decoded.admin === true || decoded.role === 'Admin'` OR Firestore `users/{uid}.role === 'admin'`, `L1856-L1885`).

---

## 3. Webhook Architecture

### 3.1 Callback URL & Route
- **Verification Route:** `GET /api/whatsapp/webhook` (`src/services/whatsappMarketingService.ts:L2370-L2386`).
- **Event Ingestion Route:** `POST /api/whatsapp/webhook` (`src/services/whatsappMarketingService.ts:L2389-L2408`).
- **Accessibility Requirement:** Must be reachable over public HTTPS on the Node.js Express server (not static Firebase Hosting).

### 3.2 Verification & Signature Validation
- **GET Challenge Verification:** Checks `hub.mode === 'subscribe'` and compares `hub.verify_token` against `process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN` using `crypto.timingSafeEqual` (`L2370-L2386`). Returns `200` with `hub.challenge` or `403 Forbidden`.
- **Raw Body Capture:** `server.ts:L35-L41` configures `express.json({ limit: "50mb", verify: (req, _res, buf) => { req.rawBody = buf; } })`.
- **POST Signature Validation:** `verifyMetaWebhookSignature(rawBody, sigHeader, appSecret)` (`L1607-L1628`) validates `x-hub-signature-256` (`sha256=<64 hex chars>`) via `crypto.createHmac('sha256', appSecret).update(rawBody)` and `crypto.timingSafeEqual`. Invalid/missing signatures return `401`.

### 3.3 Event Processing, Deduplication & Status Transitions
- **Processor:** `processMetaWebhookPayload(db, body)` (`L1630-L1774`).
- **Durable Deduplication:** Computes `eventKey = sha256("${wamid}:${status}:${timestamp}").slice(0, 32)` and writes to `whatsappWebhookEvents/{eventKey}` inside a Firestore transaction **before** returning `200`. Duplicate deliveries are skipped (`deduplicated++`).
- **Correlation:** Looks up `whatsappMessageLookup/{wamid}` to resolve `{ campaignId, recipientId }`. Unmatched `wamid` events are persisted to `whatsappWebhookEvents/{eventKey}` with `matched: false` for later reconciliation (`L1661-L1674`).
- **Monotonic Cumulative Milestones:** Ranks `sent (1) < delivered (2) < read (3)` (`L143-L147`). Out-of-order events (e.g., `read` arriving before `delivered`) never regress recipient status and never double-increment `sentCount`, `deliveredCount`, or `readCount`. If `read` arrives first, both `deliveredAt`/`deliveredCount` and `readAt`/`readCount` are updated cumulatively.
- **Asynchronous Failures:** `status === 'failed'` records `lastErrorCode`, `lastErrorMessage` (sanitized), `failedAt`, and increments `failedCount` (and decrements `unknownCount` if reconciling an `unknown` send) without overwriting `delivered`/`read` milestones (`L1739-L1760`).
- **Incoming Customer Messages / Replies:** **Not implemented.** `processMetaWebhookPayload` only iterates `change.value.statuses`; `change.value.messages` (inbound replies, `STOP` keywords) is ignored.

### 3.4 Required Meta Developer Dashboard Configuration
1. **Callback URL:** `https://<deployed-express-origin>/api/whatsapp/webhook`
2. **Verify Token:** Exact match to server env `WHATSAPP_WEBHOOK_VERIFY_TOKEN`
3. **App Secret:** Configured in server env `WHATSAPP_APP_SECRET`
4. **Webhook Field Subscription:** Subscribe to **`messages`**

### 3.5 Webhook Sequence Diagram

```mermaid
sequenceDiagram
    participant Meta as Meta Cloud API
    participant Express as Express Server (/api/whatsapp/webhook)
    participant FS as Firestore (violeafydb)

    Note over Meta,Express: Subscription Verification
    Meta->>Express: GET /api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=...&hub.challenge=XYZ
    Express->>Express: timingSafeEqual(verify_token, WHATSAPP_WEBHOOK_VERIFY_TOKEN)
    Express-->>Meta: 200 OK (XYZ)

    Note over Meta,Express: Status Delivery Event
    Meta->>Express: POST /api/whatsapp/webhook (X-Hub-Signature-256 + JSON statuses)
    Express->>Express: verifyMetaWebhookSignature(req.rawBody, sig, WHATSAPP_APP_SECRET)
    alt Invalid Signature
        Express-->>Meta: 401 Unauthorized
    else Valid Signature
        Express->>FS: GET whatsappWebhookEvents/{eventKey}
        alt Already Processed
            Express-->>Meta: 200 OK (deduplicated)
        else New Event
            Express->>FS: GET whatsappMessageLookup/{wamid}
            alt Unmatched wamid
                Express->>FS: SET whatsappWebhookEvents/{eventKey} (matched: false)
                Express-->>Meta: 200 OK (unmatched retained)
            else Matched Campaign & Recipient
                Express->>FS: runTransaction: SET event + monotonic update recipient & campaign counters
                Express-->>Meta: 200 OK (processed)
            end
        end
    end
```

---

## 4. Database Architecture

All collections reside in Cloud Firestore named database **`violeafydb`** (`firebase-admin.ts:L11`).

### 4.1 Collections & Schemas

#### A. `global/config` (Existing Shared Document)
- **Server-only credential fields:** `whatsappToken` (string), `whatsappPhoneId` (string), `whatsappApiUrl` (string), `whatsappTemplateLanguage` (string).
- **13 Template name fields:** `whatsappTemplate_Festival_Christmas`, `whatsappTemplate_Festival_Happynewyear`, `whatsappTemplate_Festival_Onam`, `whatsappTemplate_Festival_Valentinesday`, `whatsappTemplate_Marketing_1`..`5`, `whatsappTemplate_Season_1`..`4` (string).
- **13 Template image URL fields:** `imgwhatsappTemplate_Festival_Christmas` .. `imgwhatsappTemplate_Season_4` (string; conditionally initialized to `""` via `ensureWhatsAppMarketingImageFields`).
- **Nested metadata map:** `whatsappTemplateMeta[templateId]` → `{ metaTemplateName, languageCode, supportsImageHeader, requiresBodyParameters, bodyParameterKeys[], imageStoragePath, imageUpdatedAt, updatedAt }`.
- **Unrelated shared fields:** SMTP config, alert emails/phones, `whatsappTemplateleadaddImage`, `epaymentprovider`, etc.

#### B. `customers/{customerId}` (Existing Collection — Extended with Consent Fields)
| Field | Type | Purpose |
|---|---|---|
| `name` | `string` | Customer display name (also used for `customerName` body param) |
| `mobileNumberpluscode` / `mobilenumberwithcountrycode` / `mobileNumber` | `string` | Source phone fields normalized to E.164 |
| `whatsappMarketingOptIn` | `boolean` | Explicit opt-in flag (required `=== true`; never assumed) |
| `whatsappMarketingOptOut` | `boolean` | Explicit opt-out flag (must not be `true`) |
| `whatsappMarketingConsentAt` | `string \| null` | ISO UTC timestamp of last consent change |
| `whatsappMarketingConsentSource` | `string \| null` | Origin of consent record (e.g. `admin_whatsapp_marketing_ui`) |

#### C. `whatsappCampaigns/{campaignId}`
| Field | Type | Meaning |
|---|---|---|
| `template` | `string` | Internal template identifier (1 of 13 allowlisted IDs) |
| `metaTemplateName`, `languageCode` | `string` | Immutable snapshot of Meta template name & language |
| `supportsImageHeader` | `boolean` | Snapshot of header media flag |
| `bodyParameterKeys` | `string[]` | Snapshot of body parameter mappings (positional or `param=value`) |
| `imageUrl`, `imageStoragePath` | `string` | Immutable versioned Storage URL & path snapshot |
| `scheduledAt` | `Timestamp` | UTC execution time |
| `timezone` | `string` | IANA timezone (default `Asia/Kolkata`) |
| `status` | `string` | `preparing \| scheduled \| processing \| completed \| partial_failed \| failed \| cancelled` |
| `totalCustomers`, `sentCount`, `failedCount`, `deliveredCount`, `readCount`, `skippedCount`, `cancelledCount`, `unknownCount` | `number` | Integer counters (`sent`/`delivered`/`read` are cumulative milestones) |
| `createdBy` | `string` | Authenticated Admin UID |
| `createdAt`, `updatedAt` | `Timestamp` | Server timestamps |
| `startedAt`, `completedAt`, `cancelledAt` | `Timestamp \| null` | Lifecycle timestamps |
| `idempotencyKey` | `string` | Unique submission key per admin |
| `leaseOwner`, `leaseUntil` | `string \| null`, `Timestamp \| null` | Distributed worker lease |
| `lastErrorCode`, `lastErrorMessage` | `string \| null` | Most recent sanitized failure summary |

#### D. `whatsappCampaigns/{campaignId}/recipients/{recipientId}`
- **Document ID:** Deterministic `rcp_${sha256(normalizedDigits).slice(0, 24)}` (`deterministicRecipientId`, `L200`) guaranteeing phone-level deduplication within a campaign.
- **Fields:** `customerId`, `name`, `mobileNumberpluscode`, `status` (`pending | processing | retry_wait | sent | delivered | read | failed | skipped | cancelled | unknown`), `attemptCount`, `nextAttemptAt`, `leaseOwner`, `leaseUntil`, `whatsappMessageId`, `lastErrorCode`, `lastErrorMessage`, `createdAt`, `updatedAt`, `sentAt`, `deliveredAt`, `readAt`, `failedAt`.

#### E. Supporting Operational Collections
- `whatsappCampaignIdempotency/{sha256(uid:key).slice(0,32)}`: `{ campaignId, createdBy, idempotencyKey, createdAt }` — prevents duplicate campaign creation on double-submit/retry.
- `whatsappMessageLookup/{whatsappMessageId}`: `{ campaignId, recipientId, customerId, createdAt }` — O(1) webhook correlation index by Meta `wamid`.
- `whatsappWebhookEvents/{sha256(wamid:status:ts).slice(0,32)}`: `{ whatsappMessageId, status, eventTimestamp, campaignId?, recipientId?, matched, errorCode?, errorMessage?, receivedAt }` — durable deduplication & unmatched event retention.

### 4.2 Composite Indexes (`firestore.indexes.json:L83-L115`)
| Collection / Group | Scope | Indexed Fields | Purpose |
|---|---|---|---|
| `whatsappCampaigns` | `COLLECTION` | `status ASC, scheduledAt ASC` | Query due scheduled/processing campaigns |
| `whatsappCampaigns` | `COLLECTION` | `status ASC, leaseUntil ASC` | Campaign lease recovery queries |
| `recipients` | `COLLECTION_GROUP` | `status ASC, nextAttemptAt ASC` | Retry-wait recipient queries |
| `recipients` | `COLLECTION_GROUP` | `status ASC, leaseUntil ASC` | Recipient expired-lease recovery |

### 4.3 Tenant / Organization Isolation
- **Single-tenant design:** There is no `tenantId` or `organizationId` field on any collection. The entire database serves one organization (`LeafyMart` / `Vio Nature Science`).

### 4.4 Entity Relationship Diagram (ERD)

```mermaid
erDiagram
    GLOBAL_CONFIG ||--o{ WHATSAPP_CAMPAIGNS : "snapshots template & imageUrl"
    CUSTOMERS ||--o{ CAMPAIGN_RECIPIENTS : "referenced by customerId"
    WHATSAPP_CAMPAIGNS ||--|{ CAMPAIGN_RECIPIENTS : "subcollection recipients"
    WHATSAPP_CAMPAIGNS ||--|| CAMPAIGN_IDEMPOTENCY : "deduped by uid+key"
    CAMPAIGN_RECIPIENTS ||--o| MESSAGE_LOOKUP : "indexed by wamid"
    MESSAGE_LOOKUP ||--o{ WEBHOOK_EVENTS : "correlates status events"

    GLOBAL_CONFIG {
        string id "config"
        string whatsappToken "server-only"
        string whatsappPhoneId "server-only"
        string whatsappApiUrl "server-only"
        string imgwhatsappTemplate_X "13 image URLs"
        map whatsappTemplateMeta "13 Meta mappings"
    }

    CUSTOMERS {
        string id PK
        string name
        string mobileNumberpluscode
        boolean whatsappMarketingOptIn
        boolean whatsappMarketingOptOut
        string whatsappMarketingConsentAt
    }

    WHATSAPP_CAMPAIGNS {
        string id PK
        string template
        string metaTemplateName
        string imageUrl
        timestamp scheduledAt
        string status
        int totalCustomers
        int sentCount
        int deliveredCount
        int readCount
        int failedCount
        string leaseOwner
        timestamp leaseUntil
    }

    CAMPAIGN_RECIPIENTS {
        string id PK "rcp_sha256(digits)"
        string customerId FK
        string mobileNumberpluscode
        string status
        int attemptCount
        timestamp nextAttemptAt
        string whatsappMessageId
    }

    CAMPAIGN_IDEMPOTENCY {
        string id PK "sha256(uid:key)"
        string campaignId FK
        string createdBy
    }

    MESSAGE_LOOKUP {
        string whatsappMessageId PK
        string campaignId FK
        string recipientId FK
    }

    WEBHOOK_EVENTS {
        string eventKey PK
        string whatsappMessageId
        string status
        boolean matched
    }
```

---

## 5. Campaign Management

- **Creation Workflow (`createWhatsAppMarketingCampaign`, `L669-L914`):**
  1. Validates `template` against the 13-item allowlist, `timezone` against `Intl.DateTimeFormat`, and `scheduledAt > now` for scheduled mode.
  2. Resolves `customerIds` server-side from `customers`, checks explicit opt-in consent, normalizes E.164 phone numbers, and deduplicates by deterministic `rcp_<sha256>` ID.
  3. Transactionally claims `whatsappCampaignIdempotency/{hash}` and writes `whatsappCampaigns/{campaignId}` with `status: "preparing"`.
  4. Writes recipients in bounded Firestore batches (`FIRESTORE_BATCH_LIMIT = 400`).
  5. Verifies written recipient count equals expected count, then transitions campaign to `status: "scheduled"`.
- **Queue & Background Worker (`processDueWhatsAppCampaigns`, `L1273-L1512`):**
  - Unified queue for **Send Now** (`scheduledAt = now`, plus immediate non-blocking worker trigger in `POST /api/whatsapp/send`, `L2250-L2254`) and **Schedule Later**.
  - In-process `setInterval` polling (`WHATSAPP_WORKER_POLL_MS`, default `30000` ms, min `10000` ms, `L2411-L2427`) plus manual/Cloud Scheduler endpoint `POST /api/whatsapp/worker/tick` (`L2359`).
  - Transactional campaign leases (`60s`, renewed per recipient) and recipient leases (`30s`), recovering expired leases after worker crash/restart.
  - Falls back to single-field `where('status', '==', ...)` + in-memory `scheduledAt <= now` filter if composite indexes are not yet deployed (`L1308-L1324`).
- **Concurrency, Rate Limiting & Retries:**
  - Bounded per-campaign worker pool (`WHATSAPP_CONCURRENCY`, default `3`, clamped `1..10`).
  - Retryable failures (HTTP `429`, `5xx`, Meta codes `2`, `4`, `130429`, `131048`, `131056`) enter `retry_wait` with exponential backoff + jitter (`computeBackoffMs`, `L1182-L1189`) honoring HTTP `Retry-After` up to 30 min, max `4` attempts (`DEFAULT_MAX_ATTEMPTS`).
  - Permanent `4xx` errors immediately transition to `failed`.
  - Timeouts/network drops after dispatch transition to `unknown` (never blindly retried) so webhooks can reconcile the true state.
  - Live pre-dispatch recheck of campaign cancellation and customer consent (`L1372-L1393`); revoked consent transitions recipient to `skipped`.
- **Cancellation & Analytics:**
  - `cancelWhatsAppCampaign` (`L920-L967`) marks campaign `cancelled` and batch-updates `pending`/`retry_wait` recipients to `cancelled` (already-sent messages cannot be recalled).
  - `reconcileCampaignCounters` (`L973-L1051`) recomputes exact cumulative counters (`sentCount`, `deliveredCount`, `readCount`, `failedCount`, `skippedCount`, `cancelledCount`, `unknownCount`) and determines terminal campaign status (`completed`, `partial_failed`, `failed`, `cancelled`).

---

## 6. WhatsApp Template Management

- **Template Allowlist:** Hardcoded 13 internal identifiers (`WHATSAPP_MARKETING_TEMPLATE_DEFINITIONS`, `L36-L115`) spanning 3 categories: **Festival** (4), **Marketing** (5), and **Season** (4).
- **Meta Approval Workflow:** **External (manual in Meta WhatsApp Manager).** Templates are **not** created or submitted to Meta from LeafyServer; admins manually enter the Meta-approved lowercase template name (`^[a-z0-9_]{1,512}$`), language code, `supportsImageHeader` flag, and optional `bodyParameterKeys` in **Setup** (`POST /api/whatsapp/templates/save`).
- **Dynamic Variables (`resolveBodyParametersForRecipient`, `L567-L597`):** Supports comma-separated positional (`customerName`, `phone`, or static text) and Meta named (`name=customerName`) parameters resolved per recipient at dispatch time.
- **Media Attachments (`POST /api/whatsapp/upload`, `L2125-L2231`):**
  - Accepts JPEG/PNG up to `5 MB`; backend validates actual binary magic bytes (`FF D8 FF` / `89 50 4E 47 0D 0A 1A 0A`, `validateTemplateImageBuffer`, `L248-L285`).
  - Stores immutable versioned files at `whatsappMarketing/{templateId}/v_{ts}_{rand}.{ext}` with a download token URL (`Cache-Control: public, max-age=31536000, immutable`).
  - Updates only the corresponding `imgwhatsappTemplate_*` field transactionally; deletes newly uploaded orphan object if the Firestore config write fails (`L2218-L2223`).
  - Never deletes older versions so scheduled campaigns keep their snapshotted image URL.

---

## 7. Contact Management

- **Source:** Reads existing Firestore `customers` collection (`GET /api/whatsapp/customers`, `L1919-L2002`). Does not provide separate bulk CSV import inside this module (uses existing Customer Directory).
- **Segmentation:** Search by name, phone, or ID + boolean filter **Eligible Opt-In Only**. No tag/tier/state/purchase-history segmentation is implemented in this module.
- **Consent & Opt-In:** Explicit opt-in required (`whatsappMarketingOptIn === true && whatsappMarketingOptOut !== true`). Absent consent fields are treated as ineligible (`No Consent`). Admins record opt-in/opt-out via `POST /api/whatsapp/customers/:customerId/consent` (`L2005-L2033`).
- **Opt-Out / Unsubscribe:** Manual admin revocation via UI **Revoke** button is implemented; **automated customer opt-out via inbound WhatsApp `STOP` reply is NOT implemented** (webhook ignores incoming `messages`).
- **Duplicate Prevention:** Both customer listing (`seenPhones` set) and campaign recipient subcollection (`deterministicRecipientId`) deduplicate strictly by normalized E.164 digits.

---

## 8. Frontend Architecture

- **Route & Navigation:** Single-page state tab `activeTab === 'whatsapp_marketing'` in `src/App.tsx:L39, L171, L193, L466-L468`. Restricted to `currentUser?.role === 'Admin' && hasAccess('WhatsApp Marketing', 'read')`.
- **Component:** `src/components/WhatsAppMarketingView.tsx` (~1,535 lines), local React `useState`/`useCallback`/`useMemo` state (no Redux/Zustand).
- **Two Tabs:**
  1. **Schedule (`L591-L1115`):** Two-column layout — Left: searchable, paginated (`15/page`) customer table with cross-page preserved selection map (`selectedCustomers`), page-scoped Select All/Deselect Page, global Clear All Selected, inline consent toggle; Right: 13-template dropdown, header image preview, Send Now / Schedule Later toggle, Date/Time/Timezone (`Asia/Kolkata` default), inline validation alert (`formValidationError`), Confirmation Modal (`L1405-L1459`), and Campaign History table + Recipient Results Modal (`L1462-L1534`).
  2. **Setup (`L1118-L1401`):** Non-editable star-marked (`****************`) credential status cards, field-type warning alert, and 13 template cards with image preview, XHR upload progress bar, Meta name / language / image header / body parameter inputs, and Save button.
- **API Integration:** All requests route through `src/utils/whatsappMarketingApi.ts` → `src/utils/apiFetch.ts` (attaches Firebase Auth Bearer token; falls back to direct Firestore/Storage on `STATIC_DEPLOYMENT` 404).

---

## 9. Backend Architecture

### 9.1 Complete API Endpoint Inventory

| Method | Path | Auth | Handler Location | Purpose |
|---|---|---|---|---|
| `GET` | `/api/whatsapp/customers` | Admin Bearer | `whatsappMarketingService.ts:L1919` | Paginated customers with E.164 normalization, dedup & consent status |
| `POST` | `/api/whatsapp/customers/:customerId/consent` | Admin Bearer | `whatsappMarketingService.ts:L2005` | Record explicit `optIn` / `optOut` with timestamp & source |
| `GET` | `/api/whatsapp/templates` | Admin Bearer | `whatsappMarketingService.ts:L2036` | Conditional 13-field migration + safe template list + star-masked credentials |
| `POST` | `/api/whatsapp/templates/save` | Admin Bearer | `whatsappMarketingService.ts:L2057` | Save Meta template name, language, `supportsImageHeader`, `bodyParameterKeys` |
| `POST` | `/api/whatsapp/upload` | Admin Bearer | `whatsappMarketingService.ts:L2125` | Multipart JPEG/PNG ≤ 5 MB upload with magic-byte check & orphan cleanup |
| `POST` | `/api/whatsapp/send` | Admin Bearer | `whatsappMarketingService.ts:L2234` | Create immediate campaign (`scheduledAt = now`) + trigger async worker tick |
| `POST` | `/api/whatsapp/schedule` | Admin Bearer | `whatsappMarketingService.ts:L2261` | Create future UTC-scheduled campaign (rejects past times) |
| `GET` | `/api/whatsapp/campaigns` | Admin Bearer | `whatsappMarketingService.ts:L2286` | Paginated campaign history sorted by `createdAt DESC` |
| `GET` | `/api/whatsapp/campaigns/:id` | Admin Bearer | `whatsappMarketingService.ts:L2308` | Campaign detail + paginated `recipients` subcollection |
| `POST` | `/api/whatsapp/cancel` | Admin Bearer | `whatsappMarketingService.ts:L2346` | Cancel campaign and all `pending` / `retry_wait` recipients |
| `POST` | `/api/whatsapp/worker/tick` | Admin Bearer | `whatsappMarketingService.ts:L2359` | Manually/externally trigger one worker cycle (`processDueWhatsAppCampaigns`) |
| `GET` | `/api/whatsapp/lead-image` | Admin Bearer | `whatsappMarketingService.ts:L1890` | Safe backend projection for `global/config.whatsappTemplateleadaddImage` |
| `POST` | `/api/whatsapp/lead-image` | Admin Bearer | `whatsappMarketingService.ts:L1901` | Update `global/config.whatsappTemplateleadaddImage` (validated Firebase URL) |
| `GET` | `/api/whatsapp/webhook` | Verify Token | `whatsappMarketingService.ts:L2370` | Meta webhook subscription challenge verification |
| `POST` | `/api/whatsapp/webhook` | HMAC-SHA256 | `whatsappMarketingService.ts:L2389` | Ingest signed Meta delivery/read/failure status webhooks |

### 9.2 Middleware, Error Handling & Logging
- **Auth Middleware:** `requireWhatsAppMarketingAdmin` (`L1856-L1885`) returns `401` on missing/invalid token, `403` on non-Admin role, `503` if Admin SDK uninitialized.
- **Upload Middleware:** `multer` in-memory storage capped at `5 MB` (`L1849-L1853`).
- **Error Sanitization:** `sanitizeErrorMessage` (`L419-L428`) redacts `EAA*` tokens and 10–15 digit phone numbers before returning responses or storing `lastErrorMessage` in Firestore.

---

## 10. End-to-End Data Flows

### 10.1 WhatsApp Account Connection & Setup
```mermaid
sequenceDiagram
    participant Admin
    participant UI as Setup Tab
    participant API as GET /api/whatsapp/templates
    participant FS as Firestore (global/config)

    Admin->>UI: Open WhatsApp Marketing -> Setup
    UI->>API: GET /api/whatsapp/templates (Bearer ID Token)
    API->>FS: runTransaction(ensureWhatsAppMarketingImageFields)
    FS-->>API: configData + createdFields + fieldTypeWarnings
    API->>API: Mask whatsappToken/PhoneId/ApiUrl as ****************
    API-->>UI: 200 OK (13 templates + maskedConfig)
    UI-->>Admin: Render read-only *** credentials & 13 template cards
```

### 10.2 Template Mapping, Image Upload & Meta Approval
```mermaid
sequenceDiagram
    participant Admin
    participant MetaMgr as Meta WhatsApp Manager
    participant UI as Setup Tab
    participant API as /api/whatsapp/upload & /templates/save
    participant ST as Firebase Storage
    participant FS as Firestore (global/config)

    Admin->>MetaMgr: Create & submit template for Meta approval (external)
    MetaMgr-->>Admin: Approved lowercase template name & language
    Admin->>UI: Upload JPEG/PNG (<=5MB) for templateId
    UI->>API: POST /api/whatsapp/upload (multipart)
    API->>API: Validate magic bytes (JPEG/PNG) & <=5MB
    API->>ST: Save whatsappMarketing/{templateId}/v_{ts}_{rand}.{ext}
    API->>FS: Transactionally update imgwhatsappTemplate_*
    alt Firestore write fails
        API->>ST: Delete orphan file
        API-->>UI: 500 Error
    else Success
        API-->>UI: 200 OK (imageUrl, imageStoragePath)
    end
    Admin->>UI: Enter Meta template name, language, body params -> Save
    UI->>API: POST /api/whatsapp/templates/save
    API->>FS: Merge global/config.whatsappTemplateMeta[id]
    API-->>UI: 200 OK
```

### 10.3 Campaign Creation, Scheduling & Execution
```mermaid
sequenceDiagram
    participant Admin
    participant UI as Schedule Tab
    participant API as POST /api/whatsapp/send or /schedule
    participant Worker as processDueWhatsAppCampaigns
    participant FS as Firestore
    participant Meta as Meta Cloud API

    Admin->>UI: Select opted-in customers + template + timing -> Confirm
    UI->>API: POST with customerIds, template, timezone, idempotencyKey
    API->>FS: Resolve customers, verify consent & E.164, dedup phones
    API->>FS: Transaction: create idempotency record + campaign (status=preparing)
    API->>FS: Batch write recipients subcollection (<=400/batch)
    API->>FS: Verify count -> update campaign (status=scheduled)
    API-->>UI: 201 Created
    Worker->>FS: Query due campaigns (status in scheduled/processing, scheduledAt <= now)
    Worker->>FS: Claim campaign lease (leaseOwner, leaseUntil)
    loop Each eligible recipient (bounded concurrency)
        Worker->>FS: Claim recipient lease + recheck cancellation & live consent
        Worker->>Meta: POST /{version}/{phoneId}/messages (Bearer whatsappToken)
        Meta-->>Worker: 200 OK (messages[0].id = wamid) or Error
        Worker->>FS: Transaction: update recipient, write whatsappMessageLookup/{wamid}, update counters
    end
    Worker->>FS: Release lease & reconcileCampaignCounters -> completed/partial_failed/failed
```

### 10.4 Outgoing Delivery, Status Updates & Analytics
- Handled by the worker loop above (API acceptance → `sentCount++`, `whatsappMessageLookup/{wamid}`) followed by the signed webhook flow in [Section 3.5](#35-webhook-sequence-diagram) (updating `deliveredCount`, `readCount`, `failedCount`, and `reconcileCampaignCounters`).

### 10.5 Incoming Customer Replies
```mermaid
sequenceDiagram
    participant Customer
    participant Meta as Meta Cloud API
    participant WH as POST /api/whatsapp/webhook
    participant FS as Firestore

    Customer->>Meta: Sends reply or "STOP"
    Meta->>WH: POST /api/whatsapp/webhook (change.value.messages)
    WH->>WH: Verify X-Hub-Signature-256
    WH->>WH: processMetaWebhookPayload checks change.value.statuses only
    Note over WH,FS: NOT IMPLEMENTED: change.value.messages is ignored (0 processed)
    WH-->>Meta: 200 OK (processed: 0)
```

---

## 11. Configuration and Deployment

### 11.1 Required Environment Variables (Names Only — No Secrets)
| Variable | Where Used | Purpose |
|---|---|---|
| `FIRESTORE_DATABASE_ID` / `FIREBASE_DATABASE_ID` | `firebase-admin.ts:L11`, `server.ts:L102` | Named Firestore database (`violeafydb`) |
| `FIREBASE_STORAGE_BUCKET` | `firebase-admin.ts:L12` | Firebase Storage bucket name |
| `FIREBASE_SERVICE_ACCOUNT_KEY` | `firebase-admin.ts:L22` | Admin SDK credentials (JSON or path; ADC in hosted runtimes) |
| `WHATSAPP_WEBHOOK_VERIFY_TOKEN` | `whatsappMarketingService.ts:L2374` | Meta `GET /api/whatsapp/webhook` verification secret |
| `WHATSAPP_APP_SECRET` | `whatsappMarketingService.ts:L2391` | Meta App Secret for `X-Hub-Signature-256` verification |
| `WHATSAPP_MARKETING_DRY_RUN` | `whatsappMarketingService.ts:L1111` | Set `'true'` to block live Meta sends in dev/staging |
| `WHATSAPP_WORKER_DISABLED` | `whatsappMarketingService.ts:L2411` | Set `'true'` when using external Cloud Scheduler instead of `setInterval` |
| `WHATSAPP_WORKER_POLL_MS` | `whatsappMarketingService.ts:L2412` | Polling interval in ms (default `30000`, min `10000`) |
| `WHATSAPP_CONCURRENCY` | `whatsappMarketingService.ts:L1288` | Concurrent Meta requests per campaign (default `3`, range `1..10`) |
| `PORT` / `NODE_ENV` | `server.ts:L100`, `apphosting.yaml:L10-L13` | Express listen port (`8080`) & runtime mode |

### 11.2 Deployment Architecture & Mismatch
- **Static Hosting (`firebase.json`):** Deploys `dist/` to Firebase Hosting target `server-site` with a catch-all rewrite `** -> /index.html`. It does **not** proxy `/api/**` to Express.
- **App Hosting (`apphosting.yaml`):** Configured with `minInstances: 0`, `maxInstances: 10`, `PORT: 8080`. Because `minInstances: 0` scales to zero when idle, the in-process `setInterval` worker will **not** execute scheduled future campaigns unless `minInstances >= 1` OR Cloud Scheduler invokes `POST /api/whatsapp/worker/tick`.
- **Firebase CLI Config Gaps (`firebase.json`):** `firebase.json` references `firestore.rules` for `violeafydb`, but does **not** declare `"indexes": "firestore.indexes.json"` or `"storage": { "rules": "storage.rules" }`.

---

## 12. Security and Compliance

| Area | Current State | Assessment |
|---|---|---|
| **Credential Storage** | `whatsappToken`, `whatsappPhoneId`, `whatsappApiUrl` stored in Firestore `global/config`. `firestore.rules:L351-L353` denies client access in repo, **but** live rules deployment status is unverified/unapplied while static hosting uses direct client fallback. | **Critical risk** until `firestore.rules` is deployed and static fallback for `global/config` is eliminated. |
| **Webhook Security** | `GET` timing-safe verify token; `POST` HMAC-SHA256 against `req.rawBody` via `crypto.timingSafeEqual`. | Strong (requires `WHATSAPP_APP_SECRET` and `WHATSAPP_WEBHOOK_VERIFY_TOKEN` set in prod). |
| **API Security** | All `/api/whatsapp/*` admin routes enforce Firebase ID token + Admin role (`401`/`403`). Template IDs allowlisted; `whatsappApiUrl` host pinned to `graph.facebook.com`. | Strong on Express backend. |
| **Storage Security** | `storage.rules:L88-L96` allows public read on `whatsappMarketing/{templateId}/{fileName}` (needed for Meta), `adminUser()` JPEG/PNG ≤ 5 MB write, and `allow delete: if false`. | Good; note `adminUser()` only checks `sign_in_provider != 'anonymous'` (any non-anonymous signed-in user, not strictly `Admin` role!). |
| **Data Privacy & Retention** | Phone numbers and tokens redacted in error logs; **no automated retention/TTL cleanup** for `whatsappWebhookEvents` or completed `recipients` PII. | Medium compliance gap. |
| **WhatsApp Policy Compliance** | Explicit opt-in required and rechecked pre-dispatch; **no automated `STOP`/unsubscribe webhook handler** yet. | High policy gap for production marketing broadcasts. |

---

## 13. Current Implementation Status

| Feature | Status | Evidence |
|---|---|---|
| Sidebar entry & Admin-only RBAC | **Fully implemented** | `src/App.tsx:L171, L193, L466`, `src/utils/securityCatalog.ts:L245-L254` |
| Schedule & Setup two-tab UI | **Fully implemented** | `src/components/WhatsAppMarketingView.tsx:L591, L1118` |
| 13-template allowlist & conditional `global/config` migration | **Fully implemented** | `src/services/whatsappMarketingService.ts:L36-L115, L434-L478` |
| Star-masked read-only credentials display | **Fully implemented** | `src/services/whatsappMarketingService.ts:L540-L553`, `WhatsAppMarketingView.tsx:L1135-L1165` |
| JPEG/PNG ≤ 5 MB magic-byte upload + immutable Storage + orphan cleanup | **Fully implemented** | `src/services/whatsappMarketingService.ts:L248-L285, L2125-L2231` |
| Customer E.164 normalization, deduplication & explicit consent recording | **Fully implemented** | `src/services/whatsappMarketingService.ts:L158-L242, L1919-L2033` |
| Dynamic positional & named Meta body parameters | **Fully implemented** | `src/services/whatsappMarketingService.ts:L567-L645` |
| Campaign creation (`preparing` → batched `recipients` → `scheduled`) + idempotency | **Fully implemented** | `src/services/whatsappMarketingService.ts:L669-L914` |
| Persistent lease-based worker, retries, `Retry-After`, `unknown` handling, cancel | **Fully implemented** | `src/services/whatsappMarketingService.ts:L920-L1600` |
| Signed Meta webhook verification & monotonic status updates | **Fully implemented** | `src/services/whatsappMarketingService.ts:L1607-L1774, L2370-L2408` |
| Meta WABA template sync / creation / approval status polling | **Not implemented** | No WABA ID stored; manual mapping in Setup only |
| Incoming customer replies & automated `STOP` unsubscribe | **Not implemented** | `processMetaWebhookPayload` (`L1630`) ignores `change.value.messages` |
| Production Express hosting + Cloud Scheduler + Meta webhook registration | **Requires external configuration** | `firebase.json` is static-only; `apphosting.yaml` has `minInstances: 0`; `WHATSAPP_APP_SECRET` / `WHATSAPP_WEBHOOK_VERIFY_TOKEN` not verified in prod |
| Automated unit/integration acceptance tests | **Fully implemented** | `tests/whatsappMarketing.test.ts` (7 suites, all passing with mocks) |
| Live Firestore `firestore.rules` & `firestore.indexes.json` deployment | **Unable to verify / Not deployed** | Local files updated; live production deployment intentionally held pending approval |

---

## 14. Technical Gaps and Risks

### Critical Priority
1. **Static Hosting vs. Express Backend Split:** `firebase.json` serves the app as a static SPA (`** -> /index.html`) without routing `/api/whatsapp/*` to Express. On static hosting, scheduled campaigns are **never dispatched** unless a Node.js backend is running separately, and locking down `global/config` in `firestore.rules` will immediately break the static fallback (`whatsappMarketingApi.ts:L268-L310`).
2. **Client-Readable `global/config` Until Strict Rules Are Deployed:** Until `firestore.rules` (`match /global/{docId} { allow read, write: if false; }`) is deployed live and all client reads of `global/config` are routed through Express, `whatsappToken` and `SmtpPass` remain exposed if live rules allow reads.
3. **Scale-to-Zero Stops Scheduled Campaigns:** `apphosting.yaml` sets `minInstances: 0`. If deployed as-is without Cloud Scheduler hitting `POST /api/whatsapp/worker/tick`, future scheduled campaigns will stall whenever the container scales to zero.

### High Priority
4. **No Automated Opt-Out (`STOP`) Handling:** `processMetaWebhookPayload` ignores incoming customer `messages`. Customers replying `STOP` will not be automatically opted out, creating Meta policy and legal compliance risk.
5. **Overly Broad `storage.rules` `adminUser()` Check:** `storage.rules:L23-L25` defines `adminUser()` as `signedIn() && sign_in_provider != 'anonymous'`, which permits **any** email/password user (e.g. Sales/Marketing) to write to `whatsappMarketing/{templateId}/{fileName}` directly from the browser.
6. **No Access Token Expiration / Rotation Monitoring:** Expired `whatsappToken` fails campaigns silently with OAuth errors until manually inspected.
7. **Missing `firestore.indexes.json` & `storage.rules` Links in `firebase.json`:** Running `firebase deploy` will not automatically deploy the new composite indexes or Storage rules unless added to `firebase.json`.

### Medium Priority
8. **Full-Collection Scans on Customers & Campaigns:** `GET /api/whatsapp/customers` (`L1927`), `GET /api/whatsapp/campaigns` (`L2291`), and `GET /api/whatsapp/campaigns/:id` (`L2321`) fetch entire collections into memory before filtering/paginating. This will degrade latency and Firestore read costs above ~2,000–5,000 documents.
9. **No Automated Data Retention / TTL Policy:** `whatsappWebhookEvents`, `whatsappMessageLookup`, `whatsappCampaignIdempotency`, and historical `recipients` grow indefinitely with PII.
10. **Duplicate `global/config` Consumers:** Legacy `src/services/whatsappService.ts` and `src/services/emailService.ts` still read `global/config` directly; ensure they only run server-side once `firestore.rules` locks down `global/*`.
11. **Meta Graph API Version `v17.0`:** Observed `global/config.whatsappApiUrl` uses `v17.0`, which is approaching/past Meta Graph API deprecation windows.

### Low Priority
12. **No Multi-Tenant Isolation:** Single-organization schema (`violeafydb`).
13. **Manual Template Mapping Only:** Admins must manually transcribe Meta template names, language codes, and named/positional parameter keys from Meta WhatsApp Manager.

### Production Readiness Assessment
- **Core Backend Logic & Tests:** **Ready for staging** (all 7 acceptance suites + 17 regression tests pass; live Meta delivery verified for `tempmarket_1`).
- **Overall Production Readiness:** **NOT READY FOR PRODUCTION** until Critical items #1–#3 and High items #4–#5 are resolved (deploy Express backend + proxy `/api/**`, deploy strict `firestore.rules` & `firestore.indexes.json`, configure Cloud Scheduler or `minInstances >= 1`, restrict `storage.rules` writes to Admin SDK, and implement `STOP` opt-out webhook handling).

---

## 15. Recommendations

> **Note:** Everything below represents **proposed future improvements** and is strictly separate from the current architecture documented in Sections 1–14.

1. **Unify Hosting Behind Express / Cloud Run (Critical):**
   - Route `/api/**` in `firebase.json` via Firebase Hosting `run` rewrite to your Cloud Run / App Hosting service running `dist/server.cjs`, OR serve the entire app from Cloud Run.
   - Remove the direct-Firestore fallback for `global/config` in `src/utils/whatsappMarketingApi.ts` once `/api/whatsapp/*` is live, and deploy the locked-down `firestore.rules` immediately.
2. **Make Scheduling Durable Across Scale-to-Zero (Critical):**
   - Configure **Google Cloud Scheduler** (every 1 minute) to invoke `POST /api/whatsapp/worker/tick` using a service-account OIDC token (or set `WHATSAPP_WORKER_DISABLED=true` + `minInstances: 1` in `apphosting.yaml`).
3. **Implement Inbound `STOP` / Opt-Out Webhook Handling (High):**
   - Extend `processMetaWebhookPayload` to inspect `change.value.messages`, match opt-out keywords (`STOP`, `UNSUBSCRIBE`, `OPT OUT`), update matching `customers` docs (`whatsappMarketingOptIn: false`, `whatsappMarketingOptOut: true`), and log the opt-out event.
4. **Harden Storage Rules & Migrate Token to Secret Manager (High):**
   - Once `/api/whatsapp/upload` is hosted on Express, revert `storage.rules` for `whatsappMarketing/{templateId}/{fileName}` to `allow write: if false;` (Admin SDK uploads only).
   - Move `whatsappToken` (and `SmtpPass`) out of Firestore `global/config` into **Google Cloud Secret Manager** using a System User permanent token, and upgrade `whatsappApiUrl` from `v17.0` to a current Graph API version (`v21.0+`).
5. **Add Server-Side Firestore Pagination & TTL Policies (Medium):**
   - Replace full `.get()` scans in `/api/whatsapp/customers` and `/api/whatsapp/campaigns` with indexed `orderBy` + `limit` + `startAfter` cursors.
   - Add a `expireAt` Timestamp field with Firestore TTL policies on `whatsappWebhookEvents` (90 days) and `whatsappCampaignIdempotency` (30 days).
6. **Optional Meta WABA Template Sync (Low):**
   - Store `whatsappWabaId` on the server and add a **Sync from Meta** action in **Setup** to auto-import approved template names, languages, header types, and body parameter schemas (eliminating manual `#132000` / `#100` parameter mismatches).
