import crypto from 'crypto';
import type express from 'express';
import multer from 'multer';
import type { Auth } from 'firebase-admin/auth';
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import type { Storage } from 'firebase-admin/storage';
import type {
  WhatsAppCampaignStatus,
  WhatsAppMarketingCampaign,
  WhatsAppMarketingCustomerRow,
  WhatsAppMarketingMaskedConfig,
  WhatsAppMarketingRecipient,
  WhatsAppMarketingTemplateId,
  WhatsAppMarketingTemplateItem,
  WhatsAppRecipientSelectionInput,
  WhatsAppRecipientSourceType,
  WhatsAppRecipientStatus,
} from '../types';
import {
  computePhoneSuppressionId,
  loadWhatsAppRuntimeConfig,
  resolveMetaGraphBaseUrl,
} from './whatsapp/config';
import {
  listUnconvertedLeadsPaginated,
  loadEligibilityBatchContext,
  normalizeRecipientPhone,
  recordPhoneSuppression,
  resolveRecipientEligibility,
  updateSourceWhatsAppConsent,
  WHATSAPP_CONSENT_HISTORY_COLLECTION,
  WHATSAPP_SUPPRESSIONS_COLLECTION,
} from './whatsapp/recipients/eligibilityService';
import { detectInboundOptOutIntent } from './whatsapp/consent/inboundOptOut';
import { syncWabaTemplatesFromMeta } from './whatsapp/meta/metaClient';

// ============================================================================
// Constants & Strict Allowlist (Section 3)
// ============================================================================

export const WHATSAPP_CAMPAIGNS_COLLECTION = 'whatsappCampaigns';
export const WHATSAPP_IDEMPOTENCY_COLLECTION = 'whatsappCampaignIdempotency';
export const WHATSAPP_MESSAGE_LOOKUP_COLLECTION = 'whatsappMessageLookup';
export const WHATSAPP_WEBHOOK_EVENTS_COLLECTION = 'whatsappWebhookEvents';
export const WHATSAPP_TASK_OUTBOX_COLLECTION = 'whatsappTaskOutbox';
export const WHATSAPP_INBOUND_MESSAGES_COLLECTION = 'whatsappInboundMessages';
export const WHATSAPP_TEMPLATES_COLLECTION = 'whatsappTemplates';
export const GLOBAL_CONFIG_COLLECTION = 'global';
export const GLOBAL_CONFIG_DOC_ID = 'config';

export interface TemplateDefinition {
  id: WhatsAppMarketingTemplateId;
  label: string;
  category: 'Festival' | 'Marketing' | 'Season';
  imageField: string;
}

export const WHATSAPP_MARKETING_TEMPLATE_DEFINITIONS: readonly TemplateDefinition[] = [
  {
    id: 'whatsappTemplate_Festival_Christmas',
    label: 'Festival — Christmas',
    category: 'Festival',
    imageField: 'imgwhatsappTemplate_Festival_Christmas',
  },
  {
    id: 'whatsappTemplate_Festival_Happynewyear',
    label: 'Festival — Happy New Year',
    category: 'Festival',
    imageField: 'imgwhatsappTemplate_Festival_Happynewyear',
  },
  {
    id: 'whatsappTemplate_Festival_Onam',
    label: 'Festival — Onam',
    category: 'Festival',
    imageField: 'imgwhatsappTemplate_Festival_Onam',
  },
  {
    id: 'whatsappTemplate_Festival_Valentinesday',
    label: 'Festival — Valentines Day',
    category: 'Festival',
    imageField: 'imgwhatsappTemplate_Festival_Valentinesday',
  },
  {
    id: 'whatsappTemplate_Marketing_1',
    label: 'Marketing — Template 1',
    category: 'Marketing',
    imageField: 'imgwhatsappTemplate_Marketing_1',
  },
  {
    id: 'whatsappTemplate_Marketing_2',
    label: 'Marketing — Template 2',
    category: 'Marketing',
    imageField: 'imgwhatsappTemplate_Marketing_2',
  },
  {
    id: 'whatsappTemplate_Marketing_3',
    label: 'Marketing — Template 3',
    category: 'Marketing',
    imageField: 'imgwhatsappTemplate_Marketing_3',
  },
  {
    id: 'whatsappTemplate_Marketing_4',
    label: 'Marketing — Template 4',
    category: 'Marketing',
    imageField: 'imgwhatsappTemplate_Marketing_4',
  },
  {
    id: 'whatsappTemplate_Marketing_5',
    label: 'Marketing — Template 5',
    category: 'Marketing',
    imageField: 'imgwhatsappTemplate_Marketing_5',
  },
  {
    id: 'whatsappTemplate_Season_1',
    label: 'Season — Template 1',
    category: 'Season',
    imageField: 'imgwhatsappTemplate_Season_1',
  },
  {
    id: 'whatsappTemplate_Season_2',
    label: 'Season — Template 2',
    category: 'Season',
    imageField: 'imgwhatsappTemplate_Season_2',
  },
  {
    id: 'whatsappTemplate_Season_3',
    label: 'Season — Template 3',
    category: 'Season',
    imageField: 'imgwhatsappTemplate_Season_3',
  },
  {
    id: 'whatsappTemplate_Season_4',
    label: 'Season — Template 4',
    category: 'Season',
    imageField: 'imgwhatsappTemplate_Season_4',
  },
] as const;

export const TEMPLATE_DEF_BY_ID = new Map<string, TemplateDefinition>(
  WHATSAPP_MARKETING_TEMPLATE_DEFINITIONS.map((t) => [t.id, t])
);

export const MAX_TEMPLATE_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB
export const DEFAULT_MAX_ATTEMPTS = 4;
export const DEFAULT_CAMPAIGN_LEASE_MS = 60_000;
export const DEFAULT_RECIPIENT_LEASE_MS = 30_000;
export const DEFAULT_PREPARING_STALE_MS = 5 * 60_000;
export const FIRESTORE_BATCH_LIMIT = 400;

const META_TEMPLATE_NAME_REGEX = /^[a-z0-9_]{1,512}$/;
const ALLOWED_GRAPH_HOSTS = new Set(['graph.facebook.com']);
const RETRYABLE_META_ERROR_CODES = new Set(['2', '4', '130429', '131048', '131056']);

const TERMINAL_DISPATCH_STATUSES = new Set<WhatsAppRecipientStatus>([
  'sent',
  'delivered',
  'read',
  'failed',
  'skipped',
  'cancelled',
  'unknown',
]);

const DELIVERY_MILESTONE_RANK: Record<string, number> = {
  sent: 1,
  delivered: 2,
  read: 3,
};

// ============================================================================
// Phone Normalization, Privacy Masking & Consent Helpers
// ============================================================================

export function maskPhoneForLogs(phone: string | null | undefined): string {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length <= 4) return '****';
  return `***${digits.slice(-4)}`;
}

export function normalizeInternationalPhone(raw: unknown): {
  valid: boolean;
  e164: string | null;
  digits: string | null;
  reason: string | null;
} {
  const input = String(raw ?? '').trim();
  if (!input) {
    return { valid: false, e164: null, digits: null, reason: 'Missing phone number' };
  }

  let cleaned = input.replace(/[\s\-().]/g, '');
  if (cleaned.startsWith('00')) {
    cleaned = `+${cleaned.slice(2)}`;
  }

  if (cleaned.startsWith('+')) {
    const digits = cleaned.slice(1);
    if (!/^[1-9][0-9]{6,14}$/.test(digits)) {
      return {
        valid: false,
        e164: null,
        digits: null,
        reason: 'Invalid E.164 international phone number (must be 7-15 digits without leading zero)',
      };
    }
    return { valid: true, e164: `+${digits}`, digits, reason: null };
  }

  // Reject bare numbers without country code unless already valid international digits (11-15 digits starting with non-zero)
  if (/^[1-9][0-9]{10,14}$/.test(cleaned)) {
    return { valid: true, e164: `+${cleaned}`, digits: cleaned, reason: null };
  }

  return {
    valid: false,
    e164: null,
    digits: null,
    reason: 'Phone number must include a valid international country code (e.g. +91XXXXXXXXXX)',
  };
}

export function deterministicRecipientId(normalizedDigits: string): string {
  return `rcp_${crypto.createHash('sha256').update(normalizedDigits).digest('hex').slice(0, 24)}`;
}

export function checkCustomerWhatsAppConsent(customer: Record<string, any> | null | undefined): {
  eligible: boolean;
  optIn: boolean;
  optOut: boolean;
  reason: string | null;
} {
  if (!customer) {
    return { eligible: false, optIn: false, optOut: false, reason: 'Customer record not found' };
  }
  const optOut = customer.whatsappMarketingOptOut === true;
  const optIn = customer.whatsappMarketingOptIn === true;
  if (optOut) {
    return { eligible: false, optIn, optOut: true, reason: 'Customer opted out of WhatsApp marketing' };
  }
  if (!optIn) {
    return {
      eligible: false,
      optIn: false,
      optOut: false,
      reason: 'Missing recorded WhatsApp marketing opt-in consent',
    };
  }
  return { eligible: true, optIn: true, optOut: false, reason: null };
}

export function extractCustomerMobilePlusCode(customer: Record<string, any>): string {
  const explicit = String(
    customer.mobileNumberpluscode || customer.mobilenumberwithcountrycode || ''
  ).trim();
  if (explicit) return explicit;
  const cc = String(customer.mobileCountrycode || customer.countrymobilecode || '').trim();
  const num = String(customer.mobileNumber || customer.phone || '').trim();
  if (cc && num) {
    const cleanCc = cc.startsWith('+') ? cc : `+${cc.replace(/\D/g, '')}`;
    const cleanNum = num.replace(/\D/g, '');
    return `${cleanCc}${cleanNum}`;
  }
  return num;
}

// ============================================================================
// Binary Image Magic-Byte Validation (Section 3)
// ============================================================================

export function validateTemplateImageBuffer(buffer: Buffer): {
  valid: boolean;
  mimeType?: 'image/jpeg' | 'image/png';
  ext?: 'jpg' | 'png';
  error?: string;
} {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { valid: false, error: 'Empty image file.' };
  }
  if (buffer.length > MAX_TEMPLATE_IMAGE_BYTES) {
    return { valid: false, error: 'Image exceeds maximum size of 5 MB.' };
  }

  // JPEG: FF D8 FF
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { valid: true, mimeType: 'image/jpeg', ext: 'jpg' };
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return { valid: true, mimeType: 'image/png', ext: 'png' };
  }

  return {
    valid: false,
    error: 'Invalid image file content. Only authentic JPEG and PNG files up to 5 MB are allowed.',
  };
}

// ============================================================================
// Timestamp, Timezone & Endpoint URL Helpers
// ============================================================================

export function isValidIanaTimezone(tz: string): boolean {
  try {
    Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function timestampToIso(val: any): string | null {
  if (!val) return null;
  if (typeof val === 'string') return val;
  if (val instanceof Date) return val.toISOString();
  if (typeof val.toDate === 'function') return val.toDate().toISOString();
  if (typeof val._seconds === 'number') {
    return new Date(val._seconds * 1000 + Math.floor((val._nanoseconds || 0) / 1e6)).toISOString();
  }
  return null;
}

export function timestampToMillis(val: any): number {
  if (!val) return 0;
  if (typeof val === 'number') return val;
  if (val instanceof Date) return val.getTime();
  if (typeof val.toMillis === 'function') return val.toMillis();
  if (typeof val.toDate === 'function') return val.toDate().getTime();
  if (typeof val === 'string') {
    const ms = Date.parse(val);
    return Number.isFinite(ms) ? ms : 0;
  }
  return 0;
}

/**
 * Converts a wall-clock local date + time (YYYY-MM-DD, HH:mm) in an IANA timezone to a UTC Date.
 */
export function convertLocalDateTimeToUtc(
  dateStr: string,
  timeStr: string,
  timezone: string
): Date {
  if (!isValidIanaTimezone(timezone)) {
    throw new Error(`Invalid IANA timezone: ${timezone}`);
  }
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || '').trim());
  const timeMatch = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(String(timeStr || '').trim());
  if (!dateMatch || !timeMatch) {
    throw new Error('Invalid date or time format. Expected YYYY-MM-DD and HH:mm.');
  }
  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);
  const second = Number(timeMatch[3] || 0);

  // Iterative UTC offset resolution (handles DST transitions accurately)
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  let guess = targetAsUtc;
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });

  for (let i = 0; i < 3; i++) {
    const parts = dtf.formatToParts(new Date(guess));
    const map: Record<string, number> = {};
    for (const p of parts) {
      if (p.type !== 'literal') map[p.type] = Number(p.value);
    }
    const h = map.hour === 24 ? 0 : map.hour;
    const zonedAsUtc = Date.UTC(map.year, map.month - 1, map.day, h, map.minute, map.second);
    const diff = targetAsUtc - zonedAsUtc;
    if (diff === 0) break;
    guess += diff;
  }

  return new Date(guess);
}

/**
 * Constructs and validates the Meta WhatsApp Cloud API messages endpoint URL.
 * Validates host (graph.facebook.com, HTTPS) and prevents duplicate path segments.
 */
