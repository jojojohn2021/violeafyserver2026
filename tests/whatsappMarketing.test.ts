import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import express from 'express';
import { Timestamp } from 'firebase-admin/firestore';
import {
  WHATSAPP_CAMPAIGNS_COLLECTION,
  WHATSAPP_MARKETING_TEMPLATE_DEFINITIONS,
  WHATSAPP_MESSAGE_LOOKUP_COLLECTION,
  WHATSAPP_WEBHOOK_EVENTS_COLLECTION,
  buildMetaMessagesEndpoint,
  buildMetaTemplateMessagePayload,
  buildSafeTemplateListAndMaskedConfig,
  cancelWhatsAppCampaign,
  checkCustomerWhatsAppConsent,
  convertLocalDateTimeToUtc,
  createWhatsAppMarketingCampaign,
  ensureWhatsAppMarketingImageFields,
  normalizeInternationalPhone,
  processDueWhatsAppCampaigns,
  processMetaWebhookPayload,
  reconcileCampaignCounters,
  recoverStalePreparingCampaigns,
  registerWhatsAppMarketingRoutes,
  validateTemplateImageBuffer,
  verifyMetaWebhookSignature,
  type MetaDispatcherFn,
} from '../src/services/whatsappMarketingService';
import { SECURITY_MODULES_CATALOG, FULL_DEFAULT_ROLE_PERMISSIONS } from '../src/utils/securityCatalog';
import {
  redactGlobalConfigForClient,
  resolvePinnedGraphApiVersion,
} from '../src/services/whatsapp/config';
import {
  listUnconvertedLeadsPaginated,
  resolveRecipientEligibility,
} from '../src/services/whatsapp/recipients/eligibilityService';
import { detectInboundOptOutIntent } from '../src/services/whatsapp/consent/inboundOptOut';

// ============================================================================
// In-Memory Transactional Firestore & Storage Mock (No Live Calls!)
// ============================================================================

function cloneVal<T>(v: T): T {
  if (v === null || v === undefined || typeof v !== 'object') return v;
  if (v instanceof Timestamp) return Timestamp.fromMillis(v.toMillis()) as unknown as T;
  if (v instanceof Date) return new Date(v.getTime()) as unknown as T;
  if (Array.isArray(v)) return v.map((x) => cloneVal(x)) as unknown as T;
  const out: Record<string, any> = {};
  for (const [k, val] of Object.entries(v as any)) {
    out[k] = cloneVal(val);
  }
  return out as T;
}

function toComparable(v: any): any {
  if (v instanceof Timestamp) return v.toMillis();
  if (v instanceof Date) return v.getTime();
  return v;
}

class MockFirestore {
  store = new Map<string, Record<string, any>>();
  failNextGlobalWrite = false;
  private txChain: Promise<any> = Promise.resolve();

  private getDoc(path: string) {
    const val = this.store.get(path);
    return {
      id: path.split('/').pop()!,
      exists: val !== undefined,
      ref: this.docRef(path),
      data: () => (val !== undefined ? cloneVal(val) : undefined),
    };
  }

  private docRef(path: string): any {
    const self = this;
    return {
      id: path.split('/').pop()!,
      path,
      async get() {
        return self.getDoc(path);
      },
      async set(data: Record<string, any>, opts?: { merge?: boolean }) {
        if (self.failNextGlobalWrite && path === 'global/config') {
          self.failNextGlobalWrite = false;
          throw new Error('Simulated Firestore write failure on global/config');
        }
        if (opts?.merge && self.store.has(path)) {
          self.store.set(path, { ...self.store.get(path)!, ...cloneVal(data) });
        } else {
          self.store.set(path, cloneVal(data));
        }
      },
      async update(data: Record<string, any>) {
        if (self.failNextGlobalWrite && path === 'global/config') {
          self.failNextGlobalWrite = false;
          throw new Error('Simulated Firestore update failure on global/config');
        }
        const cur = self.store.get(path);
        if (!cur) throw new Error(`NOT_FOUND: ${path}`);
        self.store.set(path, { ...cur, ...cloneVal(data) });
      },
      async delete() {
        self.store.delete(path);
      },
      collection(subName: string) {
        return self.collection(`${path}/${subName}`);
      },
    };
  }

  collection(colPath: string, filters: Array<{ field: string; op: string; value: any }> = [], limitN?: number): any {
    const self = this;
    return {
      doc(id: string) {
        return self.docRef(`${colPath}/${id}`);
      },
      where(field: string, op: string, value: any) {
        return self.collection(colPath, [...filters, { field, op, value }], limitN);
      },
      limit(n: number) {
        return self.collection(colPath, filters, n);
      },
      async get() {
        const prefix = `${colPath}/`;
        const docs: any[] = [];
        for (const [k, v] of self.store.entries()) {
          if (!k.startsWith(prefix)) continue;
          const rest = k.slice(prefix.length);
          if (rest.includes('/')) continue; // direct children only
          let match = true;
          for (const f of filters) {
            const actual = toComparable(v[f.field]);
            const target = toComparable(f.value);
            if (f.op === '==' && actual !== target) match = false;
            if (f.op === '<=' && !(actual <= target)) match = false;
            if (f.op === '>=' && !(actual >= target)) match = false;
            if (f.op === '<' && !(actual < target)) match = false;
            if (f.op === '>' && !(actual > target)) match = false;
          }
          if (match) {
            docs.push(self.getDoc(k));
          }
        }
        const sliced = typeof limitN === 'number' ? docs.slice(0, limitN) : docs;
        return { docs: sliced, size: sliced.length, empty: sliced.length === 0 };
      },
    };
  }

