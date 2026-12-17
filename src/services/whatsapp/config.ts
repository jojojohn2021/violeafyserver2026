import crypto from 'crypto';
import type { Firestore } from 'firebase-admin/firestore';

export const GLOBAL_CONFIG_COLLECTION = 'global';
export const GLOBAL_CONFIG_DOC_ID = 'config';

export const DEFAULT_META_GRAPH_API_VERSION = 'v22.0';
export const META_GRAPH_HOST = 'https://graph.facebook.com';
export const DEFAULT_WHATSAPP_TIMEZONE = 'Asia/Kolkata';
export const DEFAULT_WHATSAPP_LANGUAGE = 'en';

export interface WhatsAppRuntimeConfig {
  accessToken: string;
  tokenSource: 'secret_manager_env' | 'global_config_legacy' | 'missing';
  phoneNumberId: string;
  wabaId: string;
  graphApiVersion: string;
  apiBaseUrl: string;
  defaultLanguage: string;
  defaultTimezone: string;
  firestoreDatabaseId: string;
  storageBucket: string;
  dryRun: boolean;
  appSecret: string;
  webhookVerifyToken: string;
  suppressionHmacKey: string;
  tasksProjectId: string;
  tasksLocation: string;
  marketingQueueName: string;
  transactionalQueueName: string;
  activationQueueName: string;
  maintenanceQueueName: string;
  pubsubWebhookTopic: string;
}

export const SECRET_GLOBAL_CONFIG_FIELDS = [
  'whatsappToken',
  'SmtpPass',
  'smtpPass',
  'whatsappAppSecret',
  'whatsappWebhookVerifyToken',
] as const;

/**
 * Strips server-only secrets from a `global/config` projection before returning to clients.
 */
export function redactGlobalConfigForClient<T extends Record<string, any>>(doc: T): T {
  if (!doc || typeof doc !== 'object') return doc;
  const copy: Record<string, any> = { ...doc };
  for (const field of SECRET_GLOBAL_CONFIG_FIELDS) {
    if (field in copy) {
      delete copy[field];
    }
  }
  return copy as T;
}

/**
 * Validates and normalizes a Meta Graph API version string (e.g. `v22.0`).
 * Rejects deprecated v17/v18/v19 defaults in favor of the pinned supported version.
 */
export function resolvePinnedGraphApiVersion(rawVersion?: string | null): string {
  const candidate = String(rawVersion || '').trim();
  const match = candidate.match(/^v(\d+)\.(\d+)$/i);
  if (!match) return DEFAULT_META_GRAPH_API_VERSION;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (!Number.isFinite(major) || major < 20) {
    return DEFAULT_META_GRAPH_API_VERSION;
  }
  return `v${major}.${minor}`;
}

/**
 * Extracts a safe Meta Graph API base URL pinned to `https://graph.facebook.com/{version}`.
 */
export function resolveMetaGraphBaseUrl(rawUrl?: string | null, envVersion?: string | null): {
  graphApiVersion: string;
  apiBaseUrl: string;
} {
  let versionFromEnv = envVersion ? String(envVersion).trim() : '';
  if (versionFromEnv) {
    const pinned = resolvePinnedGraphApiVersion(versionFromEnv);
    return { graphApiVersion: pinned, apiBaseUrl: `${META_GRAPH_HOST}/${pinned}` };
  }

  const raw = String(rawUrl || '').trim();
  if (raw) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === 'https:' && parsed.hostname === 'graph.facebook.com') {
        const verMatch = parsed.pathname.match(/\/(v\d+\.\d+)(?:\/|$)/i);
        if (verMatch) {
          const pinned = resolvePinnedGraphApiVersion(verMatch[1]);
          return { graphApiVersion: pinned, apiBaseUrl: `${META_GRAPH_HOST}/${pinned}` };
        }
      }
    } catch {
      // Fallback to pinned default
    }
  }

  return {
    graphApiVersion: DEFAULT_META_GRAPH_API_VERSION,
    apiBaseUrl: `${META_GRAPH_HOST}/${DEFAULT_META_GRAPH_API_VERSION}`,
  };
}

/**
 * Loads server-side WhatsApp runtime config preferring Secret Manager / environment variables
 * and falling back to legacy `global/config` fields only during controlled migration.
 * Never logs or returns secret values to clients.
 */