export function buildMetaMessagesEndpoint(apiUrlRaw: string, phoneIdRaw: string): string {
  const apiUrlStr = String(apiUrlRaw || '').trim();
  const phoneId = String(phoneIdRaw || '').trim().replace(/^\/+|\/+$/g, '');
  if (!apiUrlStr) {
    throw new Error('whatsappApiUrl is not configured in global/config.');
  }
  if (!phoneId || !/^[0-9]{5,30}$/.test(phoneId)) {
    throw new Error('whatsappPhoneId is invalid or not configured in global/config.');
  }

  let parsed: URL;
  try {
    parsed = new URL(apiUrlStr);
  } catch {
    throw new Error('whatsappApiUrl is not a valid URL.');
  }

  if (parsed.protocol !== 'https:' || !ALLOWED_GRAPH_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`whatsappApiUrl must use https://graph.facebook.com (got ${parsed.origin}).`);
  }

  // Strip trailing slashes and any accidental duplicate phoneId/messages suffix
  let segments = parsed.pathname
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);

  if (segments.length > 0 && segments[segments.length - 1] === 'messages') {
    segments = segments.slice(0, -1);
  }
  if (segments.length > 0 && segments[segments.length - 1] === phoneId) {
    segments = segments.slice(0, -1);
  }

  const basePath = segments.length > 0 ? `/${segments.join('/')}` : '/v19.0';
  return `${parsed.origin}${basePath}/${phoneId}/messages`;
}

export function sanitizeErrorMessage(err: unknown, secretToken?: string): string {
  let msg = err instanceof Error ? err.message : String(err || 'Unknown error');
  if (secretToken && secretToken.length >= 8) {
    msg = msg.split(secretToken).join('[REDACTED]');
  }
  // Mask any EAA... bearer tokens or long digit phone numbers
  msg = msg.replace(/\bEAA[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_TOKEN]');
  msg = msg.replace(/\+?[1-9][0-9]{9,14}/g, '[REDACTED_PHONE]');
  return msg.slice(0, 300);
}

// ============================================================================
// Global Config Conditional Migration & Safe Metadata Reader (Section 3)
// ============================================================================

export async function ensureWhatsAppMarketingImageFields(db: Firestore): Promise<{
  createdFields: string[];
  fieldTypeWarnings: Array<{ field: string; expected: string; actualType: string }>;
  configData: Record<string, any>;
}> {
  const configRef = db.collection(GLOBAL_CONFIG_COLLECTION).doc(GLOBAL_CONFIG_DOC_ID);
  const createdFields: string[] = [];
  const fieldTypeWarnings: Array<{ field: string; expected: string; actualType: string }> = [];
  let finalData: Record<string, any> = {};

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(configRef);
    const data: Record<string, any> = snap.exists ? { ...(snap.data() || {}) } : {};
    const patch: Record<string, any> = {};

    for (const def of WHATSAPP_MARKETING_TEMPLATE_DEFINITIONS) {
      const existingVal = data[def.imageField];
      if (existingVal === undefined) {
        patch[def.imageField] = '';
        createdFields.push(def.imageField);
      } else if (typeof existingVal !== 'string') {
        // Flag unexpected field types rather than silently replacing data
        fieldTypeWarnings.push({
          field: def.imageField,
          expected: 'string',
          actualType: existingVal === null ? 'null' : Array.isArray(existingVal) ? 'array' : typeof existingVal,
        });
      }
    }

    if (Object.keys(patch).length > 0) {
      patch.updatedAt = new Date().toISOString();
      if (snap.exists) {
        tx.update(configRef, patch);
      } else {
        tx.set(configRef, { id: GLOBAL_CONFIG_DOC_ID, ...patch }, { merge: true });
      }
      finalData = { ...data, ...patch };
    } else {
      finalData = data;
    }
  });

  return { createdFields, fieldTypeWarnings, configData: finalData };
}

export function buildSafeTemplateListAndMaskedConfig(
  configData: Record<string, any>,
  fieldTypeWarnings: Array<{ field: string; expected: string; actualType: string }> = []
): {
  templates: WhatsAppMarketingTemplateItem[];
  maskedConfig: WhatsAppMarketingMaskedConfig;
} {
  const warningByField = new Map(fieldTypeWarnings.map((w) => [w.field, w]));
  const defaultLanguage = String(configData.whatsappTemplateLanguage || 'en').trim() || 'en';
  const metaMap: Record<string, any> =
    configData.whatsappTemplateMeta && typeof configData.whatsappTemplateMeta === 'object'
      ? configData.whatsappTemplateMeta
      : {};

  const templates: WhatsAppMarketingTemplateItem[] = WHATSAPP_MARKETING_TEMPLATE_DEFINITIONS.map(
    (def) => {
      const rawImg = configData[def.imageField];
      const imageUrl = typeof rawImg === 'string' ? rawImg.trim() : '';
      const metaEntry = metaMap[def.id] && typeof metaMap[def.id] === 'object' ? metaMap[def.id] : {};
      const rawMetaName =
        typeof metaEntry.metaTemplateName === 'string' && metaEntry.metaTemplateName.trim()
          ? metaEntry.metaTemplateName.trim()
          : typeof configData[def.id] === 'string'
          ? configData[def.id].trim()
          : '';
      const languageCode =
        typeof metaEntry.languageCode === 'string' && metaEntry.languageCode.trim()
          ? metaEntry.languageCode.trim()
          : defaultLanguage;
      const supportsImageHeader =
        metaEntry.supportsImageHeader !== undefined ? Boolean(metaEntry.supportsImageHeader) : true;
      const requiresBodyParameters = Boolean(metaEntry.requiresBodyParameters);
      const bodyParameterKeys = Array.isArray(metaEntry.bodyParameterKeys)
        ? metaEntry.bodyParameterKeys.map((k: any) => String(k))
        : [];
      const imageStoragePath =
        typeof metaEntry.imageStoragePath === 'string' ? metaEntry.imageStoragePath : '';
      const warning = warningByField.get(def.imageField);

      return {
        id: def.id,
        label: def.label,
        category: def.category,
        imageField: def.imageField,
        imageUrl,
        imageStoragePath,
        metaTemplateName: rawMetaName,
        languageCode,
        supportsImageHeader,
        requiresBodyParameters,
        bodyParameterKeys,
        configuredForMeta: Boolean(rawMetaName && META_TEMPLATE_NAME_REGEX.test(rawMetaName)),
        fieldTypeWarning: warning
          ? `Field ${warning.field} has unexpected type "${warning.actualType}" (expected string); not overwritten.`
          : null,
      };
    }
  );

  const hasToken = typeof configData.whatsappToken === 'string' && configData.whatsappToken.trim().length > 0;
  const hasPhoneId = typeof configData.whatsappPhoneId === 'string' && configData.whatsappPhoneId.trim().length > 0;
  const hasApiUrl = typeof configData.whatsappApiUrl === 'string' && configData.whatsappApiUrl.trim().length > 0;

  const maskedConfig: WhatsAppMarketingMaskedConfig = {
    whatsappToken: hasToken ? '****************' : '',
    whatsappPhoneId: hasPhoneId ? '****************' : '',
    whatsappApiUrl: hasApiUrl ? '****************' : '',
    configured: {
      whatsappToken: hasToken,
      whatsappPhoneId: hasPhoneId,
      whatsappApiUrl: hasApiUrl,
    },
    fieldTypeWarnings,
  };

  return { templates, maskedConfig };
}

// ============================================================================
// Meta Cloud API Payload Builder (Section 4)
// ============================================================================

export interface ResolvedBodyParam {
  text: string;
  parameterName?: string;
}

export function resolveBodyParametersForRecipient(
  bodyParameterKeys: string[] | undefined,
  recipient: { name?: string; mobileNumberpluscode?: string }
): ResolvedBodyParam[] {
  if (!Array.isArray(bodyParameterKeys) || bodyParameterKeys.length === 0) return [];
  return bodyParameterKeys
    .map((rawKey): ResolvedBodyParam | null => {
      const trimmed = String(rawKey || '').trim();
      if (!trimmed) return null;

      // Support both positional ("customerName") and Meta named ("name=customerName") syntax
      let parameterName: string | undefined;
      let valToken = trimmed;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx > 0) {
        parameterName = trimmed.slice(0, eqIdx).trim();
        valToken = trimmed.slice(eqIdx + 1).trim();
      }

      const lower = valToken.replace(/^\{+|\}+$/g, '').toLowerCase();
      let text = valToken;
      if (lower === 'customername' || lower === 'name' || lower === 'customer_name') {
        text = String(recipient.name || 'Customer').trim() || 'Customer';
      } else if (lower === 'phone' || lower === 'mobile' || lower === 'mobilenumberpluscode') {
        text = String(recipient.mobileNumberpluscode || '').trim();
      }
      if (!text) return null;
      return parameterName ? { text, parameterName } : { text };
    })
    .filter((v): v is ResolvedBodyParam => v !== null);
}

export function buildMetaTemplateMessagePayload(params: {
  toDigits: string;
  metaTemplateName: string;
  languageCode: string;
  supportsImageHeader: boolean;
  imageUrl?: string;
  bodyParameters?: Array<string | ResolvedBodyParam>;
}): Record<string, any> {
  if (!META_TEMPLATE_NAME_REGEX.test(params.metaTemplateName)) {
    throw new Error(
      `Invalid Meta-approved template name "${params.metaTemplateName}". Must be lowercase letters, numbers, and underscores only.`
    );
  }

  const components: any[] = [];
  if (params.supportsImageHeader && params.imageUrl && params.imageUrl.trim()) {
    components.push({
      type: 'header',
      parameters: [
        {
          type: 'image',
          image: { link: params.imageUrl.trim() },
        },
      ],
    });
  }

  if (Array.isArray(params.bodyParameters) && params.bodyParameters.length > 0) {
    components.push({
      type: 'body',
      parameters: params.bodyParameters.map((entry) => {
        if (typeof entry === 'string') {
          return { type: 'text', text: String(entry) };
        }
        return entry.parameterName
          ? { type: 'text', parameter_name: entry.parameterName, text: String(entry.text) }
          : { type: 'text', text: String(entry.text) };
      }),
    });
  }

  return {
    messaging_product: 'whatsapp',
    to: params.toDigits,
    type: 'template',
    template: {
      name: params.metaTemplateName,
      language: { code: params.languageCode || 'en' },
      ...(components.length > 0 ? { components } : {}),
    },
  };
}

// ============================================================================
// Campaign Creation (Preparing -> Batched Recipients -> Scheduled) (Section 5)
// ============================================================================

export interface CreateCampaignInput {
  template: string;
  customerIds?: string[];
  recipients?: WhatsAppRecipientSelectionInput[];
  mode: 'now' | 'schedule';
  scheduledDate?: string;
  scheduledTime?: string;
  scheduledAtIso?: string;
  timezone?: string;
  idempotencyKey: string;
  createdBy: string;
  now?: Date;
}

export interface CampaignExcludedRecipient {
  sourceType: WhatsAppRecipientSourceType;
  sourceId: string;
  reasonCode: string;
  reason: string;
}