  batch(): any {
    const ops: Array<() => Promise<void>> = [];
    return {
      set(ref: any, data: any, opts?: any) {
        ops.push(() => ref.set(data, opts));
      },
      update(ref: any, data: any) {
        ops.push(() => ref.update(data));
      },
      delete(ref: any) {
        ops.push(() => ref.delete());
      },
      async commit() {
        for (const op of ops) await op();
      },
    };
  }

  async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    // Serialize concurrent transactions just like real Firestore OCC conflict serialization
    const run = this.txChain.then(async () => {
      const snapshot = new Map<string, Record<string, any>>();
      for (const [k, v] of this.store.entries()) snapshot.set(k, cloneVal(v));

      const tx = {
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => {
          if (this.failNextGlobalWrite && ref.path === 'global/config') {
            this.failNextGlobalWrite = false;
            throw new Error('Simulated transactional Firestore failure on global/config');
          }
          if (opts?.merge && this.store.has(ref.path)) {
            this.store.set(ref.path, { ...this.store.get(ref.path)!, ...cloneVal(data) });
          } else {
            this.store.set(ref.path, cloneVal(data));
          }
        },
        update: (ref: any, data: any) => {
          if (this.failNextGlobalWrite && ref.path === 'global/config') {
            this.failNextGlobalWrite = false;
            throw new Error('Simulated transactional Firestore failure on global/config');
          }
          const cur = this.store.get(ref.path);
          if (!cur) throw new Error(`NOT_FOUND: ${ref.path}`);
          this.store.set(ref.path, { ...cur, ...cloneVal(data) });
        },
      };

      try {
        return await fn(tx);
      } catch (err) {
        this.store = snapshot;
        throw err;
      }
    });
    this.txChain = run.catch(() => undefined);
    return run;
  }
}

class MockStorage {
  files = new Map<string, { buffer: Buffer; metadata: any }>();
  deletedPaths: string[] = [];

  bucket() {
    const self = this;
    return {
      name: 'violeafybasket.firebasestorage.app',
      file(storagePath: string) {
        return {
          async save(buffer: Buffer, opts: any) {
            self.files.set(storagePath, { buffer, metadata: opts?.metadata });
          },
          async delete() {
            self.files.delete(storagePath);
            self.deletedPaths.push(storagePath);
          },
        };
      },
    };
  }
}

function seedBaseConfig(db: MockFirestore, overrides: Record<string, any> = {}) {
  db.store.set('global/config', {
    id: 'global',
    whatsappToken: 'EAA_SECRET_TOKEN_DO_NOT_EXPOSE_123456',
    whatsappPhoneId: '1400397416485310',
    whatsappApiUrl: 'https://graph.facebook.com/v17.0',
    whatsappTemplateLanguage: 'en',
    whatsappTemplate_Marketing_1: 'leafymart_promo_1',
    imgwhatsappTemplate_Marketing_1: 'https://firebasestorage.googleapis.com/v0/b/violeafybasket.firebasestorage.app/o/whatsappMarketing%2FwhatsappTemplate_Marketing_1%2Fv_1.jpg?alt=media&token=abc',
    unrelatedSetting: 'preserve_me',
    ...overrides,
  });
}

function makeJpegBuffer(): Buffer {
  return Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
}

function makePngBuffer(): Buffer {
  return Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
}

// ============================================================================
// 1. RBAC & Sidebar Registration
// ============================================================================

test('1. RBAC: WhatsApp Marketing is registered in SECURITY_MODULES_CATALOG and restricted to Admin', () => {
  const entry = SECURITY_MODULES_CATALOG.find((m) => m.module === 'WhatsApp Marketing');
  assert.ok(entry, 'WhatsApp Marketing module must be registered');
  assert.deepEqual(entry.submenus, ['Schedule', 'Setup']);

  const adminPerm = FULL_DEFAULT_ROLE_PERMISSIONS.Admin.find((p) => p.module === 'WhatsApp Marketing');
  assert.ok(adminPerm && adminPerm.read && adminPerm.create && adminPerm.edit && adminPerm.delete);

  const salesPerm = FULL_DEFAULT_ROLE_PERMISSIONS.Sales.find((p) => p.module === 'WhatsApp Marketing');
  assert.equal(salesPerm, undefined, 'Non-admin roles must not have default access to WhatsApp Marketing');
});

// ============================================================================
// 2. Conditional Migration, Unexpected Field Types & Masked Credentials
// ============================================================================

test('2. Setup Migration: Initializes all 13 image fields without overwriting existing values and flags bad types', async () => {
  const db = new MockFirestore();
  seedBaseConfig(db, {
    imgwhatsappTemplate_Season_1: 12345, // Unexpected type (number instead of string)
  });

  const result = await ensureWhatsAppMarketingImageFields(db as any);
  assert.equal(result.createdFields.length, 11); // 13 total - 1 existing valid - 1 bad type
  assert.equal(result.fieldTypeWarnings.length, 1);
  assert.equal(result.fieldTypeWarnings[0].field, 'imgwhatsappTemplate_Season_1');
  assert.equal(result.fieldTypeWarnings[0].actualType, 'number');

  // Existing values and unrelated fields must be preserved
  const cfg = db.store.get('global/config')!;
  assert.equal(cfg.unrelatedSetting, 'preserve_me');
  assert.equal(cfg.imgwhatsappTemplate_Season_1, 12345, 'Unexpected type must not be silently overwritten');
  assert.ok(String(cfg.imgwhatsappTemplate_Marketing_1).startsWith('https://firebasestorage.googleapis.com/'));

  // Masked config must NEVER expose plaintext token, phoneId, or apiUrl
  const { templates, maskedConfig } = buildSafeTemplateListAndMaskedConfig(cfg, result.fieldTypeWarnings);
  assert.equal(templates.length, 13);
  assert.equal(maskedConfig.whatsappToken, '****************');
  assert.equal(maskedConfig.whatsappPhoneId, '****************');
  assert.equal(maskedConfig.whatsappApiUrl, '****************');
  assert.equal(JSON.stringify({ templates, maskedConfig }).includes('EAA_SECRET_TOKEN'), false);
});

