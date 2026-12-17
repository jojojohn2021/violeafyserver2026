import crypto from 'crypto';
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import { computePhoneSuppressionId } from '../config';

export const WHATSAPP_SUPPRESSIONS_COLLECTION = 'whatsappSuppressions';
export const WHATSAPP_CONSENT_HISTORY_COLLECTION = 'whatsappConsentHistory';

export type RecipientSourceType = 'customer' | 'lead';

export type EligibilityReasonCode =
  | 'ELIGIBLE'
  | 'RECORD_NOT_FOUND'
  | 'ALREADY_CONVERTED_TO_CUSTOMER'
  | 'INVALID_PHONE'
  | 'SUPPRESSED'
  | 'OPTED_OUT'
  | 'NO_CONSENT';

export interface EligibilityResolution {
  eligible: boolean;
  reasonCode: EligibilityReasonCode;
  reason: string;
  sourceType: RecipientSourceType;
  sourceId: string;
  customerId: string | null;
  leadId: string | null;
  convertedCustomerId: string | null;
  canonicalIdentityKey: string;
  name: string;
  rawPhone: string;
  normalizedDigits: string | null;
  e164: string | null;
  phoneSuppressionId: string | null;
  whatsappMarketingOptIn: boolean;
  whatsappMarketingOptOut: boolean;
  suppressed: boolean;
  whatsappMarketingConsentAt: string | null;
  whatsappMarketingConsentSource: string | null;
  leadStatus?: string | null;
  leadSource?: string | null;
  checkedAt: string;
}

export interface EligibilityBatchContext {
  convertedLeadIdToCustomerId: Map<string, string>;
  suppressedPhoneIds: Set<string>;
}

/**
 * Normalizes international phone numbers to Meta E.164 digits-only (11–15 digits) + `+<digits>`.
 * Never guesses missing country codes for 10-digit national numbers.
 */
export function normalizeRecipientPhone(raw: unknown): {
  valid: boolean;
  digits?: string;
  e164?: string;
  reason?: string;
} {
  if (raw === undefined || raw === null) {
    return { valid: false, reason: 'Missing phone number' };
  }
  let s = String(raw).trim();
  if (!s) return { valid: false, reason: 'Empty phone number' };
  if (s.startsWith('+')) s = s.slice(1).trim();
  else if (s.startsWith('00')) s = s.slice(2).trim();
  const digits = s.replace(/[\s\-\(\)\.]/g, '');
  if (!/^\d+$/.test(digits)) {
    return { valid: false, reason: 'Phone number contains non-numeric characters' };
  }
  if (digits.startsWith('0')) {
    return { valid: false, reason: 'Leading trunk prefix 0 without country code' };
  }
  if (digits.length === 10) {
    return { valid: false, reason: 'Missing international country code (10 digits)' };
  }
  if (digits.length < 11 || digits.length > 15) {
    return { valid: false, reason: `Invalid international length (${digits.length} digits; expected 11-15)` };
  }
  return { valid: true, digits, e164: `+${digits}` };
}

/**
 * Extracts raw international phone candidate from either a `customers` or `leads` document.
 */
export function extractRawPhoneFromRecord(data: Record<string, any>): string {
  const direct =
    data.mobileNumberpluscode ||
    data.mobilenumberwithcountrycode ||
    '';
  if (String(direct).trim()) return String(direct).trim();

  const cc = String(data.mobileCountrycode || data.countrymobilecode || '').trim();
  const local = String(data.mobileNumber || data.phone || '').trim();
  if (cc && local) {
    const cleanCc = cc.replace(/^\+/, '').replace(/\D/g, '');
    const cleanLocal = local.replace(/^\+/, '').replace(/\D/g, '');
    if (cleanCc && cleanLocal) {
      if (cleanLocal.startsWith(cleanCc) && cleanLocal.length >= 11) {
        return `+${cleanLocal}`;
      }
      return `+${cleanCc}${cleanLocal}`;
    }
  }
  return local;
}

/**
 * Builds a lookup map of all `leadId` / `leadslinkid` values present in `customers`
 * and all active phone suppression IDs in `whatsappSuppressions`.
 */