export async function createWhatsAppMarketingCampaign(
  db: Firestore,
  input: CreateCampaignInput
): Promise<{
  campaign: WhatsAppMarketingCampaign;
  deduplicated: boolean;
  rejectedCount: number;
  excluded: CampaignExcludedRecipient[];
  sourceCounts: { customer: number; lead: number };
}> {
  const now = input.now || new Date();
  const def = TEMPLATE_DEF_BY_ID.get(String(input.template || '').trim());
  if (!def) {
    throw new Error(`Template "${input.template}" is not in the allowed 13 marketing templates.`);
  }

  const idempotencyKey = String(input.idempotencyKey || '').trim();
  if (!idempotencyKey || idempotencyKey.length < 6) {
    throw new Error('A unique idempotencyKey (min 6 chars) is required to prevent duplicate submissions.');
  }

  const timezone = String(input.timezone || 'Asia/Kolkata').trim() || 'Asia/Kolkata';
  if (!isValidIanaTimezone(timezone)) {
    throw new Error(`Invalid IANA timezone "${timezone}".`);
  }

  let scheduledDateUtc: Date;
  if (input.mode === 'now') {
    scheduledDateUtc = now;
  } else {
    if (input.scheduledAtIso) {
      const parsed = new Date(input.scheduledAtIso);
      if (Number.isNaN(parsed.getTime())) {
        throw new Error('Invalid scheduledAtIso timestamp.');
      }
      scheduledDateUtc = parsed;
    } else if (input.scheduledDate && input.scheduledTime) {
      scheduledDateUtc = convertLocalDateTimeToUtc(input.scheduledDate, input.scheduledTime, timezone);
    } else {
      throw new Error('Scheduled campaigns require date and time.');
    }

    if (scheduledDateUtc.getTime() <= now.getTime()) {
      throw new Error('Scheduled execution time must be in the future.');
    }
  }

  const rawSelections: WhatsAppRecipientSelectionInput[] = [];
  if (Array.isArray(input.recipients) && input.recipients.length > 0) {
    for (const r of input.recipients) {
      const st = r?.sourceType === 'lead' ? 'lead' : r?.sourceType === 'customer' ? 'customer' : null;
      const sid = String(r?.sourceId || '').trim();
      if (st && sid) rawSelections.push({ sourceType: st, sourceId: sid });
    }
  }
  if (Array.isArray(input.customerIds) && input.customerIds.length > 0) {
    for (const cid of input.customerIds) {
      const sid = String(cid || '').trim();
      if (sid) rawSelections.push({ sourceType: 'customer', sourceId: sid });
    }
  }
  if (rawSelections.length === 0) {
    throw new Error('At least one customer or lead recipient must be selected.');
  }

  // Ensure config & resolve template snapshot server-side
  const { configData, fieldTypeWarnings } = await ensureWhatsAppMarketingImageFields(db);
  const { templates } = buildSafeTemplateListAndMaskedConfig(configData, fieldTypeWarnings);
  const tplInfo = templates.find((t) => t.id === def.id)!;

  if (!tplInfo.configuredForMeta) {
    throw new Error(
      `Template "${def.id}" does not have a valid Meta-approved template name mapped in global/config. Configure its Meta template name in Setup before sending.`
    );
  }
  if (tplInfo.supportsImageHeader && !tplInfo.imageUrl) {
    throw new Error(
      `Template "${def.id}" requires a header image. Upload an image in the Setup tab before scheduling.`
    );
  }

  // Resolve all recipients server-side through the shared eligibility resolver:
  // - Customers: all records in `customers`
  // - Leads: ONLY records in `leads` whose unique leadId is NOT in `customers`
  // - Deduplicate by normalized E.164 phone (prefer customer if same phone selected in both groups)
  const batchContext = await loadEligibilityBatchContext(db);
  const seenSelectionKey = new Set<string>();
  const dedupedSelections: WhatsAppRecipientSelectionInput[] = [];
  // Process customers first so customer record wins if same phone appears in both tabs
  for (const s of [...rawSelections.filter((x) => x.sourceType === 'customer'), ...rawSelections.filter((x) => x.sourceType === 'lead')]) {
    const key = `${s.sourceType}:${s.sourceId}`;
    if (seenSelectionKey.has(key)) continue;
    seenSelectionKey.add(key);
    dedupedSelections.push(s);
  }

  const recipientById = new Map<
    string,
    {
      id: string;
      sourceType: WhatsAppRecipientSourceType;
      sourceId: string;
      customerId: string | null;
      leadId: string | null;
      canonicalIdentityKey: string;
      eligibilityReason: string;
      eligibilityCheckedAt: string;
      name: string;
      mobileNumberpluscode: string;
      normalizedDigits: string;
    }
  >();
  const excluded: CampaignExcludedRecipient[] = [];

  for (const sel of dedupedSelections) {
    const res = await resolveRecipientEligibility(db, sel.sourceType, sel.sourceId, {
      context: batchContext,
    });
    if (!res.eligible || !res.normalizedDigits || !res.e164) {
      excluded.push({
        sourceType: sel.sourceType,
        sourceId: sel.sourceId,
        reasonCode: res.reasonCode,
        reason: res.reason,
      });
      continue;
    }
    const rcpId = deterministicRecipientId(res.normalizedDigits);
    if (recipientById.has(rcpId)) {
      excluded.push({
        sourceType: sel.sourceType,
        sourceId: sel.sourceId,
        reasonCode: 'DUPLICATE_PHONE',
        reason: 'Duplicate normalized phone number already included in this campaign',
      });
      continue;
    }
    recipientById.set(rcpId, {
      id: rcpId,
      sourceType: res.sourceType,
      sourceId: res.sourceId,
      customerId: res.customerId,
      leadId: res.leadId,
      canonicalIdentityKey: res.canonicalIdentityKey,
      eligibilityReason: res.reasonCode,
      eligibilityCheckedAt: res.checkedAt,
      name: res.name,
      mobileNumberpluscode: res.e164,
      normalizedDigits: res.normalizedDigits,
    });
  }

  const rejectedCount = excluded.length;
  const eligibleRecipients = Array.from(recipientById.values());
  const sourceCounts = {
    customer: eligibleRecipients.filter((r) => r.sourceType === 'customer').length,
    lead: eligibleRecipients.filter((r) => r.sourceType === 'lead').length,
  };

  if (eligibleRecipients.length === 0) {
    throw new Error(
      'No eligible recipients found. Ensure selected customers/leads have valid international phone numbers, recorded WhatsApp marketing opt-in consent, and are not opted out or suppressed.'
    );
  }

  // Transactional idempotency reservation + campaign creation in `preparing` state
  const idemHash = crypto
    .createHash('sha256')
    .update(`${input.createdBy}:${idempotencyKey}`)
    .digest('hex')
    .slice(0, 32);
  const idemRef = db.collection(WHATSAPP_IDEMPOTENCY_COLLECTION).doc(idemHash);
  const newCampaignId = `wacamp_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const campaignRef = db.collection(WHATSAPP_CAMPAIGNS_COLLECTION).doc(newCampaignId);

  const txResult = await db.runTransaction(async (tx) => {
    const idemSnap = await tx.get(idemRef);
    if (idemSnap.exists) {
      const existingCampaignId = String(idemSnap.data()?.campaignId || '');
      if (existingCampaignId) {
        const existingCampSnap = await tx.get(
          db.collection(WHATSAPP_CAMPAIGNS_COLLECTION).doc(existingCampaignId)
        );
        if (existingCampSnap.exists) {
          return {
            deduplicated: true,
            campaignId: existingCampaignId,
            existingData: existingCampSnap.data()!,
          };
        }
      }
    }

    const nowTs = Timestamp.fromDate(now);
    const scheduledTs = Timestamp.fromDate(scheduledDateUtc);
    const campDoc = {
      template: def.id,
      metaTemplateName: tplInfo.metaTemplateName,
      languageCode: tplInfo.languageCode,
      supportsImageHeader: tplInfo.supportsImageHeader,
      bodyParameterKeys: tplInfo.bodyParameterKeys || [],
      imageUrl: tplInfo.imageUrl,
      imageStoragePath: tplInfo.imageStoragePath || '',
      scheduledAt: scheduledTs,
      timezone,
      status: 'preparing' as WhatsAppCampaignStatus,
      totalCustomers: eligibleRecipients.length,
      acceptedCount: 0,
      sentCount: 0,
      failedCount: 0,
      deliveredCount: 0,
      readCount: 0,
      skippedCount: 0,
      cancelledCount: 0,
      unknownCount: 0,
      sourceCounts,
      schemaVersion: 2,
      createdBy: input.createdBy,
      createdAt: nowTs,
      updatedAt: nowTs,
      startedAt: null,
      completedAt: null,
      cancelledAt: null,
      idempotencyKey,
      leaseOwner: null,
      leaseUntil: null,
    };

    tx.set(idemRef, {
      campaignId: newCampaignId,
      createdBy: input.createdBy,
      idempotencyKey,
      createdAt: nowTs,
    });
    tx.set(campaignRef, campDoc);

    return { deduplicated: false, campaignId: newCampaignId, existingData: campDoc };
  });

  if (txResult.deduplicated) {
    return {
      campaign: serializeCampaignDoc(txResult.campaignId, txResult.existingData),
      deduplicated: true,
      rejectedCount,
      excluded,
      sourceCounts: txResult.existingData?.sourceCounts || sourceCounts,
    };
  }

  // Populate recipients subcollection in bounded batches (<= 400 per batch)
  const nowTs = Timestamp.fromDate(now);
  for (let offset = 0; offset < eligibleRecipients.length; offset += FIRESTORE_BATCH_LIMIT) {
    const chunk = eligibleRecipients.slice(offset, offset + FIRESTORE_BATCH_LIMIT);
    const batch = db.batch();
    for (const rcp of chunk) {
      const rcpRef = campaignRef.collection('recipients').doc(rcp.id);
      batch.set(rcpRef, {
        sourceType: rcp.sourceType,
        sourceId: rcp.sourceId,
        customerId: rcp.customerId,
        leadId: rcp.leadId,
        canonicalIdentityKey: rcp.canonicalIdentityKey,
        eligibilityReason: rcp.eligibilityReason,
        eligibilityCheckedAt: rcp.eligibilityCheckedAt,
        schemaVersion: 2,
        name: rcp.name,
        mobileNumberpluscode: rcp.mobileNumberpluscode,
        status: 'pending' as WhatsAppRecipientStatus,
        attemptCount: 0,
        nextAttemptAt: null,
        leaseOwner: null,
        leaseUntil: null,
        whatsappMessageId: null,
        lastErrorCode: null,
        lastErrorMessage: null,
        createdAt: nowTs,
        updatedAt: nowTs,
        sentAt: null,
        deliveredAt: null,
        readAt: null,
        failedAt: null,
      });
    }
    await batch.commit();
  }

  // Verify populated recipient count, then transition campaign from preparing -> scheduled
  const verifySnap = await campaignRef.collection('recipients').get();
  if (verifySnap.size !== eligibleRecipients.length) {
    await campaignRef.update({
      status: 'failed',
      updatedAt: Timestamp.fromDate(new Date()),
    });
    throw new Error(
      `Recipient batch verification failed: expected ${eligibleRecipients.length}, wrote ${verifySnap.size}.`
    );
  }

  const readyTs = Timestamp.fromDate(new Date());
  await campaignRef.update({
    status: 'scheduled',
    updatedAt: readyTs,
  });

  // Persist durable task outbox entry for Cloud Tasks / Scheduler activation
  const outboxId = `activate_${newCampaignId}`;
  await db.collection(WHATSAPP_TASK_OUTBOX_COLLECTION).doc(outboxId).set({
    id: outboxId,
    taskType: 'campaign_activate',
    campaignId: newCampaignId,
    state: 'pending',
    availableAt: Timestamp.fromDate(scheduledDateUtc),
    createdAt: readyTs,
    updatedAt: readyTs,
  });

  const finalSnap = await campaignRef.get();
  return {
    campaign: serializeCampaignDoc(finalSnap.id, finalSnap.data()!),
    deduplicated: false,
    rejectedCount,
    excluded,
    sourceCounts,
  };
}

// ============================================================================
// Cancellation of Pending / Unsent Work (Section 6)
// ============================================================================

export async function cancelWhatsAppCampaign(
  db: Firestore,
  campaignId: string,
  now: Date = new Date()
): Promise<WhatsAppMarketingCampaign> {
  const campaignRef = db.collection(WHATSAPP_CAMPAIGNS_COLLECTION).doc(campaignId);
  const snap = await campaignRef.get();
  if (!snap.exists) {
    throw new Error(`Campaign "${campaignId}" not found.`);
  }
  const data = snap.data()!;
  if (data.status === 'completed' || data.status === 'failed') {
    throw new Error(`Campaign "${campaignId}" is already ${data.status} and cannot be cancelled.`);
  }

  const nowTs = Timestamp.fromDate(now);
  await campaignRef.update({
    status: 'cancelled',
    cancelledAt: nowTs,
    updatedAt: nowTs,
    leaseOwner: null,
    leaseUntil: null,
  });

  // Cancel all pending / retry_wait recipients in bounded batches
  const rcpsSnap = await campaignRef.collection('recipients').get();
  const cancellable = rcpsSnap.docs.filter((d) => {
    const st = d.data().status;
    return st === 'pending' || st === 'retry_wait';
  });

  for (let i = 0; i < cancellable.length; i += FIRESTORE_BATCH_LIMIT) {
    const chunk = cancellable.slice(i, i + FIRESTORE_BATCH_LIMIT);
    const batch = db.batch();
    for (const d of chunk) {
      batch.update(d.ref, {
        status: 'cancelled',
        leaseOwner: null,
        leaseUntil: null,
        nextAttemptAt: null,
        updatedAt: nowTs,
      });
    }
    await batch.commit();
  }

  return reconcileCampaignCounters(db, campaignId, now);
}

// ============================================================================
// Counter Reconciliation & Stale Preparation Recovery (Section 5 & 6)
// ============================================================================

export async function reconcileCampaignCounters(
  db: Firestore,
  campaignId: string,
  now: Date = new Date()
): Promise<WhatsAppMarketingCampaign> {
  const campaignRef = db.collection(WHATSAPP_CAMPAIGNS_COLLECTION).doc(campaignId);
  const [campSnap, rcpsSnap] = await Promise.all([
    campaignRef.get(),
    campaignRef.collection('recipients').get(),
  ]);
  if (!campSnap.exists) {
    throw new Error(`Campaign "${campaignId}" not found.`);
  }

  let sentCount = 0;
  let deliveredCount = 0;
  let readCount = 0;
  let failedCount = 0;
  let skippedCount = 0;
  let cancelledCount = 0;
  let unknownCount = 0;
  let allTerminal = true;

  for (const d of rcpsSnap.docs) {
    const r = d.data();
    const st = r.status as WhatsAppRecipientStatus;
    if (!TERMINAL_DISPATCH_STATUSES.has(st)) {
      allTerminal = false;
    }
    // Cumulative delivery milestones: sent >= delivered >= read
    if (r.sentAt || st === 'sent' || st === 'delivered' || st === 'read') {
      sentCount++;
    }
    if (r.deliveredAt || st === 'delivered' || st === 'read') {
      deliveredCount++;
    }
    if (r.readAt || st === 'read') {
      readCount++;
    }
    if (st === 'failed') failedCount++;
    if (st === 'skipped') skippedCount++;
    if (st === 'cancelled') cancelledCount++;
    if (st === 'unknown') unknownCount++;
  }

  const campData = campSnap.data()!;
  let nextStatus: WhatsAppCampaignStatus = campData.status;
  let completedAt = campData.completedAt || null;

  if (campData.status === 'cancelled') {
    nextStatus = 'cancelled';
  } else if (allTerminal && rcpsSnap.size > 0) {
    if (!completedAt) completedAt = Timestamp.fromDate(now);
    if (sentCount === 0 && failedCount > 0 && unknownCount === 0) {
      nextStatus = 'failed';
    } else if (failedCount > 0 || unknownCount > 0 || skippedCount > 0 || cancelledCount > 0) {
      nextStatus = 'partial_failed';
    } else {
      nextStatus = 'completed';
    }
  }

  const updatePatch = {
    totalCustomers: rcpsSnap.size,
    sentCount,
    deliveredCount,
    readCount,
    failedCount,
    skippedCount,
    cancelledCount,
    unknownCount,
    status: nextStatus,
    completedAt,
    updatedAt: Timestamp.fromDate(now),
  };

  await campaignRef.update(updatePatch);
  return serializeCampaignDoc(campaignId, { ...campData, ...updatePatch });
}

export async function recoverStalePreparingCampaigns(
  db: Firestore,
  now: Date = new Date(),
  staleMs: number = DEFAULT_PREPARING_STALE_MS
): Promise<number> {
  const snap = await db
    .collection(WHATSAPP_CAMPAIGNS_COLLECTION)
    .where('status', '==', 'preparing')
    .get();

  let recovered = 0;
  for (const doc of snap.docs) {
    const data = doc.data();
    const updatedMs = timestampToMillis(data.updatedAt || data.createdAt);
    if (now.getTime() - updatedMs < staleMs) continue;

    const rcpsSnap = await doc.ref.collection('recipients').get();
    if (rcpsSnap.size === Number(data.totalCustomers || 0) && rcpsSnap.size > 0) {
      await doc.ref.update({
        status: 'scheduled',
        updatedAt: Timestamp.fromDate(now),
      });
    } else {
      await doc.ref.update({
        status: 'failed',
        updatedAt: Timestamp.fromDate(now),
      });
    }
    recovered++;
  }
  return recovered;
}

// ============================================================================
// Persistent Scheduler Worker & Lease-Based Dispatcher (Section 6)
// ============================================================================

export interface MetaDispatchResult {
  outcome: 'sent' | 'retryable_error' | 'permanent_error' | 'unknown';
  whatsappMessageId?: string;
  errorCode?: string;
  errorMessage?: string;
  retryAfterSec?: number;
}

export type MetaDispatcherFn = (params: {
  endpointUrl: string;
  token: string;
  payload: Record<string, any>;
  timeoutMs?: number;
}) => Promise<MetaDispatchResult>;

export const defaultMetaDispatcher: MetaDispatcherFn = async ({
  endpointUrl,
  token,
  payload,
  timeoutMs = 15_000,
}) => {
  if (process.env.WHATSAPP_MARKETING_DRY_RUN === 'true') {
    return {
      outcome: 'permanent_error',
      errorCode: 'DRY_RUN_BLOCKED',
      errorMessage: 'WHATSAPP_MARKETING_DRY_RUN is enabled; live Meta dispatch disabled.',
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let requestSent = false;

  try {
    requestSent = true;
    const res = await fetch(endpointUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    clearTimeout(timer);

    const retryAfterHeader = res.headers.get('retry-after');
    const retryAfterSec = retryAfterHeader ? Number(retryAfterHeader) : undefined;
    const json: any = await res.json().catch(() => ({}));

    if (res.ok && json?.messages?.[0]?.id) {
      return {
        outcome: 'sent',
        whatsappMessageId: String(json.messages[0].id),
      };
    }

    const metaCode = String(json?.error?.code || res.status);
    const metaMsg = sanitizeErrorMessage(json?.error?.message || `HTTP ${res.status}`, token);

    if (res.status === 429 || res.status >= 500 || RETRYABLE_META_ERROR_CODES.has(metaCode)) {
      return {
        outcome: 'retryable_error',
        errorCode: metaCode,
        errorMessage: metaMsg,
        retryAfterSec: Number.isFinite(retryAfterSec) ? retryAfterSec : undefined,
      };
    }

    return {
      outcome: 'permanent_error',
      errorCode: metaCode,
      errorMessage: metaMsg,
    };
  } catch (err: any) {
    clearTimeout(timer);
    // Timeout or network drop after dispatch leaves send outcome uncertain -> mark `unknown` (do NOT blindly retry)
    if (requestSent) {
      return {
        outcome: 'unknown',
        errorCode: err?.name === 'AbortError' ? 'DISPATCH_TIMEOUT' : 'NETWORK_UNCERTAIN',
        errorMessage: sanitizeErrorMessage(err, token),
      };
    }
    return {
      outcome: 'retryable_error',
      errorCode: 'PRE_DISPATCH_ERROR',
      errorMessage: sanitizeErrorMessage(err, token),
    };
  }
};

export function computeBackoffMs(attemptCount: number, retryAfterSec?: number): number {
  if (retryAfterSec !== undefined && Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
    return Math.min(retryAfterSec * 1000, 30 * 60 * 1000);
  }
  const baseMs = Math.min(5_000 * Math.pow(2, Math.max(0, attemptCount - 1)), 15 * 60 * 1000);
  const jitter = Math.floor(Math.random() * Math.min(2_000, baseMs * 0.25));
  return baseMs + jitter;
}

export async function claimCampaignLease(
  db: Firestore,
  campaignId: string,
  workerId: string,
  now: Date = new Date(),
  leaseMs: number = DEFAULT_CAMPAIGN_LEASE_MS
): Promise<Record<string, any> | null> {
  const ref = db.collection(WHATSAPP_CAMPAIGNS_COLLECTION).doc(campaignId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return null;
    const data = snap.data()!;
    if (data.status !== 'scheduled' && data.status !== 'processing') return null;

    const scheduledMs = timestampToMillis(data.scheduledAt);
    if (scheduledMs > now.getTime()) return null;

    const leaseUntilMs = timestampToMillis(data.leaseUntil);
    if (data.leaseOwner && data.leaseOwner !== workerId && leaseUntilMs > now.getTime()) {
      return null; // Actively leased by another worker
    }

    const nowTs = Timestamp.fromDate(now);
    const leaseUntilTs = Timestamp.fromDate(new Date(now.getTime() + leaseMs));
    const patch: Record<string, any> = {
      status: 'processing',
      leaseOwner: workerId,
      leaseUntil: leaseUntilTs,
      updatedAt: nowTs,
      ...(data.startedAt ? {} : { startedAt: nowTs }),
    };
    tx.update(ref, patch);
    return { ...data, ...patch };
  });
}

export async function claimRecipientLease(
  db: Firestore,
  campaignId: string,
  recipientId: string,
  workerId: string,
  now: Date = new Date(),
  leaseMs: number = DEFAULT_RECIPIENT_LEASE_MS
): Promise<Record<string, any> | null> {
  const ref = db
    .collection(WHATSAPP_CAMPAIGNS_COLLECTION)
    .doc(campaignId)
    .collection('recipients')
    .doc(recipientId);

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return null;
    const data = snap.data()!;

    const st = data.status as WhatsAppRecipientStatus;
    if (TERMINAL_DISPATCH_STATUSES.has(st)) return null;

    if (st === 'retry_wait') {
      const nextMs = timestampToMillis(data.nextAttemptAt);
      if (nextMs > now.getTime()) return null;
    }

    if (st === 'processing') {
      const leaseUntilMs = timestampToMillis(data.leaseUntil);
      if (leaseUntilMs > now.getTime()) return null; // Active lease held
    }

    const nowTs = Timestamp.fromDate(now);
    const leaseUntilTs = Timestamp.fromDate(new Date(now.getTime() + leaseMs));
    const patch = {
      status: 'processing' as WhatsAppRecipientStatus,
      attemptCount: Number(data.attemptCount || 0) + 1,
      leaseOwner: workerId,
      leaseUntil: leaseUntilTs,
      updatedAt: nowTs,
    };
    tx.update(ref, patch);
    return { ...data, ...patch };
  });
}

export async function processDueWhatsAppCampaigns(params: {
  db: Firestore;
  workerId?: string;
  dispatcher?: MetaDispatcherFn;
  now?: Date;
  concurrency?: number;
  maxAttempts?: number;
  campaignLeaseMs?: number;
  recipientLeaseMs?: number;
}): Promise<{ processedCampaigns: number; dispatchedRecipients: number }> {
  const {
    db,
    workerId = `worker_${process.pid}_${crypto.randomBytes(3).toString('hex')}`,
    dispatcher = defaultMetaDispatcher,
    now = new Date(),
    concurrency = Math.max(1, Math.min(10, Number(process.env.WHATSAPP_CONCURRENCY || 3))),
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    campaignLeaseMs = DEFAULT_CAMPAIGN_LEASE_MS,
    recipientLeaseMs = DEFAULT_RECIPIENT_LEASE_MS,
  } = params;

  await recoverStalePreparingCampaigns(db, now);

  // Query due campaigns (scheduled or processing with scheduledAt <= now).
  // Falls back cleanly to single-field status query + in-memory scheduledAt check if composite index is still building.
  const nowTs = Timestamp.fromDate(now);
  let candidateIds: string[] = [];
  try {
    const [schedSnap, procSnap] = await Promise.all([
      db
        .collection(WHATSAPP_CAMPAIGNS_COLLECTION)
        .where('status', '==', 'scheduled')
        .where('scheduledAt', '<=', nowTs)
        .get(),
      db
        .collection(WHATSAPP_CAMPAIGNS_COLLECTION)
        .where('status', '==', 'processing')
        .where('scheduledAt', '<=', nowTs)
        .get(),
    ]);
    candidateIds = Array.from(new Set([...schedSnap.docs, ...procSnap.docs].map((d) => d.id)));
  } catch {
    const [schedSnap, procSnap] = await Promise.all([
      db.collection(WHATSAPP_CAMPAIGNS_COLLECTION).where('status', '==', 'scheduled').get(),
      db.collection(WHATSAPP_CAMPAIGNS_COLLECTION).where('status', '==', 'processing').get(),
    ]);
    candidateIds = Array.from(
      new Set(
        [...schedSnap.docs, ...procSnap.docs]
          .filter((d) => timestampToMillis(d.data()?.scheduledAt) <= now.getTime())
          .map((d) => d.id)
      )
    );
  }
  if (candidateIds.length === 0) {
    return { processedCampaigns: 0, dispatchedRecipients: 0 };
  }

  // Read server-only Meta credentials (Secret Manager / env first, transitional fallback to global/config)
  const runtimeCfg = await loadWhatsAppRuntimeConfig(db);
  const token = runtimeCfg.accessToken;
  const phoneId = runtimeCfg.phoneNumberId;
  const apiUrl = runtimeCfg.apiBaseUrl;

  let processedCampaigns = 0;
  let dispatchedRecipients = 0;

  for (const campId of candidateIds) {
    const claimedCampaign = await claimCampaignLease(db, campId, workerId, now, campaignLeaseMs);
    if (!claimedCampaign) continue;
    processedCampaigns++;

    const campRef = db.collection(WHATSAPP_CAMPAIGNS_COLLECTION).doc(campId);
    let endpointUrl: string;
    try {
      if (!token) throw new Error('whatsappToken is not configured in global/config.');
      endpointUrl = buildMetaMessagesEndpoint(apiUrl, phoneId);
    } catch (cfgErr: any) {
      await campRef.update({
        status: 'failed',
        leaseOwner: null,
        leaseUntil: null,
        updatedAt: Timestamp.fromDate(now),
      });
      continue;
    }

    const rcpsSnap = await campRef.collection('recipients').get();
    const eligibleRcpIds = rcpsSnap.docs
      .filter((d) => {
        const r = d.data();
        const st = r.status as WhatsAppRecipientStatus;
        if (st === 'pending') return true;
        if (st === 'retry_wait') return timestampToMillis(r.nextAttemptAt) <= now.getTime();
        if (st === 'processing') return timestampToMillis(r.leaseUntil) <= now.getTime();
        return false;
      })
      .map((d) => d.id);

    // Bounded concurrency worker pool
    let cursor = 0;
    const runNext = async (): Promise<void> => {
      while (cursor < eligibleRcpIds.length) {
        const rcpId = eligibleRcpIds[cursor++];

        // Recheck campaign cancellation before claiming next recipient
        const freshCampSnap = await campRef.get();
        if (!freshCampSnap.exists || freshCampSnap.data()?.status === 'cancelled') {
          break;
        }

        // Renew campaign lease periodically
        await campRef.update({
          leaseUntil: Timestamp.fromDate(new Date(Date.now() + campaignLeaseMs)),
        });

        const claimedRcp = await claimRecipientLease(db, campId, rcpId, workerId, now, recipientLeaseMs);
        if (!claimedRcp) continue;

        const rcpRef = campRef.collection('recipients').doc(rcpId);

        // Recheck cancellation AND live eligibility (consent, suppression, lead-not-converted) before calling Meta
        const rcpSourceType: WhatsAppRecipientSourceType =
          claimedRcp.sourceType === 'lead' ? 'lead' : 'customer';
        const rcpSourceId = String(
          claimedRcp.sourceId ||
            (rcpSourceType === 'lead' ? claimedRcp.leadId : claimedRcp.customerId) ||
            ''
        ).trim();

        const [campCheckSnap, liveEligibility] = await Promise.all([
          campRef.get(),
          resolveRecipientEligibility(db, rcpSourceType, rcpSourceId),
        ]);

        if (!campCheckSnap.exists || campCheckSnap.data()?.status === 'cancelled') {
          await transitionRecipientStatus(db, campId, rcpId, {
            toStatus: 'cancelled',
            now,
          });
          continue;
        }

        if (!liveEligibility.eligible) {
          await transitionRecipientStatus(db, campId, rcpId, {
            toStatus: 'skipped',
            errorCode: liveEligibility.reasonCode || 'CONSENT_REVOKED',
            errorMessage: liveEligibility.reason || 'Recipient became ineligible before dispatch',
            now,
          });
          continue;
        }

        const normPhone = normalizeInternationalPhone(claimedRcp.mobileNumberpluscode);
        if (!normPhone.valid || !normPhone.digits) {
          await transitionRecipientStatus(db, campId, rcpId, {
            toStatus: 'failed',
            errorCode: 'INVALID_PHONE',
            errorMessage: normPhone.reason || 'Invalid phone number',
            now,
          });
          continue;
        }

        const resolvedBodyParams = resolveBodyParametersForRecipient(
          Array.isArray(claimedCampaign.bodyParameterKeys) ? claimedCampaign.bodyParameterKeys : [],
          {
            name: String(claimedRcp.name || ''),
            mobileNumberpluscode: String(claimedRcp.mobileNumberpluscode || ''),
          }
        );

        const payload = buildMetaTemplateMessagePayload({
          toDigits: normPhone.digits,
          metaTemplateName: String(claimedCampaign.metaTemplateName),
          languageCode: String(claimedCampaign.languageCode || 'en'),
          supportsImageHeader: claimedCampaign.supportsImageHeader !== false,
          imageUrl: String(claimedCampaign.imageUrl || ''),
          bodyParameters: resolvedBodyParams,
        });

        dispatchedRecipients++;
        const result = await dispatcher({
          endpointUrl,
          token,
          payload,
        });

        if (result.outcome === 'sent' && result.whatsappMessageId) {
          await transitionRecipientStatus(db, campId, rcpId, {
            toStatus: 'sent',
            whatsappMessageId: result.whatsappMessageId,
            now,
          });
        } else if (result.outcome === 'retryable_error') {
          const attempts = Number(claimedRcp.attemptCount || 1);
          if (attempts >= maxAttempts) {
            await transitionRecipientStatus(db, campId, rcpId, {
              toStatus: 'failed',
              errorCode: result.errorCode || 'MAX_RETRIES_EXCEEDED',
              errorMessage: result.errorMessage || 'Exhausted retry attempts',
              now,
            });
          } else {
            const backoffMs = computeBackoffMs(attempts, result.retryAfterSec);
            await rcpRef.update({
              status: 'retry_wait',
              nextAttemptAt: Timestamp.fromDate(new Date(now.getTime() + backoffMs)),
              leaseOwner: null,
              leaseUntil: null,
              lastErrorCode: result.errorCode || 'RETRYABLE_ERROR',
              lastErrorMessage: sanitizeErrorMessage(result.errorMessage || 'Temporary failure', token),
              updatedAt: Timestamp.fromDate(now),
            });
          }
        } else if (result.outcome === 'unknown') {
          // Uncertain send outcome after dispatch -> mark `unknown` for reconciliation, do NOT blindly retry
          await transitionRecipientStatus(db, campId, rcpId, {
            toStatus: 'unknown',
            errorCode: result.errorCode || 'AMBIGUOUS_SEND',
            errorMessage: result.errorMessage || 'Send outcome uncertain after network timeout',
            now,
          });
        } else {
          await transitionRecipientStatus(db, campId, rcpId, {
            toStatus: 'failed',
            errorCode: result.errorCode || 'PERMANENT_ERROR',
            errorMessage: result.errorMessage || 'Permanent Meta API error',
            now,
          });
        }
      }
    };

    const workers = Array.from({ length: Math.min(concurrency, Math.max(1, eligibleRcpIds.length)) }, () =>
      runNext()
    );
    await Promise.all(workers);

    // Release campaign lease & reconcile counters / completion status
    await campRef.update({ leaseOwner: null, leaseUntil: null });
    await reconcileCampaignCounters(db, campId, now);
  }

  return { processedCampaigns, dispatchedRecipients };
}

/**
 * Atomically transitions a recipient status and updates campaign counters based on
 * the actual state transition (never double-counting repeated events).
 */
export async function transitionRecipientStatus(
  db: Firestore,
  campaignId: string,
  recipientId: string,
  params: {
    toStatus: WhatsAppRecipientStatus;
    whatsappMessageId?: string;
    errorCode?: string;
    errorMessage?: string;
    now?: Date;
  }
): Promise<void> {
  const now = params.now || new Date();
  const nowTs = Timestamp.fromDate(now);
  const campRef = db.collection(WHATSAPP_CAMPAIGNS_COLLECTION).doc(campaignId);
  const rcpRef = campRef.collection('recipients').doc(recipientId);

  await db.runTransaction(async (tx) => {
    const [campSnap, rcpSnap] = await Promise.all([tx.get(campRef), tx.get(rcpRef)]);
    if (!campSnap.exists || !rcpSnap.exists) return;

    const camp = campSnap.data()!;
    const rcp = rcpSnap.data()!;
    const prevStatus = rcp.status as WhatsAppRecipientStatus;

    const rcpPatch: Record<string, any> = {
      status: params.toStatus,
      leaseOwner: null,
      leaseUntil: null,
      nextAttemptAt: null,
      updatedAt: nowTs,
    };

    const campPatch: Record<string, any> = {
      updatedAt: nowTs,
    };

    if (params.whatsappMessageId) {
      rcpPatch.whatsappMessageId = params.whatsappMessageId;
      const lookupRef = db
        .collection(WHATSAPP_MESSAGE_LOOKUP_COLLECTION)
        .doc(params.whatsappMessageId);
      tx.set(lookupRef, {
        campaignId,
        recipientId,
        customerId: rcp.customerId,
        createdAt: nowTs,
      });
    }

    if (params.errorCode !== undefined) {
      rcpPatch.lastErrorCode = params.errorCode;
      campPatch.lastErrorCode = params.errorCode;
    }
    if (params.errorMessage !== undefined) {
      const cleanErr = sanitizeErrorMessage(params.errorMessage);
      rcpPatch.lastErrorMessage = cleanErr;
      campPatch.lastErrorMessage = cleanErr;
    }

    if (params.toStatus === 'sent' && !rcp.sentAt) {
      rcpPatch.sentAt = nowTs;
      campPatch.sentCount = Number(camp.sentCount || 0) + 1;
      campPatch.acceptedCount = Number(camp.acceptedCount || 0) + 1;
      if (prevStatus === 'unknown') {
        campPatch.unknownCount = Math.max(0, Number(camp.unknownCount || 0) - 1);
      }
    } else if (params.toStatus === 'failed' && prevStatus !== 'failed') {
      rcpPatch.failedAt = nowTs;
      campPatch.failedCount = Number(camp.failedCount || 0) + 1;
      if (prevStatus === 'unknown') {
        campPatch.unknownCount = Math.max(0, Number(camp.unknownCount || 0) - 1);
      }
    } else if (params.toStatus === 'skipped' && prevStatus !== 'skipped') {
      campPatch.skippedCount = Number(camp.skippedCount || 0) + 1;
    } else if (params.toStatus === 'cancelled' && prevStatus !== 'cancelled') {
      campPatch.cancelledCount = Number(camp.cancelledCount || 0) + 1;
    } else if (params.toStatus === 'unknown' && prevStatus !== 'unknown') {
      campPatch.unknownCount = Number(camp.unknownCount || 0) + 1;
    }

    tx.update(rcpRef, rcpPatch);
    tx.update(campRef, campPatch);
  });
}

// ============================================================================
// Signed Meta Webhook Verification & Out-of-Order Event Processor (Section 7)
// ============================================================================

export function verifyMetaWebhookSignature(
  rawBody: Buffer | string,
  signatureHeader: string | undefined,
  appSecret: string | undefined
): boolean {
  if (!appSecret || !signatureHeader || !signatureHeader.startsWith('sha256=')) {
    return false;
  }
  const providedHex = signatureHeader.slice(7).trim();
  if (!/^[a-fA-F0-9]{64}$/.test(providedHex)) {
    return false;
  }
  const expectedHex = crypto
    .createHmac('sha256', appSecret)
    .update(rawBody)
    .digest('hex');

  const a = Buffer.from(providedHex, 'hex');
  const b = Buffer.from(expectedHex, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export async function processMetaWebhookPayload(
  db: Firestore,
  body: any,
  now: Date = new Date()
): Promise<{
  processed: number;
  deduplicated: number;
  unmatched: number;
  inboundProcessed: number;
  optOutsRecorded: number;
}> {
  let processed = 0;
  let deduplicated = 0;
  let unmatched = 0;
  let inboundProcessed = 0;
  let optOutsRecorded = 0;
  const nowTs = Timestamp.fromDate(now);

  const entries = Array.isArray(body?.entry) ? body.entry : [];
  for (const entry of entries) {
    const changes = Array.isArray(entry?.changes) ? entry.changes : [];
    for (const change of changes) {
      // 1. Process inbound customer/lead messages & STOP / Malayalam opt-out suppression
      const inboundMessages = Array.isArray(change?.value?.messages) ? change.value.messages : [];
      for (const msg of inboundMessages) {
        const inboundId = String(msg?.id || '').trim();
        const fromRaw = String(msg?.from || '').trim();
        if (!inboundId || !fromRaw) continue;

        const inboundKey = crypto
          .createHash('sha256')
          .update(`inbound:${inboundId}`)
          .digest('hex')
          .slice(0, 32);
        const inboundRef = db.collection(WHATSAPP_INBOUND_MESSAGES_COLLECTION).doc(inboundKey);
        const existingInbound = await inboundRef.get();
        if (existingInbound.exists) {
          deduplicated++;
          continue;
        }

        const textBody =
          msg?.type === 'text'
            ? String(msg?.text?.body || '')
            : msg?.type === 'button'
              ? String(msg?.button?.text || msg?.button?.payload || '')
              : msg?.type === 'interactive'
                ? String(
                    msg?.interactive?.button_reply?.title ||
                      msg?.interactive?.list_reply?.title ||
                      ''
                  )
                : '';

        const normPhone = normalizeRecipientPhone(fromRaw);
        const optOutMatch = detectInboundOptOutIntent(textBody);
        const phoneSuppressionId =
          normPhone.valid && normPhone.digits ? computePhoneSuppressionId(normPhone.digits) : null;

        await inboundRef.set({
          id: inboundKey,
          whatsappMessageId: inboundId,
          phoneSuppressionId,
          messageType: String(msg?.type || 'unknown'),
          optOutDetected: optOutMatch.isOptOut,
          optOutKeyword: optOutMatch.matchedKeyword,
          optOutLanguage: optOutMatch.language,
          eventTimestamp: String(msg?.timestamp || ''),
          receivedAt: nowTs,
          receivedAtIso: now.toISOString(),
        });
        inboundProcessed++;

        if (optOutMatch.isOptOut && normPhone.valid && normPhone.digits) {
          await recordPhoneSuppression(db, {
            normalizedDigits: normPhone.digits,
            reason: `inbound_keyword_${optOutMatch.matchedKeyword || 'stop'}`,
            source: 'whatsapp_inbound_webhook',
            eventId: inboundId,
            occurredAtIso: now.toISOString(),
          });
          optOutsRecorded++;
        }
      }

      // 2. Process delivery/read/failure status callbacks
      const statuses = Array.isArray(change?.value?.statuses) ? change.value.statuses : [];
      for (const st of statuses) {
        const wamid = String(st?.id || '').trim();
        const statusVal = String(st?.status || '').trim().toLowerCase();
        const eventTimestamp = String(st?.timestamp || '').trim();
        if (!wamid || !statusVal) continue;

        const eventKey = crypto
          .createHash('sha256')
          .update(`${wamid}:${statusVal}:${eventTimestamp}`)
          .digest('hex')
          .slice(0, 32);
        const eventRef = db.collection(WHATSAPP_WEBHOOK_EVENTS_COLLECTION).doc(eventKey);

        // Durable deduplication check BEFORE processing
        const existingEvent = await eventRef.get();
        if (existingEvent.exists) {
          deduplicated++;
          continue;
        }

        const lookupSnap = await db.collection(WHATSAPP_MESSAGE_LOOKUP_COLLECTION).doc(wamid).get();
        if (!lookupSnap.exists) {
          // Persist unmatched event durably for reconciliation
          await eventRef.set({
            whatsappMessageId: wamid,
            status: statusVal,
            eventTimestamp,
            matched: false,
            errorCode: st?.errors?.[0]?.code ? String(st.errors[0].code) : null,
            errorMessage: st?.errors?.[0]?.title ? sanitizeErrorMessage(st.errors[0].title) : null,
            receivedAt: nowTs,
          });
          unmatched++;
          continue;
        }

        const { campaignId, recipientId } = lookupSnap.data()!;
        const campRef = db.collection(WHATSAPP_CAMPAIGNS_COLLECTION).doc(campaignId);
        const rcpRef = campRef.collection('recipients').doc(recipientId);

        const eventDate =
          eventTimestamp && /^\d+$/.test(eventTimestamp)
            ? new Date(Number(eventTimestamp) * 1000)
            : now;
        const eventTs = Timestamp.fromDate(eventDate);

        await db.runTransaction(async (tx) => {
          const [evSnap, campSnap, rcpSnap] = await Promise.all([
            tx.get(eventRef),
            tx.get(campRef),
            tx.get(rcpRef),
          ]);
          if (evSnap.exists) {
            deduplicated++;
            return;
          }

          tx.set(eventRef, {
            whatsappMessageId: wamid,
            status: statusVal,
            eventTimestamp,
            campaignId,
            recipientId,
            matched: true,
            receivedAt: nowTs,
          });

          if (!campSnap.exists || !rcpSnap.exists) return;

          const camp = campSnap.data()!;
          const rcp = rcpSnap.data()!;
          const currentStatus = rcp.status as WhatsAppRecipientStatus;
          const rcpPatch: Record<string, any> = { updatedAt: nowTs };
          const campPatch: Record<string, any> = { updatedAt: nowTs };

          if (statusVal === 'sent' || statusVal === 'delivered' || statusVal === 'read') {
            const incomingRank = DELIVERY_MILESTONE_RANK[statusVal] || 0;
            const currentRank = DELIVERY_MILESTONE_RANK[currentStatus] || 0;

            // Never regress delivered/read milestones on out-of-order events
            if (incomingRank > currentRank) {
              rcpPatch.status = statusVal;
            }

            // Cumulative monotonic milestones: sent -> delivered -> read
            if (!rcp.sentAt) {
              rcpPatch.sentAt = eventTs;
              campPatch.sentCount = Number(camp.sentCount || 0) + 1;
              if (currentStatus === 'unknown') {
                campPatch.unknownCount = Math.max(0, Number(camp.unknownCount || 0) - 1);
              }
            }
            if ((statusVal === 'delivered' || statusVal === 'read') && !rcp.deliveredAt) {
              rcpPatch.deliveredAt = eventTs;
              campPatch.deliveredCount = Number(camp.deliveredCount || 0) + 1;
            }
            if (statusVal === 'read' && !rcp.readAt) {
              rcpPatch.readAt = eventTs;
              campPatch.readCount = Number(camp.readCount || 0) + 1;
            }
          } else if (statusVal === 'failed') {
            // Track asynchronous delivery failure separately without corrupting delivered/read milestones
            const errCode = st?.errors?.[0]?.code ? String(st.errors[0].code) : 'WEBHOOK_FAILED';
            const errMsg = sanitizeErrorMessage(
              st?.errors?.[0]?.message || st?.errors?.[0]?.title || 'Asynchronous WhatsApp delivery failure'
            );
            rcpPatch.lastErrorCode = errCode;
            rcpPatch.lastErrorMessage = errMsg;
            if (!rcp.failedAt) {
              rcpPatch.failedAt = eventTs;
              campPatch.failedCount = Number(camp.failedCount || 0) + 1;
              if (currentStatus === 'unknown') {
                campPatch.unknownCount = Math.max(0, Number(camp.unknownCount || 0) - 1);
              }
            }
            if (currentStatus !== 'delivered' && currentStatus !== 'read') {
              rcpPatch.status = 'failed';
            }
          }

          tx.update(rcpRef, rcpPatch);
          tx.update(campRef, campPatch);
          processed++;
        });
      }
    }
  }

  return { processed, deduplicated, unmatched, inboundProcessed, optOutsRecorded };
}

// ============================================================================
// Serializers
// ============================================================================

export function serializeCampaignDoc(id: string, data: Record<string, any>): WhatsAppMarketingCampaign {
  return {
    id,
    template: data.template,
    metaTemplateName: String(data.metaTemplateName || ''),
    languageCode: String(data.languageCode || 'en'),
    imageUrl: String(data.imageUrl || ''),
    imageStoragePath: String(data.imageStoragePath || ''),
    scheduledAt: timestampToIso(data.scheduledAt) || new Date().toISOString(),
    timezone: String(data.timezone || 'Asia/Kolkata'),
    status: data.status || 'scheduled',
    totalCustomers: Number(data.totalCustomers || 0),
    acceptedCount: Number(data.acceptedCount ?? data.sentCount ?? 0),
    sentCount: Number(data.sentCount || 0),
    failedCount: Number(data.failedCount || 0),
    deliveredCount: Number(data.deliveredCount || 0),
    readCount: Number(data.readCount || 0),
    skippedCount: Number(data.skippedCount || 0),
    cancelledCount: Number(data.cancelledCount || 0),
    unknownCount: Number(data.unknownCount || 0),
    sourceCounts: data.sourceCounts || {
      customer: Number(data.totalCustomers || 0),
      lead: 0,
    },
    schemaVersion: Number(data.schemaVersion || 1),
    createdBy: String(data.createdBy || ''),
    createdAt: timestampToIso(data.createdAt) || new Date().toISOString(),
    updatedAt: timestampToIso(data.updatedAt) || new Date().toISOString(),
    startedAt: timestampToIso(data.startedAt),
    completedAt: timestampToIso(data.completedAt),
    cancelledAt: timestampToIso(data.cancelledAt),
    idempotencyKey: String(data.idempotencyKey || ''),
    leaseOwner: data.leaseOwner || null,
    leaseUntil: timestampToIso(data.leaseUntil),
    lastErrorCode: data.lastErrorCode || null,
    lastErrorMessage: data.lastErrorMessage || null,
  };
}

export function serializeRecipientDoc(id: string, data: Record<string, any>): WhatsAppMarketingRecipient {
  return {
    id,
    sourceType: data.sourceType === 'lead' ? 'lead' : 'customer',
    sourceId: String(data.sourceId || data.customerId || data.leadId || ''),
    customerId: data.customerId ? String(data.customerId) : null,
    leadId: data.leadId ? String(data.leadId) : null,
    canonicalIdentityKey: data.canonicalIdentityKey ? String(data.canonicalIdentityKey) : undefined,
    eligibilityReason: data.eligibilityReason ? String(data.eligibilityReason) : null,
    eligibilityCheckedAt: timestampToIso(data.eligibilityCheckedAt),
    name: String(data.name || ''),
    mobileNumberpluscode: String(data.mobileNumberpluscode || ''),
    status: data.status || 'pending',
    attemptCount: Number(data.attemptCount || 0),
    nextAttemptAt: timestampToIso(data.nextAttemptAt),
    leaseOwner: data.leaseOwner || null,
    leaseUntil: timestampToIso(data.leaseUntil),
    whatsappMessageId: data.whatsappMessageId || null,
    lastErrorCode: data.lastErrorCode || null,
    lastErrorMessage: data.lastErrorMessage || null,
    createdAt: timestampToIso(data.createdAt) || new Date().toISOString(),
    updatedAt: timestampToIso(data.updatedAt) || new Date().toISOString(),
    sentAt: timestampToIso(data.sentAt),
    deliveredAt: timestampToIso(data.deliveredAt),
    readAt: timestampToIso(data.readAt),
    failedAt: timestampToIso(data.failedAt),
  };
}

// ============================================================================
// Express Route Registration (Section 7 & 8)
// ============================================================================

export function registerWhatsAppMarketingRoutes(params: {
  app: express.Express;
  adminDb: Firestore | null;
  adminAuth: Auth | null;
  adminStorage: Storage | null;
  dispatcher?: MetaDispatcherFn;
  enableBackgroundWorker?: boolean;
}) {
  const { app, adminDb, adminAuth, adminStorage, dispatcher = defaultMetaDispatcher } = params;

  const imageUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_TEMPLATE_IMAGE_BYTES },
  });

  // Strict Admin Auth Middleware (verifies Firebase ID token + checks Admin role in claims or users collection)
  const requireWhatsAppMarketingAdmin = async (
    req: express.Request,
    res: express.Response,
    next: express.NextFunction
  ) => {
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    if (!adminAuth || !adminDb) {
      return res.status(503).json({ error: 'Firebase Admin SDK not initialized.' });
    }
    try {
      const decoded = await adminAuth.verifyIdToken(authHeader.slice(7));
      let isAdmin = decoded.admin === true || decoded.role === 'Admin';
      if (!isAdmin) {
        const userSnap = await adminDb.collection('users').doc(decoded.uid).get();
        if (userSnap.exists) {
          const uData = userSnap.data() || {};
          isAdmin = String(uData.role || '').toLowerCase() === 'admin';
        }
      }
      if (!isAdmin) {
        return res.status(403).json({ error: 'Administrator privileges required for WhatsApp Marketing.' });
      }
      (req as any).whatsappAdmin = { uid: decoded.uid, email: decoded.email || '' };
      return next();
    } catch {
      return res.status(401).json({ error: 'Invalid or expired authentication token.' });
    }
  };

  // Safe authenticated projection for BrandCustomizer's whatsappTemplateleadaddImage
  // (replaces direct client reads of global/config so global/config can be locked down in Firestore rules)
  app.get('/api/whatsapp/lead-image', requireWhatsAppMarketingAdmin, async (_req, res) => {
    try {
      if (!adminDb) return res.status(503).json({ error: 'Firestore unavailable' });
      const snap = await adminDb.collection(GLOBAL_CONFIG_COLLECTION).doc(GLOBAL_CONFIG_DOC_ID).get();
      const imageUrl = snap.exists ? String(snap.data()?.whatsappTemplateleadaddImage || '') : '';
      return res.json({ success: true, whatsappTemplateleadaddImage: imageUrl });
    } catch (err: any) {
      return res.status(500).json({ error: sanitizeErrorMessage(err) });
    }
  });

  app.post('/api/whatsapp/lead-image', requireWhatsAppMarketingAdmin, async (req, res) => {
    try {
      if (!adminDb) return res.status(503).json({ error: 'Firestore unavailable' });
      const url = String(req.body?.whatsappTemplateleadaddImage || '').trim();
      if (url && !url.startsWith('https://firebasestorage.googleapis.com/')) {
        return res.status(400).json({ error: 'Invalid Firebase Storage HTTPS URL.' });
      }
      await adminDb
        .collection(GLOBAL_CONFIG_COLLECTION)
        .doc(GLOBAL_CONFIG_DOC_ID)
        .set({ whatsappTemplateleadaddImage: url, updatedAt: new Date().toISOString() }, { merge: true });
      return res.json({ success: true, whatsappTemplateleadaddImage: url });
    } catch (err: any) {
      return res.status(500).json({ error: sanitizeErrorMessage(err) });
    }
  });

  // 1. GET /api/whatsapp/customers — ALL records in `customers` with suppression, phone & consent checks
  app.get('/api/whatsapp/customers', requireWhatsAppMarketingAdmin, async (req, res) => {
    try {
      if (!adminDb) return res.status(503).json({ error: 'Firestore unavailable' });
      const page = Math.max(1, Number(req.query.page || 1) || 1);
      const limit = Math.max(1, Math.min(100, Number(req.query.limit || 20) || 20));
      const search = String(req.query.search || '').trim().toLowerCase();
      const eligibleOnly = String(req.query.eligibleOnly || 'false').toLowerCase() === 'true';

      const [snap, batchContext] = await Promise.all([
        adminDb.collection('customers').get(),
        loadEligibilityBatchContext(adminDb),
      ]);
      const seenPhones = new Set<string>();
      const rows: WhatsAppMarketingCustomerRow[] = [];

      for (const d of snap.docs) {
        const data = d.data() || {};
        const elig = await resolveRecipientEligibility(adminDb, 'customer', d.id, {
          recordData: data,
          context: batchContext,
        });

        let isDuplicate = false;
        if (elig.normalizedDigits) {
          if (seenPhones.has(elig.normalizedDigits)) {
            isDuplicate = true;
          } else {
            seenPhones.add(elig.normalizedDigits);
          }
        }

        const eligible = elig.eligible && !isDuplicate;
        const reasonCode = isDuplicate ? 'DUPLICATE_PHONE' : elig.reasonCode;
        const ineligibleReason = isDuplicate
          ? 'Duplicate phone number'
          : elig.eligible
            ? null
            : elig.reason;

        if (eligibleOnly && !eligible) continue;

        if (search) {
          const hay = `${elig.name} ${elig.rawPhone} ${elig.e164 || ''} ${d.id}`.toLowerCase();
          if (!hay.includes(search)) continue;
        }

        rows.push({
          id: d.id,
          sourceType: 'customer',
          name: elig.name,
          mobileNumberpluscode: elig.e164 || elig.rawPhone || '',
          normalizedPhone: elig.e164,
          phoneValid: Boolean(elig.normalizedDigits),
          phoneError: elig.reasonCode === 'INVALID_PHONE' ? elig.reason : null,
          whatsappMarketingOptIn: elig.whatsappMarketingOptIn,
          whatsappMarketingOptOut: elig.whatsappMarketingOptOut,
          suppressed: elig.suppressed,
          whatsappMarketingConsentAt: elig.whatsappMarketingConsentAt,
          whatsappMarketingConsentSource: elig.whatsappMarketingConsentSource,
          eligible,
          reasonCode,
          ineligibleReason,
        });
      }

      rows.sort((a, b) => {
        if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

      const total = rows.length;
      const eligibleTotal = rows.filter((r) => r.eligible).length;
      const totalPages = Math.max(1, Math.ceil(total / limit));
      const safePage = Math.min(page, totalPages);
      const items = rows.slice((safePage - 1) * limit, safePage * limit);

      return res.json({
        success: true,
        items,
        page: safePage,
        limit,
        total,
        eligibleTotal,
        totalPages,
      });
    } catch (err: any) {
      return res.status(500).json({ error: sanitizeErrorMessage(err) });
    }
  });

  // Explicit customer WhatsApp marketing consent recording endpoint (Admin-only)
  app.post('/api/whatsapp/customers/:customerId/consent', requireWhatsAppMarketingAdmin, async (req, res) => {
    try {
      if (!adminDb) return res.status(503).json({ error: 'Firestore unavailable' });
      const adminUser = (req as any).whatsappAdmin;
      const customerId = String(req.params.customerId || '').trim();
      const optIn = Boolean(req.body?.optIn);
      const source = String(req.body?.source || 'admin_recorded').trim().slice(0, 100);
      const patch = await updateSourceWhatsAppConsent(adminDb, {
        sourceType: 'customer',
        sourceId: customerId,
        optIn,
        source,
        actorUid: adminUser?.uid || 'admin',
      });
      return res.json({
        success: true,
        customerId,
        whatsappMarketingOptIn: patch.whatsappMarketingOptIn,
        whatsappMarketingOptOut: patch.whatsappMarketingOptOut,
        whatsappMarketingConsentAt: patch.whatsappMarketingConsentAt,
      });
    } catch (err: any) {
      const status = String(err?.message || '').includes('not found') ? 404 : 500;
      return res.status(status).json({ error: sanitizeErrorMessage(err) });
    }
  });

  // 1b. GET /api/whatsapp/leads — ONLY `leads` whose unique leadId is NOT in `customers`
  app.get('/api/whatsapp/leads', requireWhatsAppMarketingAdmin, async (req, res) => {
    try {
      if (!adminDb) return res.status(503).json({ error: 'Firestore unavailable' });
      const page = Math.max(1, Number(req.query.page || 1) || 1);
      const limit = Math.max(1, Math.min(100, Number(req.query.limit || 20) || 20));
      const search = String(req.query.search || '').trim();
      const eligibleOnly = String(req.query.eligibleOnly || 'false').toLowerCase() === 'true';

      const result = await listUnconvertedLeadsPaginated(adminDb, {
        search,
        page,
        pageSize: limit,
        eligibleOnly,
      });

      return res.json({
        success: true,
        items: result.leads,
        page: result.pagination.page,
        limit: result.pagination.pageSize,
        total: result.pagination.total,
        eligibleTotal: result.pagination.totalEligible,
        excludedConvertedCount: result.pagination.excludedConvertedCount,
        totalPages: result.pagination.totalPages,
      });
    } catch (err: any) {
      return res.status(500).json({ error: sanitizeErrorMessage(err) });
    }
  });

  // Explicit lead WhatsApp marketing consent recording endpoint (Admin-only)
  app.post('/api/whatsapp/leads/:leadId/consent', requireWhatsAppMarketingAdmin, async (req, res) => {
    try {
      if (!adminDb) return res.status(503).json({ error: 'Firestore unavailable' });
      const adminUser = (req as any).whatsappAdmin;
      const leadId = String(req.params.leadId || '').trim();
      const optIn = Boolean(req.body?.optIn);
      const source = String(req.body?.source || 'admin_recorded').trim().slice(0, 100);
      const patch = await updateSourceWhatsAppConsent(adminDb, {
        sourceType: 'lead',
        sourceId: leadId,
        optIn,
        source,
        actorUid: adminUser?.uid || 'admin',
      });
      return res.json({
        success: true,
        leadId,
        whatsappMarketingOptIn: patch.whatsappMarketingOptIn,
        whatsappMarketingOptOut: patch.whatsappMarketingOptOut,
        whatsappMarketingConsentAt: patch.whatsappMarketingConsentAt,
      });
    } catch (err: any) {
      const status = String(err?.message || '').includes('not found') ? 404 : 500;
      return res.status(status).json({ error: sanitizeErrorMessage(err) });
    }
  });

  // 1c. POST /api/whatsapp/recipients/validate — server-side pre-flight validation & deduplication
  app.post('/api/whatsapp/recipients/validate', requireWhatsAppMarketingAdmin, async (req, res) => {
    try {
      if (!adminDb) return res.status(503).json({ error: 'Firestore unavailable' });
      const rawRecipients: WhatsAppRecipientSelectionInput[] = Array.isArray(req.body?.recipients)
        ? req.body.recipients
        : [];
      const batchContext = await loadEligibilityBatchContext(adminDb);

      const seenPhones = new Set<string>();
      const eligible: Array<{ sourceType: WhatsAppRecipientSourceType; sourceId: string; name: string; e164: string }> = [];
      const excluded: CampaignExcludedRecipient[] = [];

      const ordered = [
        ...rawRecipients.filter((r) => r?.sourceType === 'customer'),
        ...rawRecipients.filter((r) => r?.sourceType === 'lead'),
      ];

      for (const sel of ordered) {
        const st: WhatsAppRecipientSourceType = sel?.sourceType === 'lead' ? 'lead' : 'customer';
        const sid = String(sel?.sourceId || '').trim();
        if (!sid) continue;
        const r = await resolveRecipientEligibility(adminDb, st, sid, { context: batchContext });
        if (!r.eligible || !r.normalizedDigits || !r.e164) {
          excluded.push({ sourceType: st, sourceId: sid, reasonCode: r.reasonCode, reason: r.reason });
          continue;
        }
        if (seenPhones.has(r.normalizedDigits)) {
          excluded.push({
            sourceType: st,
            sourceId: sid,
            reasonCode: 'DUPLICATE_PHONE',
            reason: 'Duplicate normalized phone number already included',
          });
          continue;
        }
        seenPhones.add(r.normalizedDigits);
        eligible.push({ sourceType: st, sourceId: sid, name: r.name, e164: r.e164 });
      }

      return res.json({
        success: true,
        uniqueEligibleCount: eligible.length,
        sourceCounts: {
          customer: eligible.filter((e) => e.sourceType === 'customer').length,
          lead: eligible.filter((e) => e.sourceType === 'lead').length,
        },
        eligible,
        excluded,
      });
    } catch (err: any) {
      return res.status(500).json({ error: sanitizeErrorMessage(err) });
    }
  });

  // 2b. POST /api/whatsapp/templates/sync — sync approved WABA templates from Meta Cloud API
  app.post('/api/whatsapp/templates/sync', requireWhatsAppMarketingAdmin, async (_req, res) => {
    try {
      if (!adminDb) return res.status(503).json({ error: 'Firestore unavailable' });
      const runtimeCfg = await loadWhatsAppRuntimeConfig(adminDb);
      const templates = await syncWabaTemplatesFromMeta({
        accessToken: runtimeCfg.accessToken,
        wabaId: runtimeCfg.wabaId,
        graphApiVersion: runtimeCfg.graphApiVersion,
      });

      const nowTs = Timestamp.now();
      for (const tpl of templates) {
        await adminDb.collection(WHATSAPP_TEMPLATES_COLLECTION).doc(tpl.id).set(
          {
            ...tpl,
            updatedAt: nowTs,
          },
          { merge: true }
        );
      }

      return res.json({
        success: true,
        syncedCount: templates.length,
        graphApiVersion: runtimeCfg.graphApiVersion,
        templates,
      });
    } catch (err: any) {
      return res.status(400).json({ error: sanitizeErrorMessage(err) });
    }
  });

  // 2c. GET /api/whatsapp/health — safe integration health projection (NO secrets)
  app.get('/api/whatsapp/health', requireWhatsAppMarketingAdmin, async (_req, res) => {
    try {
      if (!adminDb) return res.status(503).json({ error: 'Firestore unavailable' });
      const runtimeCfg = await loadWhatsAppRuntimeConfig(adminDb);
      return res.json({
        success: true,
        health: {
          tokenSource: runtimeCfg.tokenSource,
          hasAccessToken: Boolean(runtimeCfg.accessToken),
          hasPhoneNumberId: Boolean(runtimeCfg.phoneNumberId),
          hasWabaId: Boolean(runtimeCfg.wabaId),
          hasWebhookAppSecret: Boolean(runtimeCfg.appSecret),
          hasWebhookVerifyToken: Boolean(runtimeCfg.webhookVerifyToken),
          graphApiVersion: runtimeCfg.graphApiVersion,
          firestoreDatabaseId: runtimeCfg.firestoreDatabaseId,
          dryRun: runtimeCfg.dryRun,
          checkedAt: new Date().toISOString(),
        },
      });
    } catch (err: any) {
      return res.status(500).json({ error: sanitizeErrorMessage(err) });
    }
  });

  // 2d. GET /api/whatsapp/inbound — paginated inbound messages & opt-out suppression log
  app.get('/api/whatsapp/inbound', requireWhatsAppMarketingAdmin, async (req, res) => {
    try {
      if (!adminDb) return res.status(503).json({ error: 'Firestore unavailable' });
      const limit = Math.max(1, Math.min(100, Number(req.query.limit || 25) || 25));
      const snap = await adminDb.collection(WHATSAPP_INBOUND_MESSAGES_COLLECTION).get();
      const items = snap.docs
        .map((d) => ({ id: d.id, ...(d.data() || {}) }))
        .sort((a: any, b: any) => String(b.receivedAtIso || '').localeCompare(String(a.receivedAtIso || '')))
        .slice(0, limit);
      return res.json({ success: true, items, total: snap.size });
    } catch (err: any) {
      return res.status(500).json({ error: sanitizeErrorMessage(err) });
    }
  });

  // 2. GET /api/whatsapp/templates — safe template metadata, conditional migration & star-masked config (NO credentials)
  app.get('/api/whatsapp/templates', requireWhatsAppMarketingAdmin, async (_req, res) => {
    try {
      if (!adminDb) return res.status(503).json({ error: 'Firestore unavailable' });
      const { createdFields, fieldTypeWarnings, configData } =
        await ensureWhatsAppMarketingImageFields(adminDb);
      const { templates, maskedConfig } = buildSafeTemplateListAndMaskedConfig(
        configData,
        fieldTypeWarnings
      );
      return res.json({
        success: true,
        templates,
        maskedConfig,
        initializedFields: createdFields,
      });
    } catch (err: any) {
      return res.status(500).json({ error: sanitizeErrorMessage(err) });
    }
  });

  // Save Meta template mapping metadata (name, languageCode, supportsImageHeader) without touching credentials
  app.post('/api/whatsapp/templates/save', requireWhatsAppMarketingAdmin, async (req, res) => {
    try {
      if (!adminDb) return res.status(503).json({ error: 'Firestore unavailable' });
      const templateId = String(req.body?.templateId || '').trim();
      const def = TEMPLATE_DEF_BY_ID.get(templateId);
      if (!def) {
        return res.status(400).json({ error: `Invalid templateId "${templateId}".` });
      }

      const metaTemplateName = String(req.body?.metaTemplateName || '').trim();
      if (metaTemplateName && !META_TEMPLATE_NAME_REGEX.test(metaTemplateName)) {
        return res.status(400).json({
          error:
            'Meta template name must contain only lowercase letters, numbers, and underscores (e.g. leafymart_diwali_offer).',
        });
      }
      const languageCode = String(req.body?.languageCode || 'en').trim() || 'en';
      const supportsImageHeader =
        req.body?.supportsImageHeader !== undefined ? Boolean(req.body.supportsImageHeader) : true;
      const bodyParameterKeys: string[] = Array.isArray(req.body?.bodyParameterKeys)
        ? req.body.bodyParameterKeys.map((k: any) => String(k || '').trim()).filter(Boolean)
        : typeof req.body?.bodyParameterKeys === 'string'
        ? req.body.bodyParameterKeys
            .split(',')
            .map((k: string) => k.trim())
            .filter(Boolean)
        : [];

      const configRef = adminDb.collection(GLOBAL_CONFIG_COLLECTION).doc(GLOBAL_CONFIG_DOC_ID);
      await adminDb.runTransaction(async (tx) => {
        const snap = await tx.get(configRef);
        const existing = snap.exists ? snap.data() || {} : {};
        const prevMetaMap =
          existing.whatsappTemplateMeta && typeof existing.whatsappTemplateMeta === 'object'
            ? { ...existing.whatsappTemplateMeta }
            : {};
        prevMetaMap[def.id] = {
          ...(prevMetaMap[def.id] || {}),
          metaTemplateName,
          languageCode,
          supportsImageHeader,
          requiresBodyParameters: bodyParameterKeys.length > 0,
          bodyParameterKeys,
          updatedAt: new Date().toISOString(),
        };
        tx.set(
          configRef,
          {
            [def.id]: metaTemplateName,
            whatsappTemplateMeta: prevMetaMap,
            updatedAt: new Date().toISOString(),
          },
          { merge: true }
        );
      });

      const { fieldTypeWarnings, configData } = await ensureWhatsAppMarketingImageFields(adminDb);
      const { templates, maskedConfig } = buildSafeTemplateListAndMaskedConfig(
        configData,
        fieldTypeWarnings
      );
      return res.json({ success: true, templates, maskedConfig });
    } catch (err: any) {
      return res.status(500).json({ error: sanitizeErrorMessage(err) });
    }
  });

  // 3. POST /api/whatsapp/upload — validated JPEG/PNG <= 5 MB upload with orphan cleanup
  app.post(
    '/api/whatsapp/upload',
    requireWhatsAppMarketingAdmin,
    (req, res, next) => {
      imageUpload.single('file')(req, res, (err: any) => {
        if (err) {
          return res.status(400).json({ error: err.message || 'Image upload failed (max 5 MB).' });
        }
        return next();
      });
    },
    async (req, res) => {
      if (!adminDb || !adminStorage) {
        return res.status(503).json({ error: 'Firebase Admin Storage/Firestore not initialized.' });
      }
      const templateId = String(req.body?.templateId || '').trim();
      const def = TEMPLATE_DEF_BY_ID.get(templateId);
      if (!def) {
        return res.status(400).json({ error: `Invalid templateId "${templateId}".` });
      }
      const file = req.file;
      if (!file || !file.buffer) {
        return res.status(400).json({ error: 'Image file is required.' });
      }

      const validation = validateTemplateImageBuffer(file.buffer);
      if (!validation.valid || !validation.mimeType || !validation.ext) {
        return res.status(400).json({ error: validation.error || 'Invalid image file.' });
      }

      const uniqueVersion = `v_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
      const storagePath = `whatsappMarketing/${def.id}/${uniqueVersion}.${validation.ext}`;
      const downloadToken = crypto.randomUUID();
      const bucket = adminStorage.bucket();
      const fileObj = bucket.file(storagePath);

      try {
        await fileObj.save(file.buffer, {
          resumable: false,
          metadata: {
            contentType: validation.mimeType,
            cacheControl: 'public, max-age=31536000, immutable',
            metadata: {
              firebaseStorageDownloadTokens: downloadToken,
              templateId: def.id,
            },
          },
        });
      } catch (uploadErr: any) {
        return res.status(500).json({
          error: `Storage upload failed: ${sanitizeErrorMessage(uploadErr)}`,
        });
      }

      const imageUrl = `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(
        storagePath
      )}?alt=media&token=${downloadToken}`;

      // Update ONLY the corresponding image field (and meta storagePath) transactionally;
      // if config write fails, clean up the newly uploaded orphan object.
      const configRef = adminDb.collection(GLOBAL_CONFIG_COLLECTION).doc(GLOBAL_CONFIG_DOC_ID);
      try {
        await adminDb.runTransaction(async (tx) => {
          const snap = await tx.get(configRef);
          const existing = snap.exists ? snap.data() || {} : {};
          const existingVal = existing[def.imageField];
          if (existingVal !== undefined && typeof existingVal !== 'string') {
            throw new Error(
              `Field ${def.imageField} has unexpected type "${typeof existingVal}". Resolve before overwriting.`
            );
          }
          const prevMetaMap =
            existing.whatsappTemplateMeta && typeof existing.whatsappTemplateMeta === 'object'
              ? { ...existing.whatsappTemplateMeta }
              : {};
          prevMetaMap[def.id] = {
            ...(prevMetaMap[def.id] || {}),
            imageStoragePath: storagePath,
            imageUpdatedAt: new Date().toISOString(),
          };
          tx.set(
            configRef,
            {
              [def.imageField]: imageUrl,
              whatsappTemplateMeta: prevMetaMap,
              updatedAt: new Date().toISOString(),
            },
            { merge: true }
          );
        });
      } catch (cfgErr: any) {
        // Orphan cleanup: delete newly uploaded file since config update failed
        await fileObj.delete().catch(() => undefined);
        return res.status(500).json({
          error: `Failed to update global/config (uploaded orphan cleaned up): ${sanitizeErrorMessage(cfgErr)}`,
        });
      }

      return res.json({
        success: true,
        templateId: def.id,
        imageField: def.imageField,
        imageUrl,
        imageStoragePath: storagePath,
      });
    }
  );

  // 4. POST /api/whatsapp/send — create immediate campaign (scheduledAt = now)
  app.post('/api/whatsapp/send', requireWhatsAppMarketingAdmin, async (req, res) => {
    try {
      if (!adminDb) return res.status(503).json({ error: 'Firestore unavailable' });
      const adminUser = (req as any).whatsappAdmin;
      const result = await createWhatsAppMarketingCampaign(adminDb, {
        template: req.body?.template,
        customerIds: req.body?.customerIds,
        recipients: req.body?.recipients,
        mode: 'now',
        timezone: req.body?.timezone || 'Asia/Kolkata',
        idempotencyKey: req.body?.idempotencyKey,
        createdBy: adminUser.uid,
      });
      if (!result.deduplicated && params.enableBackgroundWorker !== false && process.env.WHATSAPP_WORKER_DISABLED !== 'true') {
        void processDueWhatsAppCampaigns({ db: adminDb, dispatcher }).catch((err) =>
          console.error('[WHATSAPP-WORKER] Immediate dispatch error:', sanitizeErrorMessage(err))
        );
      }
      return res.status(result.deduplicated ? 200 : 201).json({
        success: true,
        ...result,
      });
    } catch (err: any) {
      return res.status(400).json({ error: sanitizeErrorMessage(err) });
    }
  });

  // 5. POST /api/whatsapp/schedule — create future campaign
  app.post('/api/whatsapp/schedule', requireWhatsAppMarketingAdmin, async (req, res) => {
    try {
      if (!adminDb) return res.status(503).json({ error: 'Firestore unavailable' });
      const adminUser = (req as any).whatsappAdmin;
      const result = await createWhatsAppMarketingCampaign(adminDb, {
        template: req.body?.template,
        customerIds: req.body?.customerIds,
        recipients: req.body?.recipients,
        mode: 'schedule',
        scheduledDate: req.body?.scheduledDate,
        scheduledTime: req.body?.scheduledTime,
        scheduledAtIso: req.body?.scheduledAtIso,
        timezone: req.body?.timezone || 'Asia/Kolkata',
        idempotencyKey: req.body?.idempotencyKey,
        createdBy: adminUser.uid,
      });
      return res.status(result.deduplicated ? 200 : 201).json({
        success: true,
        ...result,
      });
    } catch (err: any) {
      return res.status(400).json({ error: sanitizeErrorMessage(err) });
    }
  });

  // 6. GET /api/whatsapp/campaigns — paginated campaign history
  app.get('/api/whatsapp/campaigns', requireWhatsAppMarketingAdmin, async (req, res) => {
    try {
      if (!adminDb) return res.status(503).json({ error: 'Firestore unavailable' });
      const page = Math.max(1, Number(req.query.page || 1) || 1);
      const limit = Math.max(1, Math.min(50, Number(req.query.limit || 10) || 10));
      const snap = await adminDb.collection(WHATSAPP_CAMPAIGNS_COLLECTION).get();
      const all = snap.docs
        .map((d) => serializeCampaignDoc(d.id, d.data()))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

      const total = all.length;
      const totalPages = Math.max(1, Math.ceil(total / limit));
      const safePage = Math.min(page, totalPages);
      const items = all.slice((safePage - 1) * limit, safePage * limit);

      return res.json({ success: true, items, page: safePage, limit, total, totalPages });
    } catch (err: any) {
      return res.status(500).json({ error: sanitizeErrorMessage(err) });
    }
  });

  // 7. GET /api/whatsapp/campaigns/:id — campaign details + paginated recipient results
  app.get('/api/whatsapp/campaigns/:id', requireWhatsAppMarketingAdmin, async (req, res) => {
    try {
      if (!adminDb) return res.status(503).json({ error: 'Firestore unavailable' });
      const campaignId = String(req.params.id || '').trim();
      const page = Math.max(1, Number(req.query.page || 1) || 1);
      const limit = Math.max(1, Math.min(100, Number(req.query.limit || 25) || 25));

      const campRef = adminDb.collection(WHATSAPP_CAMPAIGNS_COLLECTION).doc(campaignId);
      const campSnap = await campRef.get();
      if (!campSnap.exists) {
        return res.status(404).json({ error: 'Campaign not found.' });
      }

      const sourceFilter = String(req.query.sourceType || '').trim().toLowerCase();
      const rcpsSnap = await campRef.collection('recipients').get();
      let allRcps = rcpsSnap.docs
        .map((d) => serializeRecipientDoc(d.id, d.data()))
        .sort((a, b) => a.name.localeCompare(b.name));

      if (sourceFilter === 'customer' || sourceFilter === 'lead') {
        allRcps = allRcps.filter((r) => (r.sourceType || 'customer') === sourceFilter);
      }

      const total = allRcps.length;
      const totalPages = Math.max(1, Math.ceil(total / limit));
      const safePage = Math.min(page, totalPages);
      const recipients = allRcps.slice((safePage - 1) * limit, safePage * limit);

      return res.json({
        success: true,
        campaign: serializeCampaignDoc(campSnap.id, campSnap.data()!),
        recipients,
        page: safePage,
        limit,
        total,
        totalPages,
      });
    } catch (err: any) {
      return res.status(500).json({ error: sanitizeErrorMessage(err) });
    }
  });

  // 8. POST /api/whatsapp/cancel — cancel pending work
  app.post('/api/whatsapp/cancel', requireWhatsAppMarketingAdmin, async (req, res) => {
    try {
      if (!adminDb) return res.status(503).json({ error: 'Firestore unavailable' });
      const campaignId = String(req.body?.campaignId || '').trim();
      if (!campaignId) return res.status(400).json({ error: 'campaignId is required.' });
      const campaign = await cancelWhatsAppCampaign(adminDb, campaignId);
      return res.json({ success: true, campaign });
    } catch (err: any) {
      return res.status(400).json({ error: sanitizeErrorMessage(err) });
    }
  });

  // Optional admin/Cloud Scheduler trigger endpoint for processing due campaigns
  app.post('/api/whatsapp/worker/tick', requireWhatsAppMarketingAdmin, async (_req, res) => {
    try {
      if (!adminDb) return res.status(503).json({ error: 'Firestore unavailable' });
      const summary = await processDueWhatsAppCampaigns({ db: adminDb, dispatcher });
      return res.json({ success: true, ...summary });
    } catch (err: any) {
      return res.status(500).json({ error: sanitizeErrorMessage(err) });
    }
  });

  // 9. GET /api/whatsapp/webhook — Meta verification challenge
  app.get('/api/whatsapp/webhook', (req, res) => {
    const mode = String(req.query['hub.mode'] || '');
    const token = String(req.query['hub.verify_token'] || '');
    const challenge = String(req.query['hub.challenge'] || '');
    const expected = String(process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN || '').trim();

    if (!expected || mode !== 'subscribe') {
      return res.status(403).send('Forbidden');
    }

    const a = Buffer.from(token);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(403).send('Forbidden');
    }
    return res.status(200).send(challenge);
  });

  // 10. POST /api/whatsapp/webhook — HMAC-SHA256 signed Meta status events
  app.post('/api/whatsapp/webhook', async (req, res) => {
    try {
      const appSecret = String(process.env.WHATSAPP_APP_SECRET || '').trim();
      const rawBody: Buffer | string = (req as any).rawBody || JSON.stringify(req.body || {});
      const sigHeader = req.headers['x-hub-signature-256'] as string | undefined;

      if (!verifyMetaWebhookSignature(rawBody, sigHeader, appSecret)) {
        return res.status(401).json({ error: 'Invalid webhook signature.' });
      }

      if (!adminDb) {
        return res.status(503).json({ error: 'Firestore unavailable.' });
      }

      const result = await processMetaWebhookPayload(adminDb, req.body);
      return res.status(200).json({ success: true, ...result });
    } catch (err: any) {
      return res.status(500).json({ error: sanitizeErrorMessage(err) });
    }
  });

  // Start persistent Firestore-backed polling worker (unless explicitly disabled)
  if (params.enableBackgroundWorker && adminDb && process.env.WHATSAPP_WORKER_DISABLED !== 'true') {
    const pollMs = Math.max(10_000, Number(process.env.WHATSAPP_WORKER_POLL_MS || 30_000));
    const workerId = `leafy_worker_${process.pid}_${crypto.randomBytes(3).toString('hex')}`;
    let running = false;

    const timer = setInterval(async () => {
      if (running) return;
      running = true;
      try {
        await processDueWhatsAppCampaigns({ db: adminDb, workerId, dispatcher });
      } catch (err) {
        console.error('[WHATSAPP-WORKER] Tick error:', sanitizeErrorMessage(err));
      } finally {
        running = false;
      }
    }, pollMs);
    timer.unref?.();
  }
}