// ============================================================================
// 3. Phone Normalization, Deduplication, Consent & Image Magic-Byte Validation
// ============================================================================

test('3. Validation: Phone E.164 normalization, explicit consent (never assumed), magic-byte image & Meta URL checks', () => {
  assert.equal(normalizeInternationalPhone('+91 98765-43210').e164, '+919876543210');
  assert.equal(normalizeInternationalPhone('00919876543210').e164, '+919876543210');
  assert.equal(normalizeInternationalPhone('9876543210').valid, false, 'Must require international country code');
  assert.equal(normalizeInternationalPhone('+0123456789').valid, false);

  // Consent must never be assumed
  assert.equal(checkCustomerWhatsAppConsent({ name: 'No Consent Field' }).eligible, false);
  assert.equal(
    checkCustomerWhatsAppConsent({ whatsappMarketingOptIn: true, whatsappMarketingOptOut: true }).eligible,
    false
  );
  assert.equal(checkCustomerWhatsAppConsent({ whatsappMarketingOptIn: true }).eligible, true);

  // Image magic bytes
  assert.equal(validateTemplateImageBuffer(makeJpegBuffer()).mimeType, 'image/jpeg');
  assert.equal(validateTemplateImageBuffer(makePngBuffer()).mimeType, 'image/png');
  assert.equal(validateTemplateImageBuffer(Buffer.from('<svg></svg>')).valid, false);
  assert.equal(validateTemplateImageBuffer(Buffer.alloc(5 * 1024 * 1024 + 1, 0xff)).valid, false);

  // Graph API URL validation & no duplicate path segments
  assert.equal(
    buildMetaMessagesEndpoint('https://graph.facebook.com/v17.0/', '1400397416485310'),
    'https://graph.facebook.com/v17.0/1400397416485310/messages'
  );
  assert.equal(
    buildMetaMessagesEndpoint('https://graph.facebook.com/v17.0/1400397416485310/messages', '1400397416485310'),
    'https://graph.facebook.com/v17.0/1400397416485310/messages'
  );
  assert.throws(() => buildMetaMessagesEndpoint('https://evil.example.com/v17.0', '1400397416485310'));

  // Meta payload shape
  const payload = buildMetaTemplateMessagePayload({
    toDigits: '919876543210',
    metaTemplateName: 'leafymart_promo_1',
    languageCode: 'en',
    supportsImageHeader: true,
    imageUrl: 'https://firebasestorage.googleapis.com/v0/b/b/o/img.jpg?alt=media',
  });
  assert.equal(payload.messaging_product, 'whatsapp');
  assert.equal(payload.template.components[0].type, 'header');
  assert.equal(payload.template.components[0].parameters[0].type, 'image');
});

// ============================================================================
// 4. Campaign Creation, UTC Timezone Conversion, Past Rejection & Idempotency
// ============================================================================

test('4. Campaigns: UTC timestamps, past-time rejection, recipient deduplication & idempotency lock', async () => {
  const db = new MockFirestore();
  seedBaseConfig(db);

  // Two customers sharing same normalized phone + one without consent + one invalid phone
  db.store.set('customers/c1', { name: 'Alice', mobileNumberpluscode: '+91 98765 43210', whatsappMarketingOptIn: true });
  db.store.set('customers/c2', { name: 'Alice Dup', mobileNumberpluscode: '+919876543210', whatsappMarketingOptIn: true });
  db.store.set('customers/c3', { name: 'Bob No Consent', mobileNumberpluscode: '+919876543211' });
  db.store.set('customers/c4', { name: 'Carol Bad Phone', mobileNumberpluscode: '12345', whatsappMarketingOptIn: true });
  db.store.set('customers/c5', { name: 'Dave Valid', mobileNumberpluscode: '+919876543212', whatsappMarketingOptIn: true });

  const fixedNow = new Date('2026-12-20T04:00:00.000Z'); // 09:30 IST

  // Reject past time (09:00 IST = 03:30 UTC)
  await assert.rejects(
    () =>
      createWhatsAppMarketingCampaign(db as any, {
        template: 'whatsappTemplate_Marketing_1',
        customerIds: ['c1'],
        mode: 'schedule',
        scheduledDate: '2026-12-20',
        scheduledTime: '09:00',
        timezone: 'Asia/Kolkata',
        idempotencyKey: 'idem_past_1',
        createdBy: 'admin_1',
        now: fixedNow,
      }),
    /must be in the future/
  );

  // Schedule future time (15:30 IST = 10:00 UTC)
  const utcCheck = convertLocalDateTimeToUtc('2026-12-20', '15:30', 'Asia/Kolkata');
  assert.equal(utcCheck.toISOString(), '2026-12-20T10:00:00.000Z');

  const res1 = await createWhatsAppMarketingCampaign(db as any, {
    template: 'whatsappTemplate_Marketing_1',
    customerIds: ['c1', 'c2', 'c3', 'c4', 'c5'],
    mode: 'schedule',
    scheduledDate: '2026-12-20',
    scheduledTime: '15:30',
    timezone: 'Asia/Kolkata',
    idempotencyKey: 'idem_key_unique_001',
    createdBy: 'admin_1',
    now: fixedNow,
  });

  assert.equal(res1.deduplicated, false);
  assert.equal(res1.campaign.status, 'scheduled');
  assert.equal(res1.campaign.totalCustomers, 2); // c1 & c5 only (c2 deduped, c3 no consent, c4 bad phone)
  assert.equal(res1.campaign.scheduledAt, '2026-12-20T10:00:00.000Z');

  // Duplicate submission with same idempotencyKey returns existing campaign without creating a second one
  const res2 = await createWhatsAppMarketingCampaign(db as any, {
    template: 'whatsappTemplate_Marketing_1',
    customerIds: ['c1', 'c5'],
    mode: 'schedule',
    scheduledDate: '2026-12-20',
    scheduledTime: '15:30',
    timezone: 'Asia/Kolkata',
    idempotencyKey: 'idem_key_unique_001',
    createdBy: 'admin_1',
    now: fixedNow,
  });

  assert.equal(res2.deduplicated, true);
  assert.equal(res2.campaign.id, res1.campaign.id);
});