export async function loadWhatsAppRuntimeConfig(db?: Firestore | null): Promise<WhatsAppRuntimeConfig> {
  let globalData: Record<string, any> = {};
  if (db) {
    try {
      const snap = await db.collection(GLOBAL_CONFIG_COLLECTION).doc(GLOBAL_CONFIG_DOC_ID).get();
      if (snap.exists) {
        globalData = snap.data() || {};
      }
    } catch {
      // Non-fatal if caller is running in env-only mode (e.g. webhook ingress)
    }
  }

  const envToken = String(process.env.WHATSAPP_ACCESS_TOKEN || '').trim();
  const legacyToken = typeof globalData.whatsappToken === 'string' ? globalData.whatsappToken.trim() : '';
  const accessToken = envToken || legacyToken;
  const tokenSource: WhatsAppRuntimeConfig['tokenSource'] = envToken
    ? 'secret_manager_env'
    : legacyToken
      ? 'global_config_legacy'
      : 'missing';

  const phoneNumberId = String(
    process.env.WHATSAPP_PHONE_NUMBER_ID || globalData.whatsappPhoneId || ''
  ).trim();

  const wabaId = String(
    process.env.WHATSAPP_WABA_ID || globalData.whatsappWabaId || ''
  ).trim();

  const { graphApiVersion, apiBaseUrl } = resolveMetaGraphBaseUrl(
    typeof globalData.whatsappApiUrl === 'string' ? globalData.whatsappApiUrl : undefined,
    process.env.WHATSAPP_GRAPH_API_VERSION
  );

  const suppressionHmacKey = String(
    process.env.WHATSAPP_SUPPRESSION_HMAC_KEY ||
      process.env.WHATSAPP_APP_SECRET ||
      'violeafy-dev-suppression-hmac-key'
  ).trim();

  return {
    accessToken,
    tokenSource,
    phoneNumberId,
    wabaId,
    graphApiVersion,
    apiBaseUrl,
    defaultLanguage: String(process.env.WHATSAPP_DEFAULT_LANGUAGE || DEFAULT_WHATSAPP_LANGUAGE).trim(),
    defaultTimezone: String(process.env.WHATSAPP_DEFAULT_TIMEZONE || DEFAULT_WHATSAPP_TIMEZONE).trim(),
    firestoreDatabaseId: String(process.env.FIRESTORE_DATABASE_ID || 'violeafydb').trim(),
    storageBucket: String(process.env.FIREBASE_STORAGE_BUCKET || 'violeafybasket.firebasestorage.app').trim(),
    dryRun: String(process.env.WHATSAPP_DRY_RUN || '').trim().toLowerCase() === 'true',
    appSecret: String(process.env.WHATSAPP_APP_SECRET || '').trim(),
    webhookVerifyToken: String(process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN || '').trim(),
    suppressionHmacKey,
    tasksProjectId: String(process.env.GCP_PROJECT_ID || process.env.FIREBASE_PROJECT_ID || 'violeafybasket').trim(),
    tasksLocation: String(process.env.WHATSAPP_CLOUD_REGION || 'asia-south1').trim(),
    marketingQueueName: String(process.env.WHATSAPP_MARKETING_QUEUE || 'whatsapp-marketing-dispatch').trim(),
    transactionalQueueName: String(process.env.WHATSAPP_TRANSACTIONAL_QUEUE || 'whatsapp-transactional-dispatch').trim(),
    activationQueueName: String(process.env.WHATSAPP_ACTIVATION_QUEUE || 'whatsapp-campaign-activation').trim(),
    maintenanceQueueName: String(process.env.WHATSAPP_MAINTENANCE_QUEUE || 'whatsapp-maintenance').trim(),
    pubsubWebhookTopic: String(process.env.WHATSAPP_PUBSUB_TOPIC || 'whatsapp-webhook-events').trim(),
  };
}

/**
 * Produces a deterministic keyed HMAC-SHA256 identifier for phone-level suppression
 * and consent history indexing so raw phone numbers are not exposed as document IDs.
 */
export function computePhoneSuppressionId(normalizedDigits: string, hmacKey?: string): string {
  const key = String(
    hmacKey ||
      process.env.WHATSAPP_SUPPRESSION_HMAC_KEY ||
      process.env.WHATSAPP_APP_SECRET ||
      'violeafy-dev-suppression-hmac-key'
  );
  const digits = String(normalizedDigits || '').replace(/\D/g, '');
  return `ph_${crypto.createHmac('sha256', key).update(digits).digest('hex').slice(0, 32)}`;
}