export async function loadEligibilityBatchContext(db: Firestore): Promise<EligibilityBatchContext> {
  const [customersSnap, suppressionsSnap] = await Promise.all([
    db.collection('customers').get(),
    db.collection(WHATSAPP_SUPPRESSIONS_COLLECTION).get().catch(() => ({ docs: [] as any[] })),
  ]);

  const convertedLeadIdToCustomerId = new Map<string, string>();
  for (const doc of customersSnap.docs) {
    const d = doc.data() || {};
    const leadId = d.leadId ? String(d.leadId).trim() : '';
    const leadsLinkId = d.leadslinkid ? String(d.leadslinkid).trim() : '';
    if (leadId) convertedLeadIdToCustomerId.set(leadId, doc.id);
    if (leadsLinkId) convertedLeadIdToCustomerId.set(leadsLinkId, doc.id);
  }

  const suppressedPhoneIds = new Set<string>();
  for (const doc of suppressionsSnap.docs) {
    const d = doc.data() || {};
    if (d.active !== false) {
      suppressedPhoneIds.add(doc.id);
    }
  }

  return { convertedLeadIdToCustomerId, suppressedPhoneIds };
}

/**
 * Checks whether a single `leadId` already exists in `customers.leadId` or `customers.leadslinkid`.
 */
export async function findConvertedCustomerForLead(
  db: Firestore,
  leadId: string,
  context?: EligibilityBatchContext
): Promise<string | null> {
  const cleanId = String(leadId || '').trim();
  if (!cleanId) return null;
  if (context) {
    return context.convertedLeadIdToCustomerId.get(cleanId) || null;
  }
  const byLeadId = await db.collection('customers').where('leadId', '==', cleanId).limit(1).get();
  if (!byLeadId.empty) return byLeadId.docs[0].id;
  const byLeadsLinkId = await db.collection('customers').where('leadslinkid', '==', cleanId).limit(1).get();
  if (!byLeadsLinkId.empty) return byLeadsLinkId.docs[0].id;
  return null;
}

/**
 * Checks if a normalized phone is actively suppressed in `whatsappSuppressions`.
 */
export async function isPhoneSuppressed(
  db: Firestore,
  normalizedDigits: string,
  context?: EligibilityBatchContext
): Promise<{ suppressed: boolean; phoneSuppressionId: string }> {
  const phoneSuppressionId = computePhoneSuppressionId(normalizedDigits);
  if (context) {
    return { suppressed: context.suppressedPhoneIds.has(phoneSuppressionId), phoneSuppressionId };
  }
  try {
    const snap = await db.collection(WHATSAPP_SUPPRESSIONS_COLLECTION).doc(phoneSuppressionId).get();
    const active = snap.exists && (snap.data()?.active !== false);
    return { suppressed: active, phoneSuppressionId };
  } catch {
    return { suppressed: false, phoneSuppressionId };
  }
}

/**
 * Shared authoritative eligibility resolver used by:
 * - GET /api/whatsapp/customers
 * - GET /api/whatsapp/leads
 * - POST /api/whatsapp/recipients/validate
 * - POST /api/whatsapp/send & /schedule
 * - Worker pre-dispatch recheck
 *
 * Enforces the business rules:
 * 1. Customers group: all records in `customers` collection.
 * 2. Leads group: ONLY records in `leads` whose unique `leadId` is NOT present in `customers` (`leadId` / `leadslinkid`).
 * 3. Both groups are treated separately; explicit WhatsApp opt-in is required; phone-level suppression overrides all opt-ins.
 */