// ============================================================================
// 5. Persistent Worker: Leases, Competing Workers, Retry-After, Unknown & Cancellation
// ============================================================================

test('5. Worker: Competing workers, lease recovery, Retry-After, ambiguous timeout -> unknown, consent recheck & cancel', async () => {
  const db = new MockFirestore();
  seedBaseConfig(db);

  db.store.set('customers/c_ok', { name: 'Ok User', mobileNumberpluscode: '+919000000001', whatsappMarketingOptIn: true });
  db.store.set('customers/c_rate', { name: 'Rate Limited', mobileNumberpluscode: '+919000000002', whatsappMarketingOptIn: true });
  db.store.set('customers/c_timeout', { name: 'Timeout User', mobileNumberpluscode: '+919000000003', whatsappMarketingOptIn: true });
  db.store.set('customers/c_revoked', { name: 'Revoked User', mobileNumberpluscode: '+919000000004', whatsappMarketingOptIn: true });

  const t0 = new Date('2026-12-20T10:00:00.000Z');
  const { campaign } = await createWhatsAppMarketingCampaign(db as any, {
    template: 'whatsappTemplate_Marketing_1',
    customerIds: ['c_ok', 'c_rate', 'c_timeout', 'c_revoked'],
    mode: 'now',
    idempotencyKey: 'idem_worker_01',
    createdBy: 'admin_1',
    now: t0,
  });

  // Customer c_revoked opts out AFTER scheduling but BEFORE dispatch
  db.store.set('customers/c_revoked', {
    name: 'Revoked User',
    mobileNumberpluscode: '+919000000004',
    whatsappMarketingOptIn: false,
    whatsappMarketingOptOut: true,
  });

  const dispatchCalls: string[] = [];
  const mockDispatcher: MetaDispatcherFn = async ({ payload }) => {
    await new Promise((r) => setTimeout(r, 10));
    const to = String(payload.to);
    dispatchCalls.push(to);
    if (to === '919000000001') {
      return { outcome: 'sent', whatsappMessageId: 'wamid.OK_001' };
    }
    if (to === '919000000002') {
      return { outcome: 'retryable_error', errorCode: '130429', errorMessage: 'Rate limit', retryAfterSec: 60 };
    }
    if (to === '919000000003') {
      return { outcome: 'unknown', errorCode: 'DISPATCH_TIMEOUT', errorMessage: 'Request timed out' };
    }
    return { outcome: 'permanent_error', errorCode: '400', errorMessage: 'Bad request' };
  };

  // Run two competing workers concurrently against the same campaign
  const [w1, w2] = await Promise.all([
    processDueWhatsAppCampaigns({ db: db as any, workerId: 'worker_A', dispatcher: mockDispatcher, now: t0 }),
    processDueWhatsAppCampaigns({ db: db as any, workerId: 'worker_B', dispatcher: mockDispatcher, now: t0 }),
  ]);

  assert.equal(w1.processedCampaigns + w2.processedCampaigns, 1, 'Only one competing worker may claim the campaign lease');
  assert.equal(dispatchCalls.length, 3, 'c_revoked must be skipped before dispatch');

  const campAfter = db.store.get(`${WHATSAPP_CAMPAIGNS_COLLECTION}/${campaign.id}`)!;
  assert.equal(campAfter.sentCount, 1);
  assert.equal(campAfter.skippedCount, 1);
  assert.equal(campAfter.unknownCount, 1);
  assert.equal(campAfter.status, 'processing', 'Campaign remains processing while c_rate is in retry_wait');

  // Verify c_timeout is marked `unknown` and is NOT blindly retried on a subsequent tick
  const t1 = new Date(t0.getTime() + 120_000); // +2 minutes (after 60s Retry-After)
  const retryDispatcher: MetaDispatcherFn = async ({ payload }) => {
    const to = String(payload.to);
    assert.equal(to, '919000000002', 'Only retry_wait recipient should be retried; unknown must NOT be blindly retried');
    return { outcome: 'sent', whatsappMessageId: 'wamid.RETRY_002' };
  };

  await processDueWhatsAppCampaigns({ db: db as any, workerId: 'worker_C', dispatcher: retryDispatcher, now: t1 });

  const campFinal = db.store.get(`${WHATSAPP_CAMPAIGNS_COLLECTION}/${campaign.id}`)!;
  assert.equal(campFinal.sentCount, 2);
  assert.equal(campFinal.skippedCount, 1);
  assert.equal(campFinal.unknownCount, 1);
  assert.equal(campFinal.status, 'partial_failed', 'Unresolved unknown or skipped outcomes result in partial_failed');

  // Test stale preparing recovery
  db.store.set(`${WHATSAPP_CAMPAIGNS_COLLECTION}/stale_prep`, {
    status: 'preparing',
    totalCustomers: 5,
    createdAt: Timestamp.fromDate(new Date(t0.getTime() - 600_000)),
    updatedAt: Timestamp.fromDate(new Date(t0.getTime() - 600_000)),
  });
  const recovered = await recoverStalePreparingCampaigns(db as any, t0);
  assert.equal(recovered, 1);
  assert.equal(db.store.get(`${WHATSAPP_CAMPAIGNS_COLLECTION}/stale_prep`)!.status, 'failed');

  // Test cancellation of unsent scheduled campaign
  const { campaign: cCancel } = await createWhatsAppMarketingCampaign(db as any, {
    template: 'whatsappTemplate_Marketing_1',
    customerIds: ['c_ok', 'c_rate'],
    mode: 'schedule',
    scheduledAtIso: new Date(t0.getTime() + 3600_000).toISOString(),
    idempotencyKey: 'idem_cancel_01',
    createdBy: 'admin_1',
    now: t0,
  });
  const cancelled = await cancelWhatsAppCampaign(db as any, cCancel.id, t0);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.cancelledCount, 2);
});

// ============================================================================
// 6. Signed Webhooks: Verification, Out-of-Order Events & Deduplication
// ============================================================================

test('6. Webhooks: HMAC-SHA256 signature verification, deduplication, out-of-order read->delivered & unmatched retention', async () => {
  const db = new MockFirestore();
  seedBaseConfig(db);
  db.store.set('customers/c1', { name: 'Alice', mobileNumberpluscode: '+919876543210', whatsappMarketingOptIn: true });

  const t0 = new Date('2026-12-20T10:00:00.000Z');
  const { campaign } = await createWhatsAppMarketingCampaign(db as any, {
    template: 'whatsappTemplate_Marketing_1',
    customerIds: ['c1'],
    mode: 'now',
    idempotencyKey: 'idem_wh_01',
    createdBy: 'admin_1',
    now: t0,
  });

  await processDueWhatsAppCampaigns({
    db: db as any,
    now: t0,
    dispatcher: async () => ({ outcome: 'sent', whatsappMessageId: 'wamid.WH_001' }),
  });

  // Signature verification
  const secret = 'test_meta_app_secret_999';
  const bodyObj = {
    entry: [
      {
        changes: [
          {
            value: {
              statuses: [
                { id: 'wamid.WH_001', status: 'read', timestamp: '1797761000' },
                { id: 'wamid.UNMATCHED_999', status: 'delivered', timestamp: '1797761001' },
              ],
            },
          },
        ],
      },
    ],
  };
  const rawBuf = Buffer.from(JSON.stringify(bodyObj));
  const validSig = `sha256=${crypto.createHmac('sha256', secret).update(rawBuf).digest('hex')}`;

  assert.equal(verifyMetaWebhookSignature(rawBuf, validSig, secret), true);
  assert.equal(verifyMetaWebhookSignature(rawBuf, 'sha256=' + '0'.repeat(64), secret), false);
  assert.equal(verifyMetaWebhookSignature(rawBuf, undefined, secret), false);

  // Out-of-order: `read` arrives BEFORE `delivered`
  const r1 = await processMetaWebhookPayload(db as any, bodyObj, t0);
  assert.equal(r1.processed, 1);
  assert.equal(r1.unmatched, 1);

  const campAfterRead = db.store.get(`${WHATSAPP_CAMPAIGNS_COLLECTION}/${campaign.id}`)!;
  assert.equal(campAfterRead.sentCount, 1);
  assert.equal(campAfterRead.deliveredCount, 1, 'read implies delivered milestone cumulatively');
  assert.equal(campAfterRead.readCount, 1);

  // Duplicate delivery of the exact same webhook must be deduplicated (no double-counting)
  const rDup = await processMetaWebhookPayload(db as any, bodyObj, t0);
  assert.equal(rDup.deduplicated, 2);
  assert.equal(db.store.get(`${WHATSAPP_CAMPAIGNS_COLLECTION}/${campaign.id}`)!.readCount, 1);

  // Late `delivered` event arrives AFTER `read` — must NOT regress status or increment deliveredCount again
  const lateDelivered = {
    entry: [{ changes: [{ value: { statuses: [{ id: 'wamid.WH_001', status: 'delivered', timestamp: '1797760900' }] } }] }],
  };
  await processMetaWebhookPayload(db as any, lateDelivered, t0);

  const lookup = db.store.get(`${WHATSAPP_MESSAGE_LOOKUP_COLLECTION}/wamid.WH_001`)!;
  const rcp = db.store.get(`${WHATSAPP_CAMPAIGNS_COLLECTION}/${campaign.id}/recipients/${lookup.recipientId}`)!;
  assert.equal(rcp.status, 'read', 'Late delivered event must NOT regress read status');
  assert.equal(db.store.get(`${WHATSAPP_CAMPAIGNS_COLLECTION}/${campaign.id}`)!.deliveredCount, 1);

  // Reconcile counters matches exact totals
  const reconciled = await reconcileCampaignCounters(db as any, campaign.id, t0);
  assert.equal(reconciled.sentCount, 1);
  assert.equal(reconciled.deliveredCount, 1);
  assert.equal(reconciled.readCount, 1);

  // Unmatched event was durably persisted
  const unmatchedEvents = Array.from(db.store.entries()).filter(
    ([k, v]) => k.startsWith(`${WHATSAPP_WEBHOOK_EVENTS_COLLECTION}/`) && v.matched === false
  );
  assert.equal(unmatchedEvents.length, 1);
});