export async function resolveRecipientEligibility(
  db: Firestore,
  sourceType: RecipientSourceType,
  sourceId: string,
  options?: {
    recordData?: Record<string, any> | null;
    context?: EligibilityBatchContext;
  }
): Promise<EligibilityResolution> {
  const checkedAt = new Date().toISOString();
  const cleanId = String(sourceId || '').trim();
  const collectionName = sourceType === 'customer' ? 'customers' : 'leads';

  let data = options?.recordData || null;
  if (!data) {
    const snap = await db.collection(collectionName).doc(cleanId).get();
    if (!snap.exists) {
      return {
        eligible: false,
        reasonCode: 'RECORD_NOT_FOUND',
        reason: `${sourceType === 'customer' ? 'Customer' : 'Lead'} record not found`,
        sourceType,
        sourceId: cleanId,
        customerId: sourceType === 'customer' ? cleanId : null,
        leadId: sourceType === 'lead' ? cleanId : null,
        convertedCustomerId: null,
        canonicalIdentityKey: `${sourceType}:${cleanId}`,
        name: '(Unknown)',
        rawPhone: '',
        normalizedDigits: null,
        e164: null,
        phoneSuppressionId: null,
        whatsappMarketingOptIn: false,
        whatsappMarketingOptOut: false,
        suppressed: false,
        whatsappMarketingConsentAt: null,
        whatsappMarketingConsentSource: null,
        checkedAt,
      };
    }
    data = snap.data() || {};
  }

  const name = String(data.name || '').trim() || (sourceType === 'customer' ? '(Unnamed Customer)' : '(Unnamed Lead)');
  const rawPhone = extractRawPhoneFromRecord(data);
  const phoneCheck = normalizeRecipientPhone(rawPhone);
  const optIn = data.whatsappMarketingOptIn === true;
  const optOut = data.whatsappMarketingOptOut === true;
  const consentAt = data.whatsappMarketingConsentAt ? String(data.whatsappMarketingConsentAt) : null;
  const consentSource = data.whatsappMarketingConsentSource ? String(data.whatsappMarketingConsentSource) : null;
  const leadStatus = sourceType === 'lead' ? String(data.status || '') || null : null;
  const leadSource = sourceType === 'lead' ? String(data.source || '') || null : null;

  // Rule 1 (Leads group restriction): reject if unique leadId exists in customers table
  let convertedCustomerId: string | null = null;
  if (sourceType === 'lead') {
    const candidateLeadId = String(data.id || cleanId).trim();
    convertedCustomerId =
      (await findConvertedCustomerForLead(db, cleanId, options?.context)) ||
      (candidateLeadId !== cleanId
        ? await findConvertedCustomerForLead(db, candidateLeadId, options?.context)
        : null);

    if (convertedCustomerId) {
      return {
        eligible: false,
        reasonCode: 'ALREADY_CONVERTED_TO_CUSTOMER',
        reason: `Lead already exists in Customers (${convertedCustomerId}); select from Customers tab instead`,
        sourceType,
        sourceId: cleanId,
        customerId: convertedCustomerId,
        leadId: cleanId,
        convertedCustomerId,
        canonicalIdentityKey: `customer:${convertedCustomerId}`,
        name,
        rawPhone,
        normalizedDigits: phoneCheck.digits || null,
        e164: phoneCheck.e164 || null,
        phoneSuppressionId: phoneCheck.digits ? computePhoneSuppressionId(phoneCheck.digits) : null,
        whatsappMarketingOptIn: optIn,
        whatsappMarketingOptOut: optOut,
        suppressed: false,
        whatsappMarketingConsentAt: consentAt,
        whatsappMarketingConsentSource: consentSource,
        leadStatus,
        leadSource,
        checkedAt,
      };
    }
  }

  if (!phoneCheck.valid || !phoneCheck.digits || !phoneCheck.e164) {
    return {
      eligible: false,
      reasonCode: 'INVALID_PHONE',
      reason: phoneCheck.reason || 'Invalid international phone number',
      sourceType,
      sourceId: cleanId,
      customerId: sourceType === 'customer' ? cleanId : null,
      leadId: sourceType === 'lead' ? cleanId : null,
      convertedCustomerId: null,
      canonicalIdentityKey: `${sourceType}:${cleanId}`,
      name,
      rawPhone,
      normalizedDigits: null,
      e164: null,
      phoneSuppressionId: null,
      whatsappMarketingOptIn: optIn,
      whatsappMarketingOptOut: optOut,
      suppressed: false,
      whatsappMarketingConsentAt: consentAt,
      whatsappMarketingConsentSource: consentSource,
      leadStatus,
      leadSource,
      checkedAt,
    };
  }

  // Phone-level suppression overrides all record-level opt-ins
  const suppressionCheck = await isPhoneSuppressed(db, phoneCheck.digits, options?.context);
  if (suppressionCheck.suppressed) {
    return {
      eligible: false,
      reasonCode: 'SUPPRESSED',
      reason: 'Phone number is globally suppressed (unsubscribed / STOP)',
      sourceType,
      sourceId: cleanId,
      customerId: sourceType === 'customer' ? cleanId : null,
      leadId: sourceType === 'lead' ? cleanId : null,
      convertedCustomerId: null,
      canonicalIdentityKey: `${sourceType}:${cleanId}`,
      name,
      rawPhone,
      normalizedDigits: phoneCheck.digits,
      e164: phoneCheck.e164,
      phoneSuppressionId: suppressionCheck.phoneSuppressionId,
      whatsappMarketingOptIn: false,
      whatsappMarketingOptOut: true,
      suppressed: true,
      whatsappMarketingConsentAt: consentAt,
      whatsappMarketingConsentSource: consentSource,
      leadStatus,
      leadSource,
      checkedAt,
    };
  }

  if (optOut) {
    return {
      eligible: false,
      reasonCode: 'OPTED_OUT',
      reason: 'Recipient opted out of WhatsApp marketing',
      sourceType,
      sourceId: cleanId,
      customerId: sourceType === 'customer' ? cleanId : null,
      leadId: sourceType === 'lead' ? cleanId : null,
      convertedCustomerId: null,
      canonicalIdentityKey: `${sourceType}:${cleanId}`,
      name,
      rawPhone,
      normalizedDigits: phoneCheck.digits,
      e164: phoneCheck.e164,
      phoneSuppressionId: suppressionCheck.phoneSuppressionId,
      whatsappMarketingOptIn: false,
      whatsappMarketingOptOut: true,
      suppressed: false,
      whatsappMarketingConsentAt: consentAt,
      whatsappMarketingConsentSource: consentSource,
      leadStatus,
      leadSource,
      checkedAt,
    };
  }

  if (!optIn) {
    return {
      eligible: false,
      reasonCode: 'NO_CONSENT',
      reason: 'Missing explicit WhatsApp marketing opt-in consent',
      sourceType,
      sourceId: cleanId,
      customerId: sourceType === 'customer' ? cleanId : null,
      leadId: sourceType === 'lead' ? cleanId : null,
      convertedCustomerId: null,
      canonicalIdentityKey: `${sourceType}:${cleanId}`,
      name,
      rawPhone,
      normalizedDigits: phoneCheck.digits,
      e164: phoneCheck.e164,
      phoneSuppressionId: suppressionCheck.phoneSuppressionId,
      whatsappMarketingOptIn: false,
      whatsappMarketingOptOut: false,
      suppressed: false,
      whatsappMarketingConsentAt: consentAt,
      whatsappMarketingConsentSource: consentSource,
      leadStatus,
      leadSource,
      checkedAt,
    };
  }

  return {
    eligible: true,
    reasonCode: 'ELIGIBLE',
    reason: 'Eligible for WhatsApp marketing',
    sourceType,
    sourceId: cleanId,
    customerId: sourceType === 'customer' ? cleanId : null,
    leadId: sourceType === 'lead' ? cleanId : null,
    convertedCustomerId: null,
    canonicalIdentityKey: `${sourceType}:${cleanId}`,
    name,
    rawPhone,
    normalizedDigits: phoneCheck.digits,
    e164: phoneCheck.e164,
    phoneSuppressionId: suppressionCheck.phoneSuppressionId,
    whatsappMarketingOptIn: true,
    whatsappMarketingOptOut: false,
    suppressed: false,
    whatsappMarketingConsentAt: consentAt,
    whatsappMarketingConsentSource: consentSource,
    leadStatus,
    leadSource,
    checkedAt,
  };
}