// ============================================================================
// 7. Express Endpoints: Auth, Upload Validation & Orphan Cleanup, Webhook HTTP
// ============================================================================

test('7. HTTP API: Blocks unauthorized access, validates uploads with orphan cleanup, and verifies webhook HTTP', async () => {
  const db = new MockFirestore();
  const storage = new MockStorage();
  seedBaseConfig(db);
  db.store.set('users/admin_uid', { role: 'Admin' });
  db.store.set('users/sales_uid', { role: 'Sales' });

  process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN = 'verify_tok_123';
  process.env.WHATSAPP_APP_SECRET = 'app_sec_456';

  const mockAuth: any = {
    async verifyIdToken(token: string) {
      if (token === 'admin_token') return { uid: 'admin_uid', email: 'admin@leafymart.com', admin: true };
      if (token === 'sales_token') return { uid: 'sales_uid', email: 'sales@leafymart.com', admin: false };
      throw new Error('Invalid token');
    },
  };

  const app = express();
  app.use(
    express.json({
      verify: (req: any, _res, buf) => {
        req.rawBody = buf;
      },
    })
  );
  registerWhatsAppMarketingRoutes({
    app,
    adminDb: db as any,
    adminAuth: mockAuth,
    adminStorage: storage as any,
    enableBackgroundWorker: false,
  });

  const server = app.listen(0);
  const port = (server.address() as any).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Unauthenticated -> 401
    const r401 = await fetch(`${base}/api/whatsapp/templates`);
    assert.equal(r401.status, 401);

    // 2. Non-admin -> 403
    const r403 = await fetch(`${base}/api/whatsapp/templates`, {
      headers: { Authorization: 'Bearer sales_token' },
    });
    assert.equal(r403.status, 403);

    // 3. Admin GET /api/whatsapp/templates -> 200, 13 templates, credentials masked
    const r200 = await fetch(`${base}/api/whatsapp/templates`, {
      headers: { Authorization: 'Bearer admin_token' },
    });
    assert.equal(r200.status, 200);
    const tplBody: any = await r200.json();
    assert.equal(tplBody.templates.length, 13);
    assert.equal(tplBody.maskedConfig.whatsappToken, '****************');
    assert.equal(JSON.stringify(tplBody).includes('EAA_SECRET_TOKEN'), false);

    // 4. Reject invalid spoofed image upload
    const badForm = new FormData();
    badForm.append('templateId', 'whatsappTemplate_Festival_Onam');
    badForm.append('file', new Blob([Buffer.from('NOT A JPEG')], { type: 'image/jpeg' }), 'fake.jpg');
    const rBadUpload = await fetch(`${base}/api/whatsapp/upload`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin_token' },
      body: badForm,
    });
    assert.equal(rBadUpload.status, 400);

    // 5. Valid JPEG upload updates ONLY imgwhatsappTemplate_Festival_Onam
    const okForm = new FormData();
    okForm.append('templateId', 'whatsappTemplate_Festival_Onam');
    okForm.append('file', new Blob([makeJpegBuffer()], { type: 'image/jpeg' }), 'onam.jpg');
    const rOkUpload = await fetch(`${base}/api/whatsapp/upload`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin_token' },
      body: okForm,
    });
    assert.equal(rOkUpload.status, 200);
    const upBody: any = await rOkUpload.json();
    assert.ok(upBody.imageStoragePath.startsWith('whatsappMarketing/whatsappTemplate_Festival_Onam/v_'));
    assert.equal(db.store.get('global/config')!.imgwhatsappTemplate_Festival_Onam, upBody.imageUrl);

    // 6. Orphan cleanup when Firestore global/config write fails
    db.failNextGlobalWrite = true;
    const failForm = new FormData();
    failForm.append('templateId', 'whatsappTemplate_Festival_Christmas');
    failForm.append('file', new Blob([makePngBuffer()], { type: 'image/png' }), 'xmas.png');
    const rOrphan = await fetch(`${base}/api/whatsapp/upload`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin_token' },
      body: failForm,
    });
    assert.equal(rOrphan.status, 500);
    assert.equal(storage.deletedPaths.length, 1, 'Uploaded orphan file must be deleted when config write fails');

    // 7. Webhook GET verification
    const rWhGet = await fetch(
      `${base}/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=verify_tok_123&hub.challenge=CHALLENGE_OK`
    );
    assert.equal(rWhGet.status, 200);
    assert.equal(await rWhGet.text(), 'CHALLENGE_OK');

    // 8. Webhook POST rejects invalid signature (401) and accepts valid signature (200)
    const whPayload = JSON.stringify({ entry: [] });
    const rWhBad = await fetch(`${base}/api/whatsapp/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': 'sha256=' + 'a'.repeat(64) },
      body: whPayload,
    });
    assert.equal(rWhBad.status, 401);

    const goodSig = `sha256=${crypto.createHmac('sha256', 'app_sec_456').update(whPayload).digest('hex')}`;
    const rWhGood = await fetch(`${base}/api/whatsapp/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': goodSig },
      body: whPayload,
    });
    assert.equal(rWhGood.status, 200);
  } finally {
    server.close();
  }
});

// ============================================================================
// Revision 2 Upgrade Tests: Leads/Customers Separation, Eligibility, Suppression & Config
// ============================================================================

function seedGlobalConfig(db: MockFirestore) {
  db.store.set('global/config', {
    whatsappToken: 'TEST_TOKEN_SECRET',
    whatsappPhoneId: '123456789012345',
    whatsappApiUrl: 'https://graph.facebook.com/v22.0',
    imgwhatsappTemplate_Marketing_1: 'https://storage.googleapis.com/violeafybasket.firebasestorage.app/whatsappMarketing/whatsappTemplate_Marketing_1/v_1.jpg',
    whatsappTemplateMeta: {
      whatsappTemplate_Marketing_1: {
        metaTemplateName: 'tempmarket_1',
        languageCode: 'en',
        supportsImageHeader: true,
        bodyParameterKeys: ['name=customerName'],
      },
    },
  });
}

test('14. Config redaction strips whatsappToken & SmtpPass; Graph API version pins >= v20', () => {
  const safe = redactGlobalConfigForClient({
    id: 'config',
    whatsappToken: 'EAAG_SECRET_TOKEN',
    SmtpPass: 'smtp_secret_pass',
    whatsappPhoneId: '123456789',
    smtpHost: 'smtp.example.com',
  });
  assert.equal('whatsappToken' in safe, false);
  assert.equal('SmtpPass' in safe, false);
  assert.equal(safe.whatsappPhoneId, '123456789');
  assert.equal(safe.smtpHost, 'smtp.example.com');

  assert.equal(resolvePinnedGraphApiVersion('v17.0'), 'v22.0');
  assert.equal(resolvePinnedGraphApiVersion('v19.0'), 'v22.0');
  assert.equal(resolvePinnedGraphApiVersion('v22.0'), 'v22.0');
});

test('15. Leads group strictly excludes leads whose leadId exists in customers; forged lead API selection is rejected', async () => {
  const db = new MockFirestore();
  seedGlobalConfig(db);

  // Regular customer converted from lead_converted_1
  db.store.set('customers/cust_conv_1', {
    name: 'Converted Customer',
    mobileNumberpluscode: '+919876543210',
    leadId: 'lead_converted_1',
    isFromLead: true,
    whatsappMarketingOptIn: true,
  });

  // Converted lead (exists in customers.leadId -> MUST be excluded from Leads list & rejected if forged as lead)
  db.store.set('leads/lead_converted_1', {
    id: 'lead_converted_1',
    name: 'Converted Lead',
    mobilenumberwithcountrycode: '+919876543210',
    status: 'Qualified',
    whatsappMarketingOptIn: true,
  });

  // Unconverted opted-in lead (NOT in customers -> MUST appear in Leads list and be eligible)
  db.store.set('leads/lead_open_2', {
    id: 'lead_open_2',
    name: 'Open Lead',
    mobilenumberwithcountrycode: '+919876500002',
    status: 'New',
    whatsappMarketingOptIn: true,
  });

  // Unconverted lead without consent (appears in Leads list as ineligible)
  db.store.set('leads/lead_noconsent_3', {
    id: 'lead_noconsent_3',
    name: 'No Consent Lead',
    mobilenumberwithcountrycode: '+919876500003',
    status: 'New',
  });

  const listed = await listUnconvertedLeadsPaginated(db as any, { page: 1, pageSize: 20 });
  assert.equal(listed.leads.length, 2, 'Converted lead must be excluded from Leads list');
  assert.equal(listed.pagination.excludedConvertedCount, 1);
  assert.ok(!listed.leads.some((l) => l.id === 'lead_converted_1'));
  assert.equal(listed.leads.find((l) => l.id === 'lead_open_2')?.eligible, true);
  assert.equal(listed.leads.find((l) => l.id === 'lead_noconsent_3')?.eligible, false);

  // Forged direct eligibility check for converted lead fails closed
  const forged = await resolveRecipientEligibility(db as any, 'lead', 'lead_converted_1');
  assert.equal(forged.eligible, false);
  assert.equal(forged.reasonCode, 'ALREADY_CONVERTED_TO_CUSTOMER');
  assert.equal(forged.convertedCustomerId, 'cust_conv_1');

  // Campaign creation with mixed Customers + Leads deduplicates & excludes forged converted lead
  const created = await createWhatsAppMarketingCampaign(db as any, {
    template: 'whatsappTemplate_Marketing_1',
    recipients: [
      { sourceType: 'customer', sourceId: 'cust_conv_1' },
      { sourceType: 'lead', sourceId: 'lead_converted_1' }, // forged -> rejected
      { sourceType: 'lead', sourceId: 'lead_open_2' }, // eligible
      { sourceType: 'lead', sourceId: 'lead_noconsent_3' }, // no consent -> rejected
    ],
    mode: 'now',
    timezone: 'Asia/Kolkata',
    idempotencyKey: 'idem_mixed_cust_lead_1',
    createdBy: 'admin_uid',
  });

  assert.equal(created.campaign.totalCustomers, 2);
  assert.deepEqual(created.sourceCounts, { customer: 1, lead: 1 });
  assert.equal(created.excluded.length, 2);
  assert.ok(created.excluded.some((e) => e.sourceId === 'lead_converted_1' && e.reasonCode === 'ALREADY_CONVERTED_TO_CUSTOMER'));
});