/**
 * Lists paginated Leads restricted STRICTLY to leads whose unique `leadId`
 * does NOT exist in the `customers` collection (`customers.leadId` or `customers.leadslinkid`).
 */
export async function listUnconvertedLeadsPaginated(
  db: Firestore,
  params: {
    search?: string;
    page?: number;
    pageSize?: number;
    eligibleOnly?: boolean;
  }
) {
  const page = Math.max(1, Number(params.page) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(params.pageSize) || 20));
  const search = String(params.search || '').trim().toLowerCase();
  const eligibleOnly = params.eligibleOnly === true;

  const [leadsSnap, context] = await Promise.all([
    db.collection('leads').get(),
    loadEligibilityBatchContext(db),
  ]);

  const rows: EligibilityResolution[] = [];
  let excludedConvertedCount = 0;

  for (const doc of leadsSnap.docs) {
    const data = doc.data() || {};
    const candidateLeadId = String(data.id || doc.id).trim();
    // Strictly exclude any lead whose unique leadId exists in customers table
    if (
      context.convertedLeadIdToCustomerId.has(doc.id) ||
      (candidateLeadId && context.convertedLeadIdToCustomerId.has(candidateLeadId))
    ) {
      excludedConvertedCount += 1;
      continue;
    }

    const res = await resolveRecipientEligibility(db, 'lead', doc.id, {
      recordData: data,
      context,
    });
    rows.push(res);
  }

  let filtered = rows;
  if (search) {
    filtered = filtered.filter(
      (r) =>
        r.name.toLowerCase().includes(search) ||
        r.rawPhone.toLowerCase().includes(search) ||
        (r.e164 || '').toLowerCase().includes(search) ||
        r.sourceId.toLowerCase().includes(search)
    );
  }
  if (eligibleOnly) {
    filtered = filtered.filter((r) => r.eligible);
  }

  filtered.sort((a, b) => a.name.localeCompare(b.name));

  const total = filtered.length;
  const totalEligible = filtered.filter((r) => r.eligible).length;
  const start = (page - 1) * pageSize;
  const paged = filtered.slice(start, start + pageSize);

  return {
    leads: paged.map((r) => ({
      id: r.sourceId,
      leadId: r.sourceId,
      sourceType: 'lead' as const,
      name: r.name,
      mobilenumberwithcountrycode: r.rawPhone,
      mobileNumberpluscode: r.e164 || r.rawPhone,
      normalizedPhone: r.e164 || null,
      normalizedDigits: r.normalizedDigits,
      status: r.leadStatus,
      source: r.leadSource,
      whatsappMarketingOptIn: r.whatsappMarketingOptIn,
      whatsappMarketingOptOut: r.whatsappMarketingOptOut,
      suppressed: r.suppressed,
      whatsappMarketingConsentAt: r.whatsappMarketingConsentAt,
      whatsappMarketingConsentSource: r.whatsappMarketingConsentSource,
      eligible: r.eligible,
      reasonCode: r.reasonCode,
      ineligibleReason: r.eligible ? null : r.reason,
    })),
    pagination: {
      page,
      pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
      totalEligible,
      excludedConvertedCount,
    },
  };
}

/**
 * Records a phone-level suppression (e.g. inbound STOP/UNSUBSCRIBE or explicit opt-out)
 * and propagates opt-out to any matching `customers` and `leads` documents.
 */
export async function recordPhoneSuppression(
  db: Firestore,
  params: {
    normalizedDigits: string;
    reason: string;
    source: string;
    eventId?: string | null;
    actorUid?: string | null;
    occurredAtIso?: string;
  }
): Promise<{ phoneSuppressionId: string; updatedCustomers: number; updatedLeads: number }> {
  const digits = String(params.normalizedDigits || '').replace(/\D/g, '');
  if (!digits) {
    throw new Error('Cannot suppress empty phone number.');
  }
  const phoneSuppressionId = computePhoneSuppressionId(digits);
  const nowIso = params.occurredAtIso || new Date().toISOString();
  const nowTs = Timestamp.now();

  await db.collection(WHATSAPP_SUPPRESSIONS_COLLECTION).doc(phoneSuppressionId).set(
    {
      phoneSuppressionId,
      active: true,
      reason: params.reason,
      source: params.source,
      lastEventId: params.eventId || null,
      actorUid: params.actorUid || null,
      suppressedAt: nowTs,
      suppressedAtIso: nowIso,
      updatedAt: nowTs,
    },
    { merge: true }
  );

  const historyId = `ch_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  await db.collection(WHATSAPP_CONSENT_HISTORY_COLLECTION).doc(historyId).set({
    id: historyId,
    phoneSuppressionId,
    action: 'opt_out_suppressed',
    reason: params.reason,
    source: params.source,
    eventId: params.eventId || null,
    actorUid: params.actorUid || null,
    recordedAt: nowTs,
    recordedAtIso: nowIso,
  });

  // Propagate opt-out to matching customers & leads so UI stays consistent
  let updatedCustomers = 0;
  let updatedLeads = 0;

  const [customersSnap, leadsSnap] = await Promise.all([
    db.collection('customers').get(),
    db.collection('leads').get(),
  ]);

  for (const doc of customersSnap.docs) {
    const raw = extractRawPhoneFromRecord(doc.data() || {});
    const norm = normalizeRecipientPhone(raw);
    if (norm.valid && norm.digits === digits) {
      await db.collection('customers').doc(doc.id).set(
        {
          whatsappMarketingOptIn: false,
          whatsappMarketingOptOut: true,
          whatsappMarketingConsentAt: nowIso,
          whatsappMarketingConsentSource: params.source,
        },
        { merge: true }
      );
      updatedCustomers += 1;
    }
  }

  for (const doc of leadsSnap.docs) {
    const raw = extractRawPhoneFromRecord(doc.data() || {});
    const norm = normalizeRecipientPhone(raw);
    if (norm.valid && norm.digits === digits) {
      await db.collection('leads').doc(doc.id).set(
        {
          whatsappMarketingOptIn: false,
          whatsappMarketingOptOut: true,
          whatsappMarketingConsentAt: nowIso,
          whatsappMarketingConsentSource: params.source,
        },
        { merge: true }
      );
      updatedLeads += 1;
    }
  }

  return { phoneSuppressionId, updatedCustomers, updatedLeads };
}

/**
 * Updates explicit WhatsApp marketing consent on a customer or lead record with append-only audit evidence.
 */
export async function updateSourceWhatsAppConsent(
  db: Firestore,
  params: {
    sourceType: RecipientSourceType;
    sourceId: string;
    optIn: boolean;
    source?: string;
    actorUid: string;
  }
) {
  const collectionName = params.sourceType === 'customer' ? 'customers' : 'leads';
  const ref = db.collection(collectionName).doc(params.sourceId);
  const snap = await ref.get();
  if (!snap.exists) {
    throw new Error(`${params.sourceType === 'customer' ? 'Customer' : 'Lead'} not found.`);
  }

  const data = snap.data() || {};
  const rawPhone = extractRawPhoneFromRecord(data);
  const phoneCheck = normalizeRecipientPhone(rawPhone);
  const nowIso = new Date().toISOString();
  const nowTs = Timestamp.now();
  const consentSource = String(params.source || 'admin_crm_consent_action').slice(0, 100);

  const patch = {
    whatsappMarketingOptIn: params.optIn,
    whatsappMarketingOptOut: !params.optIn,
    whatsappMarketingConsentAt: nowIso,
    whatsappMarketingConsentSource: consentSource,
    whatsappMarketingConsentBy: params.actorUid,
  };
  await ref.set(patch, { merge: true });

  const phoneSuppressionId = phoneCheck.valid && phoneCheck.digits
    ? computePhoneSuppressionId(phoneCheck.digits)
    : null;

  if (phoneSuppressionId) {
    if (!params.optIn) {
      await db.collection(WHATSAPP_SUPPRESSIONS_COLLECTION).doc(phoneSuppressionId).set(
        {
          phoneSuppressionId,
          active: true,
          reason: 'admin_consent_revoked',
          source: consentSource,
          actorUid: params.actorUid,
          suppressedAt: nowTs,
          suppressedAtIso: nowIso,
          updatedAt: nowTs,
        },
        { merge: true }
      );
    } else {
      // Explicit auditable admin re-opt-in clears active suppression
      const supRef = db.collection(WHATSAPP_SUPPRESSIONS_COLLECTION).doc(phoneSuppressionId);
      const supSnap = await supRef.get();
      if (supSnap.exists && supSnap.data()?.active !== false) {
        await supRef.set(
          {
            active: false,
            clearedAt: nowTs,
            clearedAtIso: nowIso,
            clearedBy: params.actorUid,
            clearedReason: 'explicit_admin_re_opt_in',
            updatedAt: nowTs,
          },
          { merge: true }
        );
      }
    }

    const historyId = `ch_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    await db.collection(WHATSAPP_CONSENT_HISTORY_COLLECTION).doc(historyId).set({
      id: historyId,
      phoneSuppressionId,
      sourceType: params.sourceType,
      sourceId: params.sourceId,
      action: params.optIn ? 'opt_in_recorded' : 'opt_out_revoked',
      source: consentSource,
      actorUid: params.actorUid,
      recordedAt: nowTs,
      recordedAtIso: nowIso,
    });
  }

  return patch;
}