test('16. Same normalized phone selected in both Customers and Leads produces at most 1 recipient (Customer preferred)', async () => {
  const db = new MockFirestore();
  seedGlobalConfig(db);

  db.store.set('customers/cust_dup', {
    name: 'Same Phone Customer',
    mobileNumberpluscode: '+919900112233',
    whatsappMarketingOptIn: true,
  });
  db.store.set('leads/lead_dup', {
    id: 'lead_dup',
    name: 'Same Phone Unconverted Lead',
    mobilenumberwithcountrycode: '+919900112233',
    whatsappMarketingOptIn: true,
  });

  const created = await createWhatsAppMarketingCampaign(db as any, {
    template: 'whatsappTemplate_Marketing_1',
    recipients: [
      { sourceType: 'lead', sourceId: 'lead_dup' },
      { sourceType: 'customer', sourceId: 'cust_dup' },
    ],
    mode: 'now',
    timezone: 'Asia/Kolkata',
    idempotencyKey: 'idem_cross_group_dedup_1',
    createdBy: 'admin_uid',
  });

  assert.equal(created.campaign.totalCustomers, 1);
  assert.deepEqual(created.sourceCounts, { customer: 1, lead: 0 });
  assert.equal(created.excluded.length, 1);
  assert.equal(created.excluded[0].reasonCode, 'DUPLICATE_PHONE');
});

test('17. Inbound STOP and Malayalam opt-out webhooks record phone-level suppression (even for unknown phones) and block future sends', async () => {
  const db = new MockFirestore();
  seedGlobalConfig(db);

  assert.equal(detectInboundOptOutIntent('STOP').isOptOut, true);
  assert.equal(detectInboundOptOutIntent('Unsubscribe please').isOptOut, true);
  assert.equal(detectInboundOptOutIntent('നിർത്തുക').isOptOut, true);
  assert.equal(detectInboundOptOutIntent('Hello, when will my order arrive?').isOptOut, false);

  db.store.set('customers/cust_stop_1', {
    name: 'Stop Customer',
    mobileNumberpluscode: '+919111222333',
    whatsappMarketingOptIn: true,
  });

  const whRes = await processMetaWebhookPayload(db as any, {
    entry: [
      {
        changes: [
          {
            value: {
              messages: [
                {
                  id: 'wamid.inbound.stop.1',
                  from: '919111222333',
                  timestamp: '1700000100',
                  type: 'text',
                  text: { body: 'STOP' },
                },
                {
                  id: 'wamid.inbound.ml.2',
                  from: '919444555666', // unknown phone not yet in CRM
                  timestamp: '1700000101',
                  type: 'text',
                  text: { body: 'നിർത്തുക' },
                },
              ],
            },
          },
        ],
      },
    ],
  });

  assert.equal(whRes.inboundProcessed, 2);
  assert.equal(whRes.optOutsRecorded, 2);

  // Existing customer is now suppressed & opted out
  const eligExisting = await resolveRecipientEligibility(db as any, 'customer', 'cust_stop_1');
  assert.equal(eligExisting.eligible, false);
  assert.equal(eligExisting.reasonCode, 'SUPPRESSED');

  // Unknown phone that sent Malayalam STOP remains suppressed even if a lead is created later with optIn: true
  db.store.set('leads/lead_future_ml', {
    id: 'lead_future_ml',
    name: 'Future Lead',
    mobilenumberwithcountrycode: '+919444555666',
    whatsappMarketingOptIn: true,
  });
  const eligFuture = await resolveRecipientEligibility(db as any, 'lead', 'lead_future_ml');
  assert.equal(eligFuture.eligible, false);
  assert.equal(eligFuture.reasonCode, 'SUPPRESSED');
});

test('18. Lead converted after campaign scheduling is skipped during pre-dispatch worker recheck', async () => {
  const db = new MockFirestore();
  seedGlobalConfig(db);

  db.store.set('leads/lead_later_conv', {
    id: 'lead_later_conv',
    name: 'Soon Converted Lead',
    mobilenumberwithcountrycode: '+919777888999',
    whatsappMarketingOptIn: true,
  });

  const created = await createWhatsAppMarketingCampaign(db as any, {
    template: 'whatsappTemplate_Marketing_1',
    recipients: [{ sourceType: 'lead', sourceId: 'lead_later_conv' }],
    mode: 'now',
    timezone: 'Asia/Kolkata',
    idempotencyKey: 'idem_lead_converted_after_sched',
    createdBy: 'admin_uid',
  });
  assert.equal(created.campaign.totalCustomers, 1);

  // Lead is converted into a customer before worker dispatches
  db.store.set('customers/cust_new_from_lead', {
    name: 'Soon Converted Lead',
    mobileNumberpluscode: '+919777888999',
    leadId: 'lead_later_conv',
    isFromLead: true,
    whatsappMarketingOptIn: true,
  });

  let dispatchedCalls = 0;
  const mockDispatcher: MetaDispatcherFn = async () => {
    dispatchedCalls++;
    return { outcome: 'sent', whatsappMessageId: 'wamid.should.not.send' };
  };

  await processDueWhatsAppCampaigns({ db: db as any, dispatcher: mockDispatcher });
  assert.equal(dispatchedCalls, 0, 'Worker must skip lead that converted after scheduling');
  const updatedCamp = db.store.get(`${WHATSAPP_CAMPAIGNS_COLLECTION}/${created.campaign.id}`)!;
  assert.equal(updatedCamp.skippedCount, 1);
  assert.equal(updatedCamp.sentCount, 0);
});
