import express from "express";
import path from "path";
import { createServer as createViteServer } from "vite";
import dotenv from "dotenv";
import fs from "fs";
import { GoogleGenAI } from "@google/genai";
import { adminApp, adminAuth, adminDb, adminStorage } from "./firebase-admin";
import { getFirestore, FieldValue, Timestamp } from "firebase-admin/firestore";
import multer from 'multer';
import crypto from "crypto";
import {
  calculateCommissionPreviewInternal,
  processOrderCommissionsAuthoritative,
  refundOrderCommissionsAuthoritative,
} from "./src/services/commissionEngine";
import {
  ReferralChainService,
  resolveReferralChainAuthoritative,
  findCustomerInCollections,
} from "./src/services/referralChainService";
import { OperationsService } from "./src/services/operationsService";
import { ShipmentOperationsService } from "./src/services/shipmentOperationsService";
import { sendOrderStageWhatsAppNotification } from "./src/services/whatsappService";
import { registerProductDetailsRoutes, PRODUCT_DETAILS_COLLECTION } from "./src/services/productDetailsRoutes";
import { registerCustomerReviewRoutes, CUSTOMER_REVIEWS_COLLECTION, CUSTOMER_REVIEW_AGGREGATES_COLLECTION } from "./src/services/customerReviewService";
import { registerPreorderManagementRoutes, PREORDERS_COLLECTION, PREORDER_IDEMPOTENCY_COLLECTION, PREORDER_EVENTS_COLLECTION, PAYMENT_ALLOCATIONS_COLLECTION } from "./src/services/preorderManagementService";
import { registerAIProductContentRoutes, uploadBufferToFirebaseStorage } from "./src/services/aiProductContentService";
import { registerAICommerceAndDiscoveryRoutes, syncProductToPublicProjectionAndQueueJobs } from "./src/services/aiCommerceService";
import { registerBannerManagementRoutes, BANNERS_COLLECTION, HOME_BANNERS_COLLECTION } from "./src/services/bannerManagementService";
import { registerWhatsAppMarketingRoutes } from "./src/services/whatsappMarketingService";
import { redactGlobalConfigForClient } from "./src/services/whatsapp/config";
import { allocateUniqueEightDigitSku, enforceSkuImmutabilityOnUpdate, isValidEightDigitNumericSku } from "./src/services/skuAllocationService";

dotenv.config();

const app = express();
app.use(
  express.json({
    limit: "50mb",
    verify: (req: any, _res, buf) => {
      req.rawBody = buf;
    },
  })
);
app.use(express.urlencoded({ limit: "50mb", extended: true }));

// Multer setup for multipart/form-data uploads (in-memory)
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

const allowedUploadRoots = ['products/', 'banners/', 'attachments/', 'users/', 'reviews/', 'categories/'];
const allowedImageTypes = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

interface AuthenticatedRequest extends express.Request {
  user?: { uid: string; email?: string; admin: boolean };
}

async function requireAuthenticatedRequest(req: express.Request, res: express.Response, next: express.NextFunction) {
  const authorization = req.headers.authorization || '';
  if (!authorization.startsWith('Bearer ')) return res.status(401).json({ error: 'Authentication required' });
  try {
    const decoded = await adminAuth.verifyIdToken(authorization.slice(7));
    (req as AuthenticatedRequest).user = {
      uid: decoded.uid,
      email: decoded.email,
      admin: decoded.admin === true,
    };
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid authentication token' });
  }
}

const protectedOperationCollections = new Set([
  'order_fulfilment', 'order_packing', 'order_brand_assignments', 'order_shipments', 'order_delivery', 'order_returns',
  'order_operation_history', 'shipment_brand_owner_fulfilment', 'shipment_packing', 'shipment_shipments',
  'shipment_deliveries', 'shipment_returns', 'payments', 'shipment_tracking',
]);

function requireOperationsAdmin(req: express.Request, res: express.Response, next: express.NextFunction) {
  const user = (req as AuthenticatedRequest).user;
  if (!user) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  next();
}

app.use(['/api/operations', '/api/v1/operations', '/api/shipment-operations', '/api/v1/shipment-operations', '/api/config/global', '/api/v1/config/global'], requireAuthenticatedRequest, requireOperationsAdmin);
app.use(['/api/db', '/api/v1/db'], requireAuthenticatedRequest, requireOperationsAdmin);

function assertNoLegacyMedia(value: unknown, path = 'payload'): void {
  if (!value || typeof value !== 'object') {
    if (typeof value === 'string' && value.trim().toLowerCase().startsWith('data:')) {
      throw new Error(`Base64 media is not accepted in ${path}`);
    }
    return;
  }

  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoLegacyMedia(item, `${path}[${index}]`));
    return;
  }

  for (const [key, item] of Object.entries(value)) {
    if (key === 'picture') throw new Error(`The obsolete picture field is not accepted in ${path}`);
    assertNoLegacyMedia(item, `${path}.${key}`);
  }
}

const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 8080;

let dbId = (process.env.FIRESTORE_DATABASE_ID || process.env.FIREBASE_DATABASE_ID || "").trim();
if (!dbId && process.env.FIREBASE_CONFIG) {
  try {
    const parsedConfig = JSON.parse(process.env.FIREBASE_CONFIG);
    if (parsedConfig.firestoreDatabaseId) dbId = parsedConfig.firestoreDatabaseId.trim();
  } catch (error) {
    console.warn("[VIO-FIRESTORE] Unable to parse FIREBASE_CONFIG.", error);
  }
}

if (!dbId) {
  const configPath = path.join(process.cwd(), "firebase-applet-config.json");
  if (fs.existsSync(configPath)) {
    try {
      const configData = JSON.parse(fs.readFileSync(configPath, "utf-8"));
      if (configData.firestoreDatabaseId) dbId = configData.firestoreDatabaseId.trim();
    } catch (error) {
      console.warn("[VIO-FIRESTORE] Unable to read firebase-applet-config.json.", error);
    }
  }
}

if (!dbId) dbId = "violeafydb";

let dbError: string | null = null;

async function verifyDbConnection(): Promise<boolean> {
  if (!adminDb) {
    dbError = "Firebase Admin SDK not initialized";
    return false;
  }

  try {
    await adminDb.collection("_health").doc("ping").set(
      { timestamp: new Date().toISOString(), status: "OK", dbId },
      { merge: true }
    );
    dbError = null;
    return true;
  } catch (error: any) {
    dbError = error?.message || String(error);
    console.warn("[VIO-FIRESTORE] Health check failed:", error);
    return false;
  }
}

async function getCollectionDocs(collection: string): Promise<any[]> {
  if (adminDb) {
    try {
      const snapshot = await adminDb.collection(collection).get();
      return snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
    } catch (error: any) {
      dbError = error?.message || String(error);
      console.error(`[VIO-FIRESTORE] Primary read failed for collection ${collection}:`, error);
      try {
        const defaultDb = getFirestore(adminApp);
        const snapshot = await defaultDb.collection(collection).get();
        return snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
      } catch (retryErr: any) {
        console.error(`[VIO-FIRESTORE] Default database read failed for ${collection}:`, retryErr);
        throw new Error(`Failed to read collection ${collection}: ${retryErr?.message || dbError || "Firestore connection unavailable"}`);
      }
    }
  }

  throw new Error(`Failed to read collection ${collection}: ${dbError || "Firestore connection unavailable"}`);
}

function sanitizeFirestorePayload(obj: any): any {
  if (obj === null || obj === undefined) return null;
  if (
    obj instanceof Date ||
    obj instanceof Timestamp ||
    obj instanceof FieldValue ||
    obj?.constructor?.name === 'Timestamp' ||
    obj?.constructor?.name === 'FieldValue' ||
    obj?.constructor?.name?.includes('Timestamp') ||
    obj?.constructor?.name?.includes('Transform') ||
    obj?.constructor?.name?.includes('FieldValue') ||
    typeof obj?.toDate === 'function' ||
    typeof obj?.isEqual === 'function'
  ) {
    return obj;
  }
  if (Array.isArray(obj)) return obj.map(sanitizeFirestorePayload);
  if (typeof obj === 'object') {
    const clean: Record<string, any> = {};
    for (const [key, val] of Object.entries(obj)) {
      if (val !== undefined) {
        clean[key] = sanitizeFirestorePayload(val);
      }
    }
    return clean;
  }
  return obj;
}

async function saveCollectionDoc(collection: string, item: any): Promise<void> {
  assertNoLegacyMedia(item);
  const id = String(item.id || item._id || Date.now());

  if (collection === 'shipment_brand_owner_fulfilment' && !item.shipid) {
    item.shipid = `ship_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  }

  if (collection === 'products' && adminDb) {
    delete item.aiContentMetadata;
    delete item.featuredproducts;
    delete item.featuredprdsortorder;
    delete item.vamjoWeblink;
    delete item.flipkartWeblink;
    delete item.meeshoWeblink;
    if (item.culinarydetails === undefined) {
      item.culinarydetails = false;
    } else {
      item.culinarydetails = item.culinarydetails === true || String(item.culinarydetails).toLowerCase() === 'true';
    }
    const ayurRaw = item.ayurvedicproduct !== undefined ? item.ayurvedicproduct : item.isAyurvedicProduct;
    const ayurBool = ayurRaw === true || String(ayurRaw).toLowerCase() === 'true';
    item.ayurvedicproduct = ayurBool;
    item.isAyurvedicProduct = ayurBool;
  }

  if (adminDb) {
    try {
      const payload = sanitizeFirestorePayload({ ...item });
      delete payload.id;
      delete payload._id;
      await adminDb.collection(collection).doc(id).set(payload, { merge: true });
      return;
    } catch (error: any) {
      dbError = error?.message || String(error);
      console.error(`[VIO-FIRESTORE] Primary write failed for collection ${collection}:`, error);
      try {
        const defaultDb = getFirestore(adminApp);
        const payload = sanitizeFirestorePayload({ ...item });
        delete payload.id;
        delete payload._id;
        await defaultDb.collection(collection).doc(id).set(payload, { merge: true });
        return;
      } catch (retryErr: any) {
        console.error(`[VIO-FIRESTORE] Default database write failed for ${collection}/${id}:`, retryErr);
        throw new Error(`Failed to save document to ${collection}/${id}: ${retryErr?.message || dbError || "Firestore connection unavailable"}`);
      }
    }
  }

  throw new Error(`Failed to save document to ${collection}: ${dbError || "Firestore connection unavailable"}`);
}

function didStatusChange(previousDoc: any, updatedDoc: any): boolean {
  if (!previousDoc) return true;

  const prevDelivery = previousDoc.itemdeliverystatus ?? previousDoc.deliverystatus ?? previousDoc.deliveryStatus ?? '';
  const newDelivery = updatedDoc.itemdeliverystatus ?? updatedDoc.deliverystatus ?? updatedDoc.deliveryStatus ?? '';

  const prevPacking = previousDoc.outpackingstatus ?? previousDoc.orderfulfilment?.[0]?.outpackingstatus ?? previousDoc.outstatus ?? '';
  const newPacking = updatedDoc.outpackingstatus ?? updatedDoc.orderfulfilment?.[0]?.outpackingstatus ?? updatedDoc.outstatus ?? '';

  const prevOutStatus = previousDoc.outstatus ?? '';
  const newOutStatus = updatedDoc.outstatus ?? '';

  const prevFulfillment = previousDoc.fulfillmentstatus ?? '';
  const newFulfillment = updatedDoc.fulfillmentstatus ?? '';

  const prevStatus = previousDoc.itemstatus ?? previousDoc.status ?? '';
  const newStatus = updatedDoc.itemstatus ?? updatedDoc.status ?? '';

  return (
    prevDelivery !== newDelivery ||
    prevPacking !== newPacking ||
    prevOutStatus !== newOutStatus ||
    prevFulfillment !== newFulfillment ||
    prevStatus !== newStatus
  );
}

async function recordShipmentTrackingAudit(
  shipid: string,
  deliverystatus: any,
  outpackingstatus: any,
  updatedby: string,
  salesOrderId?: string
): Promise<any> {
  if (!shipid) {
    throw new Error("shipid is required for shipment_tracking audit logging.");
  }

  const auditId = `st_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
  const createdAt = Timestamp.now();

  const auditDoc = {
    id: auditId,
    shipid: String(shipid),
    salesOrderId: salesOrderId !== undefined && salesOrderId !== null ? String(salesOrderId) : '',
    createdAt,
    deliverystatus: deliverystatus !== undefined && deliverystatus !== null ? deliverystatus : '',
    outpackingstatus: outpackingstatus !== undefined && outpackingstatus !== null ? outpackingstatus : '',
    updatedby: String(updatedby || 'Ops Admin'),
  };

  await saveCollectionDoc('shipment_tracking', auditDoc);
  console.log(`[VIO-AUDIT] Created shipment_tracking audit record (ID: ${auditId}, shipid: ${shipid}, salesOrderId: ${auditDoc.salesOrderId}, deliverystatus: ${auditDoc.deliverystatus}, outpackingstatus: ${auditDoc.outpackingstatus}, updatedby: ${auditDoc.updatedby})`);
  return auditDoc;
}

async function deleteCollectionDoc(collection: string, id: string): Promise<void> {
  if (adminDb) {
    try {
      await adminDb.collection(collection).doc(String(id)).delete();
      return;
    } catch (error: any) {
      dbError = error?.message || String(error);
      console.error(`[VIO-FIRESTORE] Delete failed for collection ${collection}:`, error);
      try {
        const defaultDb = getFirestore(adminApp);
        await defaultDb.collection(collection).doc(String(id)).delete();
        return;
      } catch (retryErr: any) {
        console.error(`[VIO-FIRESTORE] Default database delete failed for ${collection}/${id}:`, retryErr);
        throw new Error(`Failed to delete document from ${collection}/${id}: ${retryErr?.message || dbError || "Firestore connection unavailable"}`);
      }
    }
  }

  throw new Error(`Failed to delete document from ${collection}: ${dbError || "Firestore connection unavailable"}`);
}

app.post("/api/referral-ai-suggestions", async (req, res) => {
  const { partnerName, kpis, periodGaps, productGaps } = req.body;
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.json({ suggestions: [
      "Setup your GEMINI_API_KEY in Settings > Secrets to unlock live AI recommendations.",
      "Review product gaps and prioritize outreach to the highest-potential partners.",
      "Use concise incentives to improve referral partner engagement.",
      "Monitor your top performers and reinforce the best-performing offers."
    ]});
  }

  try {
    const ai = new GoogleGenAI({ apiKey });
    const prompt = `You are a referral marketing growth expert. Provide 4 direct, measurable actions for ${partnerName} based on KPIs=${JSON.stringify(kpis)}, periodGaps=${JSON.stringify(periodGaps)}, productGaps=${JSON.stringify(productGaps)}.`;
    const response = await ai.models.generateContent({ model: "gemini-3.5-flash", contents: prompt });
    let text = (response.text || "").trim();
    if (text.startsWith("```json")) text = text.replace(/^```json\s*/, "").replace(/\s*```$/, "");
    if (text.startsWith("```")) text = text.replace(/^```/, "").replace(/```$/, "");

    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) return res.json({ suggestions: parsed.slice(0, 4) });
    } catch {}

    const lines = text.split(/\r?\n/).map((line) => line.replace(/^[-*\d\.\s"\[\]]+/, "").trim()).filter(Boolean).slice(0, 4);
    if (lines.length) return res.json({ suggestions: lines });

    return res.json({ suggestions: [
      "Focus on closing the top 2 product gaps to increase partner commissions quickly.",
      "Prioritize partners with the strongest pipeline for rapid referrals.",
      "Use targeted WhatsApp follow-ups for warm leads this week.",
      "Review quarterly performance targets and refine outreach accordingly."
    ]});
  } catch (error: any) {
    console.error("[VIO-AI] Referral suggestions error:", error);
    return res.status(500).json({ error: error?.message || "Failed to generate AI suggestions" });
  }
});

app.post("/api/influencer-ai-assistant", async (req, res) => {
  const { action, productName, campaignGoal, influencers, campaignName, captionTone } = req.body;
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.json({ success: true, result: "Setup your GEMINI_API_KEY in Settings > Secrets to unlock live influencer AI recommendations." });
  }

  try {
    const ai = new GoogleGenAI({ apiKey });
    let prompt = "";
    if (action === "recommend_influencers") {
      prompt = `Recommend the best influencers for ${productName} with goal ${campaignGoal} from this list: ${JSON.stringify(influencers || [])}`;
    } else if (action === "write_brief") {
      prompt = `Write a campaign brief for ${campaignName || "a new launch"} promoting ${productName} with goal ${campaignGoal}.`;
    } else {
      prompt = `Write 3 captions in a ${captionTone || "creative"} tone for ${productName} with goal ${campaignGoal}.`;
    }
    const response = await ai.models.generateContent({ model: "gemini-3.5-flash", contents: prompt });
    return res.json({ success: true, result: response.text || "No response from AI model." });
  } catch (error: any) {
    console.error("[VIO-AI] Influencer AI helper error:", error);
    return res.status(500).json({ error: error?.message || "Failed to generate influencer AI response" });
  }
});

app.post("/api/auth/verify-token", async (req, res) => {
  const { idToken } = req.body;
  if (!idToken) return res.status(400).json({ error: "Missing idToken parameter" });

  try {
    const decodedToken = await adminAuth.verifyIdToken(idToken);
    return res.json({ success: true, uid: decodedToken.uid, email: decodedToken.email });
  } catch (error: any) {
    console.error("[VIO-AUTH] Failed to verify ID token with Firebase Admin SDK:", error);
    return res.status(401).json({ error: error?.message || "Invalid or expired Firebase authentication token" });
  }
});

app.get("/api/mongo-status", async (req, res) => {
  const healthy = await verifyDbConnection();
  return res.json({ connected: healthy, database: dbId, provider: "Firestore Admin SDK", error: dbError, mode: healthy ? "Firestore Native" : "Disconnected" });
});

app.get("/api/db-verify", async (req, res) => {
  const healthy = await verifyDbConnection();

  if (healthy) {
    try {
      const docId = `verify_ping_${Date.now()}`;
      await saveCollectionDoc("audit_logs", { id: docId, status: "DB_VERIFICATION_PING", timestamp: new Date().toISOString() });
      const found = (await getCollectionDocs("audit_logs")).find((entry) => entry.id === docId);
      if (found) {
        return res.json({ connected: true, database: dbId, mode: "Firestore Native", writeVerified: true });
      }
    } catch (error: any) {
      console.warn("[VIO-FIRESTORE] DB verify write/read failed:", error);
    }
  }

  return res.json({ connected: false, database: dbId, mode: "Disconnected", error: dbError });
});

async function setDefaultFormatInvoice(id: string): Promise<void> {
  if (adminDb) {
    try {
      await adminDb.runTransaction(async transaction => {
        const snapshot = await transaction.get(adminDb.collection("formatinvoice"));
        if (!snapshot.docs.some(document => document.id === id)) {
          throw new Error(`Format invoice '${id}' was not found.`);
        }
        snapshot.docs.forEach(document => {
          transaction.update(document.ref, { defaultSelection: document.id === id });
        });
      });
      return;
    } catch (error: any) {
      try {
        const defaultDb = getFirestore(adminApp);
        await defaultDb.runTransaction(async transaction => {
          const snapshot = await transaction.get(defaultDb.collection("formatinvoice"));
          if (!snapshot.docs.some(document => document.id === id)) {
            throw new Error(`Format invoice '${id}' was not found.`);
          }
          snapshot.docs.forEach(document => {
            transaction.update(document.ref, { defaultSelection: document.id === id });
          });
        });
        return;
      } catch (retryErr) {
        console.error(`[VIO-FIRESTORE] Default database transaction failed for setDefaultFormatInvoice:`, retryErr);
        throw retryErr;
      }
    }
  }

  throw new Error("Firestore connection unavailable");
}

app.get("/api/formatinvoice", async (req, res) => {
  try {
    return res.json({ success: true, docs: await getCollectionDocs("formatinvoice") });
  } catch (error: any) {
    return res.status(500).json({ error: error?.message || "Failed to fetch invoice formats" });
  }
});

app.get("/api/formatinvoice/default", async (req, res) => {
  try {
    const doc = (await getCollectionDocs("formatinvoice")).find(record => record.defaultSelection === true);
    return res.json({ success: true, doc: doc || null });
  } catch (error: any) {
    return res.status(500).json({ error: error?.message || "Failed to fetch default invoice format" });
  }
});

app.post("/api/formatinvoice", async (req, res) => {
  try {
    const body = req.body || {};
    if (!String(body.companyName || '').trim() || !String(body.addressess || '').trim()) {
      return res.status(400).json({ error: "companyName and addressess are required" });
    }
    const item = { ...body, id: String(body.id || `format_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`), defaultSelection: body.defaultSelection === true };
    await saveCollectionDoc("formatinvoice", item);
    if (item.defaultSelection) await setDefaultFormatInvoice(item.id);
    return res.json({ success: true, item });
  } catch (error: any) {
    return res.status(500).json({ error: error?.message || "Failed to create invoice format" });
  }
});

app.patch("/api/formatinvoice/:id", async (req, res) => {
  try {
    const id = String(req.params.id);
    await saveCollectionDoc("formatinvoice", { ...req.body, id });
    if (req.body?.defaultSelection === true) await setDefaultFormatInvoice(id);
    const item = (await getCollectionDocs("formatinvoice")).find(record => String(record.id) === id);
    return res.json({ success: true, item });
  } catch (error: any) {
    return res.status(500).json({ error: error?.message || "Failed to update invoice format" });
  }
});

app.put("/api/formatinvoice/:id/default", async (req, res) => {
  try {
    await setDefaultFormatInvoice(String(req.params.id));
    const item = (await getCollectionDocs("formatinvoice")).find(record => String(record.id) === String(req.params.id));
    return res.json({ success: true, item });
  } catch (error: any) {
    return res.status(500).json({ error: error?.message || "Failed to set default invoice format" });
  }
});

app.get("/api/db/:col", async (req, res) => {
  try {
      if (protectedOperationCollections.has(String(req.params.col).toLowerCase())) return res.status(403).json({ error: 'Operational records must be accessed through the order operations API.' });
    const docs = await getCollectionDocs(req.params.col);
    return res.json({ success: true, docs });
  } catch (error: any) {
    return res.status(500).json({ error: error?.message || "Failed to fetch collection" });
  }
});

app.get("/api/db/:col/:id", async (req, res) => {
  try {
    if (protectedOperationCollections.has(String(req.params.col).toLowerCase())) return res.status(403).json({ error: 'Operational records must be accessed through the order operations API.' });
    const docs = await getCollectionDocs(req.params.col);
    const doc = docs.find((entry) => String(entry.id) === String(req.params.id));
    if (!doc) return res.status(404).json({ error: `Document ${req.params.id} not found in ${req.params.col}` });
    return res.json({ success: true, doc });
  } catch (error: any) {
    return res.status(500).json({ error: error?.message || "Failed to fetch document" });
  }
});

app.post("/api/db/:col", async (req, res) => {
  try {
    const col = req.params.col;
    if (protectedOperationCollections.has(String(col).toLowerCase())) return res.status(403).json({ error: 'Operational records must be accessed through the order operations API.' });
    if (String(col).toLowerCase() === PRODUCT_DETAILS_COLLECTION) return res.status(403).json({ error: 'Product details must be modified through /api/product-details.' });
    if (String(col).toLowerCase() === CUSTOMER_REVIEWS_COLLECTION || String(col).toLowerCase() === CUSTOMER_REVIEW_AGGREGATES_COLLECTION) return res.status(403).json({ error: 'Customer reviews and aggregates must be modified through /api/admin/reviews.' });

    // Enforce referral restrictions: NO new referral creation / loop creation via generic DB proxy
    if (col === "referrals" || col === "referral_chains") {
      const docId = req.body?.id;
      const existingDocs = await getCollectionDocs(col);
      const existing = docId ? existingDocs.find((d: any) => String(d.id) === String(docId)) : null;

      if (!existing) {
        return res.status(400).json({
          success: false,
          error: "REFERRAL_RELATIONSHIP_NOT_ALLOWED",
          message: "Creating a new referral relationship is not permitted."
        });
      }

      const proposedSponsor = req.body?.referredById || req.body?.parentId;
      if (proposedSponsor) {
        const validation = await ReferralChainService.validateEdit(docId, proposedSponsor, getCollectionDocs);
        if (!validation.valid) {
          return res.status(400).json({
            success: false,
            error: validation.error || "REFERRAL_EDIT_REJECTED",
            message: validation.message || "Referral relationship edit is not permitted."
          });
        }
      }
    }

    await saveCollectionDoc(req.params.col, req.body);
    // Keep the authoritative payments.orderId record in sync whenever a sales order
    // is created/updated directly (e.g. manual paymentStatus edits from Sales Orders view).
    if (req.params.col === "sales_orders" && req.body?.id) {
      try {
        await operationsService.syncPaymentRecordForOrder(String(req.body.id));
        await operationsService.triggerStageNotifications('Order Placed', String(req.body.id));
      } catch (syncError: any) {
        console.error("[VIO-PAYMENTS] Failed to sync payments record:", syncError?.message || syncError);
      }
    }
    return res.json({ success: true, item: req.body });
  } catch (error: any) {
    return res.status(500).json({ error: error?.message || "Failed to save document" });
  }
});

app.post('/api/uploads', requireAuthenticatedRequest, upload.single('file'), async (req, res) => {
  try {
    const file = req.file;
    const storagePath = String(req.body?.storagePath || '').trim();
    if (!file) return res.status(400).json({ error: 'Missing file' });
    if (!storagePath || storagePath.includes('..') || !allowedUploadRoots.some(root => storagePath.startsWith(root))) {
      return res.status(400).json({ error: 'Invalid Storage path' });
    }
    if (!allowedImageTypes.has(file.mimetype) && !file.mimetype.startsWith('video/')) {
      return res.status(400).json({ error: 'Unsupported file type' });
    }
    if (file.mimetype.startsWith('video/') && file.size > 50 * 1024 * 1024) {
      return res.status(400).json({ error: 'Video file exceeds the 50MB limit' });
    }
    if (file.mimetype.startsWith('image/') && file.size > 10 * 1024 * 1024) {
      return res.status(400).json({ error: 'Image file exceeds the 10MB limit' });
    }

    const uploaded = await uploadBufferToFirebaseStorage({
      storage: adminStorage,
      buffer: file.buffer,
      storagePath,
      contentType: file.mimetype,
    });
    return res.json({
      success: true,
      file: {
        downloadUrl: uploaded.downloadUrl,
        storagePath: uploaded.storagePath,
        fileName: file.originalname,
        contentType: file.mimetype,
        fileSize: file.size,
      },
    });
  } catch (error: any) {
    console.error('[API] /api/uploads error:', error);
    return res.status(500).json({ error: error?.message || 'Failed to upload file' });
  }
});

app.delete("/api/db/:col/:id", async (req, res) => {
  try {
    if (protectedOperationCollections.has(String(req.params.col).toLowerCase())) return res.status(403).json({ error: 'Operational records must be accessed through the order operations API.' });
    if (String(req.params.col).toLowerCase() === PRODUCT_DETAILS_COLLECTION) return res.status(403).json({ error: 'Product details must be modified through /api/product-details.' });
    if (String(req.params.col).toLowerCase() === CUSTOMER_REVIEWS_COLLECTION || String(req.params.col).toLowerCase() === CUSTOMER_REVIEW_AGGREGATES_COLLECTION) return res.status(403).json({ error: 'Customer reviews and aggregates must be modified through /api/admin/reviews.' });
    await deleteCollectionDoc(req.params.col, req.params.id);
    return res.json({ success: true });
  } catch (error: any) {
    return res.status(500).json({ error: error?.message || "Failed to delete document" });
  }
});

// Product-specific multipart upload endpoint
app.post('/api/products', requireAuthenticatedRequest, upload.single('image'), async (req, res) => {
  try {
    const file = req.file;
    const body = req.body || {};
    const productId = String(body.id || body.productId || Date.now());

    // Section 19: Auto-generate unique 8-digit numeric SKU on new product creation
    let assignedSku = String(body.sku || '').trim();
    if (!isValidEightDigitNumericSku(assignedSku) && adminDb) {
      assignedSku = await allocateUniqueEightDigitSku(adminDb);
    }

    const payload: any = { ...body, id: productId, sku: assignedSku };
    payload.preorderactive = body.preorderactive === true || String(body.preorderactive).toLowerCase() === 'true';
    payload.ProductActive =
      body.ProductActive === undefined || body.ProductActive === ''
        ? true
        : body.ProductActive === true || String(body.ProductActive).toLowerCase() === 'true';
    payload.culinarydetails = body.culinarydetails === true || String(body.culinarydetails).toLowerCase() === 'true';
    delete payload.featuredproducts;
    delete payload.featuredprdsortorder;
    delete payload.vamjoWeblink;
    delete payload.flipkartWeblink;
    delete payload.meeshoWeblink;
    const ayurBool =
      body.ayurvedicproduct === true ||
      String(body.ayurvedicproduct).toLowerCase() === 'true' ||
      body.isAyurvedicProduct === true ||
      String(body.isAyurvedicProduct).toLowerCase() === 'true';
    payload.isAyurvedicProduct = ayurBool;
    payload.ayurvedicproduct = ayurBool;
    for (const key of ['uniqueSpec1', 'uniqueSpec2', 'uniqueSpec3', 'uniqueSpec4']) {
      payload[key] = body[key] !== undefined && body[key] !== null ? String(body[key]).trim() : '';
    }
    let parsedCategories: string[] = [];
    if (Array.isArray(body.categories)) {
      parsedCategories = body.categories.map((c: any) => String(c).trim()).filter(Boolean);
    } else if (typeof body.categories === 'string' && body.categories.trim()) {
      try {
        const parsed = JSON.parse(body.categories);
        if (Array.isArray(parsed)) {
          parsedCategories = parsed.map((c: any) => String(c).trim()).filter(Boolean);
        } else {
          parsedCategories = body.categories.split(',').map((c: string) => c.trim()).filter(Boolean);
        }
      } catch {
        parsedCategories = body.categories.split(',').map((c: string) => c.trim()).filter(Boolean);
      }
    } else if (body.category) {
      parsedCategories = [String(body.category).trim()].filter(Boolean);
    }
    if (parsedCategories.length > 0) {
      payload.categories = parsedCategories;
      if (!payload.category) {
        payload.category = parsedCategories[0];
      }
    }

    if (file) {
      const storagePath = `products/${productId}/main.jpg`;
      const uploaded = await uploadBufferToFirebaseStorage({
        storage: adminStorage,
        buffer: file.buffer,
        storagePath,
        contentType: file.mimetype,
      });

      payload.imageUrl = uploaded.downloadUrl;
      payload.storagePath = uploaded.storagePath;
    }

    await saveCollectionDoc('products', payload);
    return res.json({ success: true, product: payload });
  } catch (error: any) {
    console.error('[API] /api/products error:', error);
    return res.status(500).json({ error: error?.message || 'Failed to create product' });
  }
});

// Product image update (replace main image)
app.put('/api/products/:id/image', requireAuthenticatedRequest, upload.single('image'), async (req, res) => {
  try {
    const file = req.file;
    const productId = req.params.id;
    if (!productId) return res.status(400).json({ error: 'Missing product id in path' });
    if (!file) return res.status(400).json({ error: 'Missing image file' });

    const storagePath = `products/${productId}/main.jpg`;
    const uploaded = await uploadBufferToFirebaseStorage({
      storage: adminStorage,
      buffer: file.buffer,
      storagePath,
      contentType: file.mimetype,
    });

    // Update product document with new imageUrl and storagePath
    const updated = { id: productId, imageUrl: uploaded.downloadUrl, storagePath: uploaded.storagePath };
    await saveCollectionDoc('products', updated);

    return res.json({ success: true, product: updated });
  } catch (error: any) {
    console.error('[API] PUT /api/products/:id/image error:', error);
    return res.status(500).json({ error: error?.message || 'Failed to update product image' });
  }
});

// Product Details (separate product_details collection, linked 1:1 by product document ID)
registerProductDetailsRoutes(app, { db: adminDb, auth: adminAuth, storage: adminStorage });
registerCustomerReviewRoutes(app, { db: adminDb, auth: adminAuth, storage: adminStorage });
registerPreorderManagementRoutes(app, {
  db: adminDb,
  auth: adminAuth,
  onSalesOrderCreated: async (orderId: string) => {
    await operationsService.syncPaymentRecordForOrder(orderId);
    await operationsService.triggerStageNotifications('Order Placed', orderId);
  },
});
registerAIProductContentRoutes(app, {
  db: adminDb,
  auth: adminAuth,
  storage: adminStorage,
});
registerAICommerceAndDiscoveryRoutes(app, {
  db: adminDb,
  auth: adminAuth,
  storage: adminStorage,
});
registerBannerManagementRoutes({
  app,
  adminDb,
  adminAuth,
  adminStorage,
});
registerWhatsAppMarketingRoutes({
  app,
  adminDb,
  adminAuth,
  adminStorage,
  enableBackgroundWorker: true,
});

// Section 19: Next Unique 8-Digit Numeric SKU Allocation Endpoint
const handleAllocateNextProductSku = async (_req: express.Request, res: express.Response) => {
  try {
    if (!adminDb) return res.status(500).json({ error: 'Firestore Admin DB not initialized' });
    const sku = await allocateUniqueEightDigitSku(adminDb);
    return res.json({ success: true, sku });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Failed to allocate unique 8-digit SKU' });
  }
};
app.post('/api/admin/products/allocate-sku', handleAllocateNextProductSku);
app.post('/api/v1/admin/products/allocate-sku', handleAllocateNextProductSku);

app.post("/api/payment/test-connection", async (req, res) => {
  try {
    const { merchant_key, merchant_salt, environment } = req.body || {};
    const key = String(merchant_key || "").trim();

    // merchant_salt arrives base64-encoded from the client; fall back to the raw value if decoding fails
    let salt = String(merchant_salt || "").trim();
    try {
      const decoded = Buffer.from(salt, "base64").toString("utf-8");
      if (decoded) salt = decoded;
    } catch {
      // keep raw salt value
    }

    if (!key || !salt) {
      return res.status(400).json({ success: false, error: "Merchant key and salt are required" });
    }

    const dummyTxnId = `verify_${Date.now()}`;
    const hash = crypto.createHash("sha512").update(`${key}|verify_payment|${dummyTxnId}|${salt}`).digest("hex");
    const payuUrl = environment === "Production"
      ? "https://info.payu.in/merchant/postservice.php?form=2"
      : "https://test.payu.in/merchant/postservice.php?form=2";

    const payuResponse = await fetch(payuUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ key, command: "verify_payment", var1: dummyTxnId, hash }).toString(),
    });

    const rawText = await payuResponse.text();
    let data: any = null;
    try { data = JSON.parse(rawText); } catch { data = null; }

    if (!payuResponse.ok || !data) {
      return res.json({ success: false, error: `Could not reach PayU (HTTP ${payuResponse.status}). Check the environment and network connectivity.` });
    }

    // PayU returns "Invalid Hash" both for a genuine key/salt mismatch and for accounts that
    // haven't enabled Webservice API access in the PayU dashboard, so surface actionable guidance.
    if (data.status === 0 && /invalid hash/i.test(data.msg || "")) {
      return res.json({
        success: false,
        error: `PayU: ${data.msg} — double-check the Merchant Salt matches your PayU dashboard exactly, and confirm "Webservice API" access is enabled for this merchant account.`
      });
    }

    const authFailurePattern = /invalid key|authentication fail|merchant.*not found|invalid request/i;
    if (data.status === 0 && authFailurePattern.test(data.msg || "")) {
      return res.json({ success: false, error: `PayU: ${data.msg || "Invalid merchant key"}` });
    }

    return res.json({ success: true, message: "Merchant credentials verified with PayU" });
  } catch (error: any) {
    console.error("[API] /api/payment/test-connection error:", error);
    return res.status(502).json({ success: false, error: error?.message || "Unable to reach the PayU gateway" });
  }
});

// ==========================================
// REFERRAL & COMMISSION ENGINE (ROLLING 5-LEVEL)
// ==========================================

async function ensureDefaultCommissionRules() {
  try {
    const rules = await getCollectionDocs("commission_rules");
    const targetDefaults = [
      { id: "rule_default_l1", level: 1, commission_type: "Percentage", commission_value: 5, source: "Default", status: "Active" },
      { id: "rule_default_l2", level: 2, commission_type: "Percentage", commission_value: 6, source: "Default", status: "Active" },
      { id: "rule_default_l3", level: 3, commission_type: "Percentage", commission_value: 5, source: "Default", status: "Active" },
      { id: "rule_default_l4", level: 4, commission_type: "Percentage", commission_value: 4, source: "Default", status: "Active" },
      { id: "rule_default_l5", level: 5, commission_type: "Percentage", commission_value: 3, source: "Default", status: "Active" },
    ];

    for (const def of targetDefaults) {
      const existing = rules.find((r: any) => (!r.product_id || r.product_id === null) && (!r.partner_id || r.partner_id === null) && Number(r.level) === def.level && r.source === "Default");
      if (!existing) {
        await saveCollectionDoc("commission_rules", {
          ...def,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        });
      } else if (Number(existing.commission_value) !== def.commission_value) {
        await saveCollectionDoc("commission_rules", {
          ...existing,
          commission_value: def.commission_value,
          updated_at: new Date().toISOString()
        });
      }
    }
  } catch (err) {
    console.warn("[COMMISSION] Failed to seed default rules:", err);
  }
}

async function ensureDefaultPartnerLevels() {
  try {
    const levels = await getCollectionDocs("performance_levels");
    if (levels.length === 0) {
      const initialLevels = [
        { id: "level_bronze", level_name: "Bronze", sales_amount: 0, sales_period: "Monthly", bonus_commission: 0, status: "Active", created_at: new Date().toISOString(), updated_at: new Date().toISOString() },
        { id: "level_silver", level_name: "Silver", sales_amount: 50000, sales_period: "Monthly", bonus_commission: 2, status: "Active", created_at: new Date().toISOString(), updated_at: new Date().toISOString() },
        { id: "level_gold", level_name: "Gold", sales_amount: 200000, sales_period: "Monthly", bonus_commission: 5, status: "Active", created_at: new Date().toISOString(), updated_at: new Date().toISOString() },
        { id: "level_platinum", level_name: "Platinum", sales_amount: 500000, sales_period: "Monthly", bonus_commission: 8, status: "Active", created_at: new Date().toISOString(), updated_at: new Date().toISOString() },
        { id: "level_diamond", level_name: "Diamond", sales_amount: 1000000, sales_period: "Monthly", bonus_commission: 10, status: "Active", created_at: new Date().toISOString(), updated_at: new Date().toISOString() },
      ];
      for (const lvl of initialLevels) {
        await saveCollectionDoc("performance_levels", lvl);
      }
    }
  } catch (err) {
    console.warn("[COMMISSION] Failed to seed partner levels:", err);
  }
}

// Seeding functions called after server is listening

async function resolveEffectiveCommissionRate(productId: string, beneficiaryPartnerId: string, level: number): Promise<{ rate: number; ruleId: string; source: string }> {
  const rules = await getCollectionDocs("commission_rules");
  const activeRules = rules.filter((r: any) => r.status === "Active" && Number(r.level) === level);

  // 1. Partner + Product Override
  const partnerProductOverride = activeRules.find((r: any) => r.partner_id === beneficiaryPartnerId && r.product_id === productId);
  if (partnerProductOverride) {
    return { rate: Number(partnerProductOverride.commission_value), ruleId: partnerProductOverride.id, source: "Partner Override" };
  }

  // 2. Product Level Rule
  const productRule = activeRules.find((r: any) => r.product_id === productId && (!r.partner_id || r.partner_id === null));
  if (productRule) {
    return { rate: Number(productRule.commission_value), ruleId: productRule.id, source: "Product Rule" };
  }

  // 3. System Default Rule
  const defaultRule = activeRules.find((r: any) => (!r.product_id || r.product_id === null) && (!r.partner_id || r.partner_id === null) && r.source === "Default");
  if (defaultRule) {
    return { rate: Number(defaultRule.commission_value), ruleId: defaultRule.id, source: "System Default" };
  }

  return { rate: 0, ruleId: "system_fallback", source: "System Default (No Active Rule)" };
}

async function evaluatePartnerLevel(partnerId: string) {
  try {
    const referrals = await getCollectionDocs("referrals");
    const partner = referrals.find((r: any) => r.id === partnerId || r.referralId === partnerId);
    if (!partner) return;

    const orders = await getCollectionDocs("sales_orders");
    const partnerOrders = orders.filter((o: any) => 
      o.referralCode === partner.referralId || 
      o.customerId === partner.id
    );

    const totalSales = partnerOrders.reduce((sum: number, o: any) => sum + Number(o.totalValue || 0), 0);

    const levels = await getCollectionDocs("performance_levels");
    const activeLevels = levels
      .filter((l: any) => l.status === "Active")
      .sort((a: any, b: any) => Number(b.sales_amount) - Number(a.sales_amount));

    const qualifiedLevel = activeLevels.find((l: any) => totalSales >= Number(l.sales_amount));

    if (qualifiedLevel && partner.partnerLevelId !== qualifiedLevel.id) {
      await saveCollectionDoc("referrals", {
        ...partner,
        totalSales,
        partnerLevelId: qualifiedLevel.id,
        partnerLevelName: qualifiedLevel.level_name
      });
    }
  } catch (err) {
    console.warn("[COMMISSION] Partner level qualification error:", err);
  }
}

async function processOrderCommissionsInternal(orderId: string, processedByAdminId?: string): Promise<{ success: boolean; count: number; transactions: any[]; totalCommissionPosted?: number; error?: string }> {
  return processOrderCommissionsAuthoritative(orderId, processedByAdminId, getCollectionDocs, saveCollectionDoc);
}

async function refundOrderCommissionsInternal(orderId: string, reason: string = "Order Refunded", processedByAdminId?: string): Promise<{ success: boolean; reversedCount: number; error?: string }> {
  return refundOrderCommissionsAuthoritative(orderId, reason, processedByAdminId, getCollectionDocs, saveCollectionDoc);
}

app.get("/api/admin/referral-partners", async (req, res) => {
  try {
    const customers = await getCollectionDocs("customers");
    const referrals = await getCollectionDocs("referrals");
    const users = await getCollectionDocs("users");

    const adminUserIds = new Set(users.map((u: any) => String(u.id)));
    const adminUserEmails = new Set(users.map((u: any) => String(u.email || "").toLowerCase()).filter(Boolean));
    const adminUserMobiles = new Set(users.map((u: any) => String(u.mobileNumber || "").replace(/\D/g, "")).filter(Boolean));

    // CUSTOMERS table is single source of truth for referral identity
    const customerPartners = customers.map((c: any) => {
      const legacy = referrals.find((r: any) => r.id === c.id || r.referralId === c.referralCode || (r.mobileNumber && c.mobileNumber && r.mobileNumber.replace(/\D/g, "") === c.mobileNumber.replace(/\D/g, "")));
      const ownKeys = new Set<string>();
      if (c.id) ownKeys.add(String(c.id).trim().toLowerCase());
      if (c.customerId) ownKeys.add(String(c.customerId).trim().toLowerCase());
      if (c.referralCode) ownKeys.add(String(c.referralCode).trim().toLowerCase());
      const ownMobileDigits = (c.mobileNumber || "").replace(/\D/g, "");

      const candidates = [
        c.referredById,
        c.parentId,
        c.sponsorPartnerId,
        c.sponsorId,
        c.sponsorCode,
        c.referredByCode,
        c.referredBy,
        c.referralmobileno,
        legacy?.referredById,
        legacy?.parentId,
        legacy?.sponsorId,
        legacy?.referralmobileno,
      ];

      let uplineSponsorId = "";
      for (const rawCandidate of candidates) {
        if (!rawCandidate) continue;
        const candStr = String(rawCandidate).trim();
        if (!candStr) continue;

        const candLower = candStr.toLowerCase();
        const candDigits = candStr.replace(/\D/g, "");

        if (ownKeys.has(candLower)) continue;
        if (
          candDigits &&
          ownMobileDigits &&
          candDigits.length >= 7 &&
          ownMobileDigits.length >= 7 &&
          (candDigits === ownMobileDigits ||
            candDigits.endsWith(ownMobileDigits) ||
            ownMobileDigits.endsWith(candDigits))
        ) {
        }

        uplineSponsorId = candStr;
        break;
      }

      return {
        id: c.id,
        referralId: c.referralCode || c.customerId || `REF-${c.id}`,
        name: c.name || "Unnamed Customer",
        mobileNumber: c.mobileNumber || "",
        email: c.email || "",
        address: c.address || "",
        status: c.status || legacy?.status || "Active",
        referredById: uplineSponsorId,
        parentId: uplineSponsorId,
        partnerLevelId: c.partnerLevelId || legacy?.partnerLevelId,
        partnerLevelName: c.partnerLevelName || legacy?.partnerLevelName,
        totalSales: c.totalSales || legacy?.totalSales || c.totalSpent || 0,
        commissionEarned: c.commissionEarned || legacy?.commissionEarned || 0,
        commissionPayable: c.commissionPayable || legacy?.commissionPayable || 0,
        commissionPaid: c.commissionPaid || legacy?.commissionPaid || 0,
      };
    });

    // Exclude administrative users from legacy referrals
    const extraLegacy = referrals.filter((r: any) => {
      if (customers.some((c: any) => c.id === r.id)) return false;
      if (adminUserIds.has(String(r.id)) || adminUserIds.has(String(r.userId))) return false;
      if (r.email && adminUserEmails.has(String(r.email).toLowerCase())) return false;
      if (r.mobileNumber && adminUserMobiles.has(String(r.mobileNumber).replace(/\D/g, ""))) return false;
      return true;
    });

    return res.json({ success: true, partners: [...customerPartners, ...extraLegacy] });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || "Failed to fetch referral partners" });
  }
});

app.get("/api/admin/referral-partners/:id", async (req, res) => {
  try {
    const customers = await getCollectionDocs("customers");
    const referrals = await getCollectionDocs("referrals");

    const customer = customers.find((c: any) => c.id === req.params.id || c.customerId === req.params.id || c.referralCode === req.params.id);
    if (customer) {
      const legacy = referrals.find((r: any) => r.id === customer.id);
      const ownKeys = new Set<string>();
      if (customer.id) ownKeys.add(String(customer.id).trim().toLowerCase());
      if (customer.customerId) ownKeys.add(String(customer.customerId).trim().toLowerCase());
      if (customer.referralCode) ownKeys.add(String(customer.referralCode).trim().toLowerCase());
      const ownMobileDigits = (customer.mobileNumber || "").replace(/\D/g, "");

      const candidates = [
        customer.referredById,
        customer.parentId,
        customer.sponsorPartnerId,
        customer.sponsorId,
        customer.sponsorCode,
        customer.referredByCode,
        customer.referredBy,
        customer.referralmobileno,
        legacy?.referredById,
        legacy?.parentId,
        legacy?.sponsorId,
        legacy?.referralmobileno,
      ];

      let uplineSponsorId = "";
      for (const rawCandidate of candidates) {
        if (!rawCandidate) continue;
        const candStr = String(rawCandidate).trim();
        if (!candStr) continue;

        const candLower = candStr.toLowerCase();
        const candDigits = candStr.replace(/\D/g, "");

        if (ownKeys.has(candLower)) continue;
        if (
          candDigits &&
          ownMobileDigits &&
          candDigits.length >= 7 &&
          ownMobileDigits.length >= 7 &&
          (candDigits === ownMobileDigits ||
            candDigits.endsWith(ownMobileDigits) ||
            ownMobileDigits.endsWith(candDigits))
        ) {
          continue;
        }

        uplineSponsorId = candStr;
        break;
      }

      const partner = {
        id: customer.id,
        referralId: customer.referralCode || customer.customerId || `REF-${customer.id}`,
        name: customer.name || "Unnamed Customer",
        mobileNumber: customer.mobileNumber || "",
        email: customer.email || "",
        address: customer.address || "",
        status: customer.status || legacy?.status || "Active",
        referredById: uplineSponsorId,
        parentId: uplineSponsorId,
        partnerLevelId: customer.partnerLevelId || legacy?.partnerLevelId,
        partnerLevelName: customer.partnerLevelName || legacy?.partnerLevelName,
        totalSales: customer.totalSales || legacy?.totalSales || customer.totalSpent || 0,
        commissionEarned: customer.commissionEarned || legacy?.commissionEarned || 0,
        commissionPayable: customer.commissionPayable || legacy?.commissionPayable || 0,
        commissionPaid: customer.commissionPaid || legacy?.commissionPaid || 0,
      };
      return res.json({ success: true, partner });
    }

    const partner = referrals.find((r: any) => r.id === req.params.id || r.referralId === req.params.id);
    if (!partner) return res.status(404).json({ error: "Referral partner not found" });
    return res.json({ success: true, partner });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || "Failed to fetch partner" });
  }
});

app.get("/api/admin/partner-levels", async (req, res) => {
  try {
    const levels = await getCollectionDocs("performance_levels");
    return res.json({ success: true, levels });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || "Failed to fetch partner levels" });
  }
});

app.post("/api/admin/partner-levels", async (req, res) => {
  try {
    const { level_name, sales_amount, sales_period, bonus_commission, status } = req.body;
    if (!level_name) return res.status(400).json({ error: "level_name is required" });
    const id = `level_${Date.now()}`;
    const payload = {
      id,
      level_name: String(level_name).trim(),
      sales_amount: Number(sales_amount || 0),
      sales_period: sales_period || "Monthly",
      bonus_commission: Number(bonus_commission || 0),
      status: status || "Active",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };
    await saveCollectionDoc("performance_levels", payload);
    return res.json({ success: true, partnerLevel: payload });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || "Failed to create partner level" });
  }
});

app.put("/api/admin/partner-levels/:id", async (req, res) => {
  try {
    const id = req.params.id;
    const existing = (await getCollectionDocs("performance_levels")).find((l: any) => l.id === id);
    if (!existing) return res.status(404).json({ error: "Partner level not found" });

    const updated = {
      ...existing,
      ...req.body,
      id,
      updated_at: new Date().toISOString()
    };
    await saveCollectionDoc("performance_levels", updated);
    return res.json({ success: true, partnerLevel: updated });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || "Failed to update partner level" });
  }
});

app.patch("/api/admin/partner-levels/:id/status", async (req, res) => {
  try {
    const id = req.params.id;
    const { status } = req.body;
    const existing = (await getCollectionDocs("performance_levels")).find((l: any) => l.id === id);
    if (!existing) return res.status(404).json({ error: "Partner level not found" });

    const updated = { ...existing, status, updated_at: new Date().toISOString() };
    await saveCollectionDoc("performance_levels", updated);
    return res.json({ success: true, partnerLevel: updated });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || "Failed to update partner level status" });
  }
});

app.get("/api/admin/commission-rules", async (req, res) => {
  try {
    const rules = await getCollectionDocs("commission_rules");
    return res.json({ success: true, rules });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || "Failed to fetch commission rules" });
  }
});

app.post("/api/admin/commission-rules", async (req, res) => {
  try {
    const { product_id, partner_id, level, commission_type, commission_value, source, status } = req.body;
    if (!level || Number(level) < 1 || Number(level) > 5) {
      return res.status(400).json({ error: "Level must be between 1 and 5" });
    }
    const id = `rule_${Date.now()}`;
    const payload = {
      id,
      product_id: product_id || null,
      partner_id: partner_id || null,
      level: Number(level),
      commission_type: commission_type || "Percentage",
      commission_value: Number(commission_value || 0),
      source: source || (partner_id ? "Partner" : product_id ? "Product" : "Default"),
      status: status || "Active",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };
    await saveCollectionDoc("commission_rules", payload);
    return res.json({ success: true, rule: payload });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || "Failed to create commission rule" });
  }
});

app.put("/api/admin/commission-rules/:id", async (req, res) => {
  try {
    const id = req.params.id;
    const existing = (await getCollectionDocs("commission_rules")).find((r: any) => r.id === id);
    if (!existing) return res.status(404).json({ error: "Commission rule not found" });

    const updated = {
      ...existing,
      ...req.body,
      id,
      updated_at: new Date().toISOString()
    };
    await saveCollectionDoc("commission_rules", updated);
    return res.json({ success: true, rule: updated });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || "Failed to update commission rule" });
  }
});

app.patch("/api/admin/commission-rules/:id/status", async (req, res) => {
  try {
    const id = req.params.id;
    const { status } = req.body;
    const existing = (await getCollectionDocs("commission_rules")).find((r: any) => r.id === id);
    if (!existing) return res.status(404).json({ error: "Commission rule not found" });

    const updated = { ...existing, status, updated_at: new Date().toISOString() };
    await saveCollectionDoc("commission_rules", updated);
    return res.json({ success: true, rule: updated });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || "Failed to update commission rule status" });
  }
});

app.get("/api/admin/products/:id/commission-rules", async (req, res) => {
  try {
    const productId = req.params.id;
    const rules = await getCollectionDocs("commission_rules");
    const productRules = rules.filter((r: any) => r.product_id === productId);
    return res.json({ success: true, productId, rules: productRules });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || "Failed to fetch product commission rules" });
  }
});

app.put("/api/admin/products/:id/commission-rules", async (req, res) => {
  try {
    const productId = req.params.id;
    const { levels } = req.body;
    if (!levels || typeof levels !== "object") {
      return res.status(400).json({ error: "levels map is required" });
    }

    const rules = await getCollectionDocs("commission_rules");
    const savedRules: any[] = [];

    for (let lvl = 1; lvl <= 5; lvl++) {
      if (levels[lvl] !== undefined) {
        const existing = rules.find((r: any) => r.product_id === productId && Number(r.level) === lvl && (!r.partner_id || r.partner_id === null));
        const val = Number(levels[lvl]);
        if (existing) {
          const updated = { ...existing, commission_value: val, updated_at: new Date().toISOString() };
          await saveCollectionDoc("commission_rules", updated);
          savedRules.push(updated);
        } else {
          const created = {
            id: `rule_prod_${productId}_l${lvl}`,
            product_id: productId,
            partner_id: null,
            level: lvl,
            commission_type: "Percentage",
            commission_value: val,
            source: "Product",
            status: "Active",
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
          };
          await saveCollectionDoc("commission_rules", created);
          savedRules.push(created);
        }
      }
    }
    return res.json({ success: true, productId, rules: savedRules });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || "Failed to update product commission rules" });
  }
});

app.get("/api/admin/partners/:id/commission-overrides", async (req, res) => {
  try {
    const partnerId = req.params.id;
    const rules = await getCollectionDocs("commission_rules");
    const overrides = rules.filter((r: any) => r.partner_id === partnerId);
    return res.json({ success: true, partnerId, overrides });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || "Failed to fetch partner overrides" });
  }
});

app.put("/api/admin/partners/:id/commission-overrides", async (req, res) => {
  try {
    const partnerId = req.params.id;
    const { product_id, level, commission_value, status } = req.body;
    if (!product_id || !level) {
      return res.status(400).json({ error: "product_id and level are required" });
    }

    const rules = await getCollectionDocs("commission_rules");
    const existing = rules.find((r: any) => r.partner_id === partnerId && r.product_id === product_id && Number(r.level) === Number(level));

    if (existing) {
      const updated = {
        ...existing,
        commission_value: Number(commission_value),
        status: status || existing.status,
        updated_at: new Date().toISOString()
      };
      await saveCollectionDoc("commission_rules", updated);
      return res.json({ success: true, override: updated });
    } else {
      const created = {
        id: `rule_override_${partnerId}_${product_id}_l${level}`,
        partner_id: partnerId,
        product_id,
        level: Number(level),
        commission_type: "Percentage",
        commission_value: Number(commission_value),
        source: "Partner",
        status: status || "Active",
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      await saveCollectionDoc("commission_rules", created);
      return res.json({ success: true, override: created });
    }
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || "Failed to update partner override" });
  }
});

app.get("/api/admin/commission-transactions", async (req, res) => {
  try {
    const txs = await getCollectionDocs("commission_transactions");
    return res.json({ success: true, transactions: txs });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || "Failed to fetch commission transactions" });
  }
});

app.get("/api/admin/commission-transactions/:id", async (req, res) => {
  try {
    const txs = await getCollectionDocs("commission_transactions");
    const tx = txs.find((t: any) => t.id === req.params.id);
    if (!tx) return res.status(404).json({ error: "Commission transaction not found" });
    return res.json({ success: true, transaction: tx });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || "Failed to fetch transaction" });
  }
});

app.post("/api/admin/commission-transactions/process-order/:orderId", async (req, res) => {
  const result = await processOrderCommissionsInternal(req.params.orderId);
  if (!result.success && result.error) {
    return res.status(400).json(result);
  }
  return res.json(result);
});

app.post("/api/admin/commission-transactions/refund-order/:orderId", async (req, res) => {
  const reason = req.body?.reason || "Admin triggered refund";
  const result = await refundOrderCommissionsInternal(req.params.orderId, reason);
  return res.json(result);
});

app.patch("/api/admin/commission-transactions/:id/status", async (req, res) => {
  try {
    const id = req.params.id;
    const { status } = req.body;
    const validStatuses = ["PENDING", "CONFIRMED", "PAYABLE", "PAID", "REVERSED"];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ error: "Invalid status value" });
    }

    const txs = await getCollectionDocs("commission_transactions");
    const tx = txs.find((t: any) => t.id === id);
    if (!tx) return res.status(404).json({ error: "Commission transaction not found" });

    const updated = {
      ...tx,
      status,
      paid_at: status === "PAID" ? new Date().toISOString() : tx.paid_at,
      confirmed_at: status === "CONFIRMED" ? new Date().toISOString() : tx.confirmed_at
    };
    await saveCollectionDoc("commission_transactions", updated);
    return res.json({ success: true, transaction: updated });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || "Failed to update transaction status" });
  }
});

// ==========================================
// RESTRICTED REFERRAL CHAIN API ENDPOINTS
// ==========================================

// Prohibited Referral Creation
app.post("/api/partners/apply-referral", async (req, res) => {
  return res.status(400).json({
    success: false,
    error: "REFERRAL_RELATIONSHIP_NOT_ALLOWED",
    message: "Creating a new referral relationship is not permitted."
  });
});

app.post("/api/referrals/create", async (req, res) => {
  return res.status(400).json({
    success: false,
    error: "REFERRAL_RELATIONSHIP_NOT_ALLOWED",
    message: "Creating a new referral relationship is not permitted."
  });
});

// View Referral Info & Resolved Chain
app.get("/api/partners/referral-info", async (req, res) => {
  try {
    const customerId = String(req.query.customerId || req.query.partnerId || "");
    if (!customerId) return res.status(400).json({ error: "customerId query parameter is required" });

    const resolved = await resolveReferralChainAuthoritative(customerId, getCollectionDocs);
    return res.json({ success: true, customerId, referralChain: resolved });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || "Failed to fetch referral info" });
  }
});

// View Commission History
app.get("/api/partners/commission-history", async (req, res) => {
  try {
    const customerId = String(req.query.customerId || req.query.partnerId || "");
    if (!customerId) return res.status(400).json({ error: "customerId query parameter is required" });

    const txs = await getCollectionDocs("commission_transactions");
    const history = txs.filter(
      (t: any) =>
        String(t.beneficiary_partner_id) === String(customerId) ||
        String(t.beneficiary_customer_id) === String(customerId)
    );
    return res.json({ success: true, customerId, history });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || "Failed to fetch commission history" });
  }
});

// Validate Referral Chain
app.post("/api/referrals/validate-chain", async (req, res) => {
  try {
    const { customerId } = req.body;
    if (!customerId) return res.status(400).json({ error: "customerId is required" });

    const resolved = await resolveReferralChainAuthoritative(customerId, getCollectionDocs);
    return res.json({ success: true, customerId, ...resolved });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || "Chain validation failed" });
  }
});

// Validate Referral Edit
app.post("/api/referrals/validate-edit", async (req, res) => {
  try {
    const { customerId, proposedSponsorId } = req.body;
    const validation = await ReferralChainService.validateEdit(customerId, proposedSponsorId, getCollectionDocs);
    return res.json(validation);
  } catch (err: any) {
    return res.status(500).json({ valid: false, error: "VALIDATION_FAILED", message: err?.message || "Validation failed" });
  }
});

// Edit Existing Relationship (Authorized Admin)
app.put("/api/admin/referral-partners/:id/sponsor", async (req, res) => {
  try {
    const customerId = req.params.id;
    const { proposedSponsorId } = req.body;

    const validation = await ReferralChainService.validateEdit(customerId, proposedSponsorId, getCollectionDocs);
    if (!validation.valid) {
      return res.status(400).json({ success: false, ...validation });
    }

    const customer = await findCustomerInCollections(customerId, getCollectionDocs);
    if (!customer) return res.status(404).json({ error: "Customer not found" });

    const updated = {
      ...customer,
      referredById: proposedSponsorId,
      parentId: proposedSponsorId,
      updated_at: new Date().toISOString()
    };

    const customersDocs = await getCollectionDocs("customers");
    const targetCol = customersDocs.some((c: any) => c.id === customer.id) ? "customers" : "referrals";

    await saveCollectionDoc(targetCol, updated);
    return res.json({ success: true, message: "Referral relationship updated successfully", partner: updated });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || "Failed to update sponsor relationship" });
  }
});

// ==========================================
// AUTHORITATIVE COMMISSION ENGINE ENDPOINTS
// ==========================================

// 1. Calculate / Preview Commission
app.post("/api/commissions/calculate", async (req, res) => {
  try {
    const result = await calculateCommissionPreviewInternal(req.body, getCollectionDocs);
    if (!result.success) {
      return res.status(400).json(result);
    }
    return res.json({ success: true, data: result });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || "Failed to calculate commission" });
  }
});

// 2. Post / Process Commission
app.post("/api/commissions/process", async (req, res) => {
  try {
    const { orderId, processedByAdminId } = req.body;
    if (!orderId) {
      return res.status(400).json({ success: false, error: "orderId is required" });
    }
    const result = await processOrderCommissionsAuthoritative(
      orderId,
      processedByAdminId,
      getCollectionDocs,
      saveCollectionDoc
    );
    if (!result.success && result.error) {
      return res.status(400).json(result);
    }
    return res.json({ success: true, data: result });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || "Failed to process commission" });
  }
});

// 3. Customer Commission Endpoints (Server-Authoritative Read)
app.get("/api/customers/:customerId/commissions", async (req, res) => {
  try {
    const customerId = req.params.customerId;
    const txs = await getCollectionDocs("commission_transactions");
    const customerCommissions = txs.filter(
      (t: any) =>
        String(t.beneficiary_partner_id) === String(customerId) ||
        String(t.beneficiary_customer_id) === String(customerId)
    );
    return res.json({ success: true, customerId, commissions: customerCommissions });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || "Failed to fetch customer commissions" });
  }
});

app.get("/api/customers/:customerId/referrals", async (req, res) => {
  try {
    const customerId = req.params.customerId;
    const customers = await getCollectionDocs("customers");
    const referrals = await getCollectionDocs("referrals");
    const all = [...customers, ...referrals];

    const downline = all.filter(
      (c: any) => String(c.referredById || c.parentId || c.sponsorId) === String(customerId)
    );
    return res.json({ success: true, customerId, referrals: downline });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || "Failed to fetch customer referrals" });
  }
});

app.get("/api/customers/:customerId/earnings", async (req, res) => {
  try {
    const customerId = req.params.customerId;
    const customers = await getCollectionDocs("customers");
    const referrals = await getCollectionDocs("referrals");
    const record =
      customers.find((c: any) => c.id === customerId || c.customerId === customerId) ||
      referrals.find((r: any) => r.id === customerId || r.referralId === customerId);

    if (!record) return res.status(404).json({ error: "Customer not found" });

    return res.json({
      success: true,
      customerId,
      earnings: {
        commissionEarned: Number(record.commissionEarned || 0),
        commissionPayable: Number(record.commissionPayable || 0),
        commissionPaid: Number(record.commissionPaid || 0),
      },
    });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || "Failed to fetch customer earnings" });
  }
});

// 4. Admin Recalculate Endpoint
app.post("/api/admin/commission-transactions/recalculate", async (req, res) => {
  try {
    const { orderId, processedByAdminId } = req.body;
    if (!orderId) return res.status(400).json({ error: "orderId is required" });

    // Step 1: Refund/reverse existing commissions for order
    await refundOrderCommissionsAuthoritative(
      orderId,
      "Admin Recalculation",
      processedByAdminId,
      getCollectionDocs,
      saveCollectionDoc
    );

    // Step 2: Re-process order commissions authoritatively
    const result = await processOrderCommissionsAuthoritative(
      orderId,
      processedByAdminId,
      getCollectionDocs,
      saveCollectionDoc
    );

    return res.json({ success: true, orderId, result });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || "Recalculation failed" });
  }
});

// --- ORDER OPERATIONS & FULFILMENT API MODULE ---
const operationsService = new OperationsService({
  getCollectionDocs,
  saveCollectionDoc,
  deleteCollectionDoc,
});
const shipmentOperationsService = new ShipmentOperationsService({
  getCollectionDocs,
  saveCollectionDoc,
  deleteCollectionDoc,
});

// Helper for extracting Idempotency-Key
function getIdempotencyKey(req: express.Request): string | undefined {
  const key = req.headers["idempotency-key"] || req.headers["x-idempotency-key"];
  return typeof key === "string" ? key : Array.isArray(key) ? key[0] : undefined;
}

// The former /api/shipment-operations/* parallel writer was removed. Its separate
// shipment_* lifecycle was not authoritative; use /api/operations/* and order_* docs.
app.all('/api/shipment-operations/*', (_req, res) => res.status(410).json({ success: false, error: 'This legacy parallel lifecycle is retired. Use /api/operations/*.' }));
app.all('/api/v1/shipment-operations/*', (_req, res) => res.status(410).json({ success: false, error: 'This legacy parallel lifecycle is retired. Use /api/v1/operations/*.' }));

// 2. Dedicated Stage Operational Listing Endpoints (Sections 24, 32-36, 50)
const extractStageQueryParams = (req: express.Request) => ({
  itemName: req.query.itemName ? String(req.query.itemName) : undefined,
  customerName: req.query.customerName ? String(req.query.customerName) : undefined,
  mobile: req.query.mobile ? String(req.query.mobile) : undefined,
  date: req.query.date ? String(req.query.date) : undefined,
  search: req.query.search ? String(req.query.search) : undefined,
  page: req.query.page ? parseInt(String(req.query.page), 10) : 1,
  limit: req.query.limit ? parseInt(String(req.query.limit), 10) : 10,
});

// Brand Owner Assignment
const handleGetBrandOwnerAssignmentStage = async (req: express.Request, res: express.Response) => {
  try {
    const result = await operationsService.listStageRecords('assignment', extractStageQueryParams(req));
    return res.json({ success: true, ...result, orders: result.records, count: result.pagination.totalRecords });
  } catch (error: any) {
    return res.status(500).json({ error: error?.message || "Failed to retrieve brand owner assignment records" });
  }
};
app.get("/api/operations/brand-owner-assignment", handleGetBrandOwnerAssignmentStage);
app.get("/api/v1/operations/brand-owner-assignment", handleGetBrandOwnerAssignmentStage);
app.get("/api/sales-orders/brand-owner-assignment", handleGetBrandOwnerAssignmentStage);
app.get("/api/v1/sales-orders/brand-owner-assignment", handleGetBrandOwnerAssignmentStage);
app.get("/api/operations/orders", handleGetBrandOwnerAssignmentStage);
app.get("/api/v1/operations/orders", handleGetBrandOwnerAssignmentStage);

// Complete Packing
const handleGetPackingStage = async (req: express.Request, res: express.Response) => {
  try {
    const result = await operationsService.listStageRecords('packing', extractStageQueryParams(req));
    return res.json({ success: true, ...result, orders: result.records, count: result.pagination.totalRecords });
  } catch (error: any) {
    return res.status(500).json({ error: error?.message || "Failed to retrieve packing records" });
  }
};
app.get("/api/operations/packing", handleGetPackingStage);
app.get("/api/v1/operations/packing", handleGetPackingStage);
app.get("/api/operations/packing/orders", handleGetPackingStage);
app.get("/api/v1/operations/packing/orders", handleGetPackingStage);

// Create Shipment
const handleGetShipmentStage = async (req: express.Request, res: express.Response) => {
  try {
    const result = await operationsService.listStageRecords('shipment', extractStageQueryParams(req));
    return res.json({ success: true, ...result, orders: result.records, count: result.pagination.totalRecords });
  } catch (error: any) {
    return res.status(500).json({ error: error?.message || "Failed to retrieve shipment records" });
  }
};
app.get("/api/operations/shipment", handleGetShipmentStage);
app.get("/api/v1/operations/shipment", handleGetShipmentStage);
app.get("/api/operations/dispatch/orders", handleGetShipmentStage);
app.get("/api/v1/operations/dispatch/orders", handleGetShipmentStage);

// Confirm Delivery
const handleGetDeliveryStage = async (req: express.Request, res: express.Response) => {
  try {
    const result = await operationsService.listStageRecords('delivery', extractStageQueryParams(req));
    return res.json({ success: true, ...result, orders: result.records, count: result.pagination.totalRecords });
  } catch (error: any) {
    return res.status(500).json({ error: error?.message || "Failed to retrieve delivery records" });
  }
};
app.get("/api/operations/delivery", handleGetDeliveryStage);
app.get("/api/v1/operations/delivery", handleGetDeliveryStage);
app.get("/api/operations/delivery/orders", handleGetDeliveryStage);
app.get("/api/v1/operations/delivery/orders", handleGetDeliveryStage);

// Process Return
const handleGetReturnsStage = async (req: express.Request, res: express.Response) => {
  try {
    const result = await operationsService.listStageRecords('returns', extractStageQueryParams(req));
    const returns = result.records.flatMap((record: any) => record.returnRecords?.length
      ? record.returnRecords
      : [{ id: record.id, orderId: record.id, orderNumber: record.orderNumber, customerName: record.customerName, status: 'ELIGIBLE' }]);
    return res.json({ success: true, ...result, returns, count: result.pagination.totalRecords });
  } catch (error: any) {
    return res.status(500).json({ error: error?.message || "Failed to retrieve return records" });
  }
};
app.get("/api/operations/returns", handleGetReturnsStage);
app.get("/api/v1/operations/returns", handleGetReturnsStage);

// Global Notification Config APIs (Sections 62-63, 81) — secrets strictly redacted
app.get("/api/config/global", async (req: express.Request, res: express.Response) => {
  try {
    const config = redactGlobalConfigForClient(await operationsService.getGlobalNotificationConfig());
    return res.json({ success: true, config });
  } catch (error: any) {
    return res.status(500).json({ error: error?.message || "Failed to fetch global notification config" });
  }
});
app.get("/api/v1/config/global", async (req: express.Request, res: express.Response) => {
  try {
    const config = redactGlobalConfigForClient(await operationsService.getGlobalNotificationConfig());
    return res.json({ success: true, config });
  } catch (error: any) {
    return res.status(500).json({ error: error?.message || "Failed to fetch global notification config" });
  }
});

app.post("/api/config/global", async (req: express.Request, res: express.Response) => {
  try {
    const config = redactGlobalConfigForClient(await operationsService.saveGlobalNotificationConfig(req.body));
    return res.json({ success: true, config });
  } catch (error: any) {
    return res.status(500).json({ error: error?.message || "Failed to save global notification config" });
  }
});
app.post("/api/v1/config/global", async (req: express.Request, res: express.Response) => {
  try {
    const config = redactGlobalConfigForClient(await operationsService.saveGlobalNotificationConfig(req.body));
    return res.json({ success: true, config });
  } catch (error: any) {
    return res.status(500).json({ error: error?.message || "Failed to save global notification config" });
  }
});

// 6. GET /api/operations/orders/:orderId & /api/v1/operations/orders/:orderId
const handleGetOrderDetails = async (req: express.Request, res: express.Response) => {
  try {
    const details = await operationsService.getOrderDetails(req.params.orderId);
    return res.json({ success: true, ...details });
  } catch (error: any) {
    const statusCode = error?.message?.includes("not found") ? 404 : 500;
    return res.status(statusCode).json({ error: error?.message || "Failed to retrieve order details" });
  }
};
app.get("/api/operations/orders/:orderId", handleGetOrderDetails);
app.get("/api/v1/operations/orders/:orderId", handleGetOrderDetails);

// Authoritative single source of truth for order/payment status, keyed by payments.orderId.
// The client must use this instead of independently combining unrelated records.
const handleGetAuthoritativeOrder = async (req: express.Request, res: express.Response) => {
  try {
    const payment = await operationsService.getAuthoritativeOrderView(req.params.orderId);
    return res.json({
      success: true,
      data: {
        orderId: payment.orderId,
        paymentStatus: payment.paymentStatus,
        orderStatus: payment.orderStatus,
        fulfilmentStatus: payment.fulfilmentStatus,
        packingStatus: payment.packingStatus,
        shipmentStatus: payment.shipmentStatus,
        deliveryStatus: payment.deliveryStatus,
        returnStatus: payment.returnStatus,
        courierName: payment.courierName,
        trackingNumber: payment.trackingNumber,
        totalAmount: payment.totalAmount,
        latestOperationAt: payment.latestOperationAt,
      },
    });
  } catch (error: any) {
    const statusCode = error?.message?.includes("not found") ? 404 : 500;
    return res.status(statusCode).json({ error: error?.message || "Failed to retrieve order" });
  }
};
app.get("/api/orders/:orderId", handleGetAuthoritativeOrder);
app.get("/api/v1/orders/:orderId", handleGetAuthoritativeOrder);

// 7. GET /api/operations/orders/:orderId/timeline & /api/v1/operations/orders/:orderId/timeline
const handleGetOrderTimeline = async (req: express.Request, res: express.Response) => {
  try {
    const timeline = await operationsService.getOrderTimeline(req.params.orderId);
    return res.json({ success: true, count: timeline.length, timeline });
  } catch (error: any) {
    return res.status(500).json({ error: error?.message || "Failed to retrieve order timeline" });
  }
};
app.get("/api/operations/orders/:orderId/timeline", handleGetOrderTimeline);
app.get("/api/v1/operations/orders/:orderId/timeline", handleGetOrderTimeline);

// POST /api/operations/orders/:orderId/status & /api/v1/...
const handleUpdateStatus = async (req: express.Request, res: express.Response) => {
  try {
    const { status } = req.body || {};
    if (!status) return res.status(400).json({ error: "status parameter is required" });
    return res.status(409).json({ success: false, error: 'Direct status changes are disabled. Use the current operation-stage action.' });
  } catch (error: any) {
    return res.status(400).json({
      success: false,
      error: `Failed to insert record into table shipment_brand_owner_fulfilment: ${error?.message || error}`,
      table: "shipment_brand_owner_fulfilment"
    });
  }
};
app.post("/api/operations/orders/:orderId/status", handleUpdateStatus);
app.post("/api/v1/operations/orders/:orderId/status", handleUpdateStatus);



// 9. POST /api/operations/orders/:orderId/packing/complete & /api/v1/...
const handleCompletePacking = async (req: express.Request, res: express.Response) => {
  try {
    const { packerId, notes } = req.body || {};
    const packing = await operationsService.completePacking(req.params.orderId, packerId, notes, getIdempotencyKey(req));
    return res.json({ success: true, packing });
  } catch (error: any) {
    return res.status(400).json({ error: error?.message || "Failed to complete packing" });
  }
};
app.post("/api/operations/orders/:orderId/packing/complete", handleCompletePacking);
app.post("/api/v1/operations/orders/:orderId/packing/complete", handleCompletePacking);

// 10. POST /api/operations/orders/:orderId/brand-owner & /api/v1/...
const handleAssignBrandOwner = async (req: express.Request, res: express.Response) => {
  try {
    const { assignments, assignedBy } = req.body || {};
    if (!Array.isArray(assignments) || assignments.length === 0) {
      return res.status(400).json({
        success: false,
        error: "Failed to insert record into table shipment_brand_owner_fulfilment: assignments array is required",
        table: "shipment_brand_owner_fulfilment"
      });
    }
    const user = (req as AuthenticatedRequest).user;
    const userIdentifier = user?.email || user?.uid || assignedBy || 'Ops Admin';
    const result = await operationsService.assignBrandOwners(req.params.orderId, assignments, userIdentifier, getIdempotencyKey(req));
    return res.json({
      success: true,
      message: "Brand owner assignments saved.",
      brandAssignments: result,
    });
  } catch (error: any) {
    return res.status(400).json({
      success: false,
      error: `Failed to insert record into table shipment_brand_owner_fulfilment: ${error?.message || error}`,
      table: "shipment_brand_owner_fulfilment"
    });
  }
};
app.post("/api/operations/orders/:orderId/brand-owner", handleAssignBrandOwner);
app.post("/api/v1/operations/orders/:orderId/brand-owner", handleAssignBrandOwner);
app.post("/api/sales-orders/:orderId/brand-owner", handleAssignBrandOwner);
app.post("/api/v1/sales-orders/:orderId/brand-owner", handleAssignBrandOwner);

// 10b. POST /api/operations/shipment-fulfilment/:id/child-packing
const handleAddFulfilmentChildPacking = async (req: express.Request, res: express.Response) => {
  try {
    const { id } = req.params;
    const childRecord = req.body || {};
    if (!childRecord.orderItemId) {
      return res.status(400).json({ success: false, error: "orderItemId parameter is required for child packing detail record." });
    }
    const updatedRecord = await shipmentOperationsService.addPackingChildRecord(id, childRecord, (req as any).user?.name || 'Ops Admin');
    return res.json({
      success: true,
      message: "Child packing detail record inserted into shipment_brand_owner_fulfilment",
      fulfilment: updatedRecord,
    });
  } catch (error: any) {
    return res.status(400).json({ success: false, error: error?.message || "Failed to insert child packing detail record into shipment_brand_owner_fulfilment" });
  }
};
app.post("/api/operations/shipment-fulfilment/:id/child-packing", handleAddFulfilmentChildPacking);
app.post("/api/v1/operations/shipment-fulfilment/:id/child-packing", handleAddFulfilmentChildPacking);

// shipment_brand_owner_fulfilment.items[] field rename: legacy `deliverystatus` -> `itemdeliverystatus`
function migrateFulfilmentItem(item: any): any {
  if (!item || typeof item !== 'object' || (!Object.prototype.hasOwnProperty.call(item, 'deliverystatus') && !Object.prototype.hasOwnProperty.call(item, 'status'))) return item;
  const { deliverystatus, status, ...rest } = item;
  return { ...rest, ...(Object.prototype.hasOwnProperty.call(item, 'deliverystatus') ? { itemdeliverystatus: rest.itemdeliverystatus ?? deliverystatus ?? '' } : {}), ...(Object.prototype.hasOwnProperty.call(item, 'status') ? { itemstatus: rest.itemstatus ?? status ?? '' } : {}) };
}

function fulfilmentDocNeedsItemMigration(doc: any): boolean {
  return Array.isArray(doc?.items) && doc.items.some((it: any) => it && (Object.prototype.hasOwnProperty.call(it, 'deliverystatus') || Object.prototype.hasOwnProperty.call(it, 'status')));
}

async function migrateFulfilmentDocsItemDeliveryStatus(rawDocs: any[]): Promise<number> {
  let migrated = 0;
  for (const d of rawDocs) {
    if (!fulfilmentDocNeedsItemMigration(d)) continue;
    d.items = d.items.map(migrateFulfilmentItem);
    try {
      await saveCollectionDoc('shipment_brand_owner_fulfilment', d);
      migrated++;
      console.log(`[VIO-FIRESTORE] Migrated items.deliverystatus -> itemdeliverystatus in shipment_brand_owner_fulfilment/${d.id}`);
    } catch (err) {
      console.warn(`[VIO-FIRESTORE] Failed migrating itemdeliverystatus for ${d.id}:`, err);
    }
  }
  return migrated;
}

function normalizeGroupedFulfilmentDocs(rawDocs: any[]): any[] {
  const groupedMap = new Map<string, any>();

  // Pass 1: Register all parent documents that already hold an items array
  for (const doc of rawDocs) {
    if (!doc || !Array.isArray(doc.items)) continue;
    const sId = String(doc.salesOrderId || doc.orderNo || doc.orderId || (doc.id && !String(doc.id).startsWith('boa_') ? doc.id : '') || '').trim();
    if (!sId) continue;
    groupedMap.set(sId, { ...doc, items: [...doc.items] });
  }

  // Pass 2: Merge any legacy flat documents into their parent document (never create separate boa_ orders)
  for (const doc of rawDocs) {
    if (!doc || Array.isArray(doc.items)) continue;
    const sId = String(doc.salesOrderId || doc.orderNo || doc.orderId || '').trim();
    if (!sId) continue; // Ignore standalone flat doc if it lacks a valid salesOrderId

    if (!groupedMap.has(sId)) {
      groupedMap.set(sId, {
        id: `fulfil_${sId}`,
        salesOrderId: sId,
        orderNumber: doc.orderNumber || doc.orderNo || sId,
        customerId: doc.customerId || '',
        customerName: doc.customerName || '',
        customerMobile: doc.customerMobile || doc.contactNo || '',
        deliveryStatus: doc.deliveryStatus || doc.deliverystatus || doc.outstatus || 'PACKING',
        status: doc.status || 'ASSIGNED',
        createdAt: doc.createdAt || new Date().toISOString(),
        updatedAt: doc.updatedAt || new Date().toISOString(),
        items: [],
      });
    }

    const parent = groupedMap.get(sId);
    const existingItems = parent.items as any[];
    const matchIdx = existingItems.findIndex(
      (m: any) =>
        (m.orderItemId && doc.orderItemId && String(m.orderItemId) === String(doc.orderItemId)) ||
        (m.productId && doc.productId && String(m.productId) === String(doc.productId)) ||
        (m.brandOwnerAssignid && doc.brandOwnerAssignid && String(m.brandOwnerAssignid) === String(doc.brandOwnerAssignid)) ||
        (m.id && doc.id && String(m.id) === String(doc.id))
    );
    if (matchIdx >= 0) {
      existingItems[matchIdx] = { ...existingItems[matchIdx], ...doc };
    } else {
      existingItems.push(doc);
    }
  }

  return Array.from(groupedMap.values());
}

// 10c. GET & POST /api/operations/shipment-brand-owner-fulfilment (Complete Packing View)
const handleGetShipmentBrandOwnerFulfilment = async (req: express.Request, res: express.Response) => {
  try {
    const rawDocs = await getCollectionDocs('shipment_brand_owner_fulfilment');

    // Automatically clean up any duplicate standalone flat documents (e.g. boa_...)
    for (const d of rawDocs) {
      if (d.id && String(d.id).startsWith('boa_') && !Array.isArray(d.items)) {
        const sId = String(d.salesOrderId || d.orderNo || d.orderId || '').trim();
        const hasParent = rawDocs.some(
          (p: any) =>
            Array.isArray(p.items) &&
            (String(p.salesOrderId) === sId || String(p.id) === `fulfil_${sId}` || String(p.orderNumber) === sId)
        );
        if (hasParent) {
          deleteCollectionDoc('shipment_brand_owner_fulfilment', String(d.id)).catch(() => {});
          console.log(`[VIO-FIRESTORE] Automatically cleaned duplicate document from shipment_brand_owner_fulfilment: ${d.id}`);
        }
      }
    }

    // Rename legacy items[].deliverystatus -> itemdeliverystatus and persist to Firestore
    await migrateFulfilmentDocsItemDeliveryStatus(rawDocs);

    const docs = normalizeGroupedFulfilmentDocs(rawDocs);
    return res.json({ success: true, count: docs.length, docs });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error?.message || "Failed to retrieve shipment_brand_owner_fulfilment records" });
  }
};
app.get("/api/operations/shipment-brand-owner-fulfilment", handleGetShipmentBrandOwnerFulfilment);
app.get("/api/v1/operations/shipment-brand-owner-fulfilment", handleGetShipmentBrandOwnerFulfilment);

// One-time migration: rename items[].deliverystatus -> itemdeliverystatus across the whole table
const handleMigrateItemDeliveryStatus = async (_req: express.Request, res: express.Response) => {
  try {
    const rawDocs = await getCollectionDocs('shipment_brand_owner_fulfilment');
    const migrated = await migrateFulfilmentDocsItemDeliveryStatus(rawDocs);
    return res.json({ success: true, migrated, total: rawDocs.length });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error?.message || "Migration failed" });
  }
};
app.post("/api/operations/shipment-brand-owner-fulfilment/migrate-itemdeliverystatus", handleMigrateItemDeliveryStatus);
app.post("/api/v1/operations/shipment-brand-owner-fulfilment/migrate-itemdeliverystatus", handleMigrateItemDeliveryStatus);

const handleSaveShipmentBrandOwnerFulfilment = async (req: express.Request, res: express.Response) => {
  try {
    let { record, newRecord } = req.body || {};
    if (!record || (!record.id && !record.orderItemId && !record.productId)) {
      return res.status(400).json({ success: false, error: "Record with a valid ID or item identifier is required for saving." });
    }
    record = migrateFulfilmentItem(record);
    if (newRecord) newRecord = migrateFulfilmentItem(newRecord);

    // 1. Server-side Validations
    const deliveryConditionVal = String(record.deliverycondition || record.outdeliverycondition || '');
    if (deliveryConditionVal.length > 50) {
      return res.status(400).json({
        success: false,
        error: "Validation failed: Delivery Condition cannot exceed 50 characters."
      });
    }

    const delayReasonsVal = String(record.outdealyreasons || record.delayReasons || '');
    if (delayReasonsVal.length > 70) {
      return res.status(400).json({
        success: false,
        error: "Validation failed: Delay Reasons cannot exceed 70 characters."
      });
    }

    const statusVal = String(record.outstatus || record.fulfillmentstatus || record.itemstatus || record.status || '').toUpperCase().trim();
    const courierNameVal = String(record.outcouriername || record.couriername || record.courierAgency || '').trim();
    const docketNoVal = String(record.outcourierdocketno || record.courierdocketno || record.trackingNumber || '').trim();

    if ((statusVal === 'SHIPPED' || !!courierNameVal) && !docketNoVal) {
      return res.status(400).json({
        success: false,
        error: "Validation failed: Courier Docket No is mandatory before saving shipment record."
      });
    }

    const targetSalesOrderId = String(record.salesOrderId || record.orderNo || record.orderId || req.body?.salesOrderId || '').trim();
    const existingDocs = await getCollectionDocs('shipment_brand_owner_fulfilment').catch(() => []);
    const now = new Date().toISOString();

    // Look for existing parent doc
    let parentDoc = existingDocs.find(
      (d: any) =>
        (String(d.salesOrderId) === targetSalesOrderId || String(d.id) === `fulfil_${targetSalesOrderId}`) &&
        Array.isArray(d.items)
    );

    if (!parentDoc) {
      // Find any existing docs for this sales order to bundle into items
      const existingItemsForOrder = existingDocs.filter(
        (d: any) =>
          !Array.isArray(d.items) &&
          (String(d.salesOrderId) === targetSalesOrderId || String(d.orderNo) === targetSalesOrderId)
      );

      parentDoc = {
        id: `fulfil_${targetSalesOrderId || record.id}`,
        salesOrderId: targetSalesOrderId || String(record.id),
        orderNumber: String(record.orderNumber || record.orderNo || targetSalesOrderId),
        customerId: String(record.customerId || ''),
        customerName: String(record.customerName || ''),
        customerMobile: String(record.customerMobile || ''),
        deliveryStatus: statusVal || 'PACKING',
        status: 'ASSIGNED',
        createdAt: now,
        updatedAt: now,
        items: [...existingItemsForOrder],
      };
    }

    // Locate target child item inside parent items (legacy field names migrated first)
    parentDoc.items = parentDoc.items.map(migrateFulfilmentItem);
    const childIdx = parentDoc.items.findIndex(
      (it: any) =>
        (record.orderItemId && it.orderItemId && String(it.orderItemId) === String(record.orderItemId)) ||
        (record.productId && it.productId && String(it.productId) === String(record.productId)) ||
        (record.brandOwnerAssignid && it.brandOwnerAssignid && String(it.brandOwnerAssignid) === String(record.brandOwnerAssignid)) ||
        (record.id && it.id && String(it.id) === String(record.id))
    );

    const previousChild = childIdx >= 0 ? parentDoc.items[childIdx] : null;
    const isStatusChanged = didStatusChange(previousChild, record);

    const updatedChild = {
      ...(previousChild || {}),
      ...record,
      salesOrderId: targetSalesOrderId || record.salesOrderId,
      updatedAt: now,
    };

    if (childIdx >= 0) {
      parentDoc.items[childIdx] = updatedChild;
    } else {
      parentDoc.items.push(updatedChild);
    }

    parentDoc.updatedAt = now;
    if (statusVal) {
      parentDoc.deliveryStatus = statusVal;
      parentDoc.outstatus = record.outstatus || statusVal;
      parentDoc.fulfillmentstatus = record.fulfillmentstatus || statusVal;
      parentDoc.status = statusVal;
    }

    // Save parent doc into shipment_brand_owner_fulfilment
    await saveCollectionDoc('shipment_brand_owner_fulfilment', parentDoc);

    // Clean up any duplicate flat documents for this sales order from shipment_brand_owner_fulfilment
    for (const d of existingDocs) {
      if (d.id && String(d.id) !== String(parentDoc.id)) {
        const matchesOrder =
          String(d.salesOrderId || '') === targetSalesOrderId ||
          String(d.orderId || '') === targetSalesOrderId ||
          String(d.orderNo || '') === targetSalesOrderId;
        if (matchesOrder && (String(d.id).startsWith('boa_') || !Array.isArray(d.items))) {
          try {
            await deleteCollectionDoc('shipment_brand_owner_fulfilment', String(d.id));
            console.log(`[VIO-FIRESTORE] Removed duplicate flat document from shipment_brand_owner_fulfilment: ${d.id}`);
          } catch (cleanErr) {
            console.warn('[VIO-FIRESTORE] Warning deleting duplicate document:', cleanErr);
          }
        }
      }
    }

    if (record.id && String(record.id) !== String(parentDoc.id) && String(record.id).startsWith('boa_')) {
      try {
        await deleteCollectionDoc('shipment_brand_owner_fulfilment', String(record.id));
      } catch (cleanErr) {
        // ignore
      }
    }

    const user = (req as AuthenticatedRequest).user;
    const updatedby = user?.email || user?.uid || (req.body?.updatedby || (req as any).user?.name || 'Ops Admin');

    // Create audit record in shipment_tracking if status changed
    let auditRecord: any = null;
    if (isStatusChanged) {
      const deliverystatus = record.itemdeliverystatus !== undefined ? record.itemdeliverystatus : (record.deliveryStatus || '');
      const outpackingstatus = record.outpackingstatus !== undefined ? record.outpackingstatus : (record.orderfulfilment?.[0]?.outpackingstatus || record.outstatus || '');
      auditRecord = await recordShipmentTrackingAudit(
        record.shipid || updatedChild.shipid || `ship_${targetSalesOrderId}`,
        deliverystatus,
        outpackingstatus,
        updatedby,
        targetSalesOrderId
      );
    }

    // If outbalanceqty > 0, save the new split orderfulfilment record
    let newRecordAudit: any = null;
    if (newRecord && newRecord.id) {
      const existingNewIdx = parentDoc.items.findIndex(
        (it: any) => String(it.id) === String(newRecord.id) || (newRecord.orderItemId && String(it.orderItemId) === String(newRecord.orderItemId))
      );
      if (existingNewIdx >= 0) {
        parentDoc.items[existingNewIdx] = { ...parentDoc.items[existingNewIdx], ...newRecord, updatedAt: now };
      } else {
        parentDoc.items.push({ ...newRecord, createdAt: now, updatedAt: now });
      }
      await saveCollectionDoc('shipment_brand_owner_fulfilment', parentDoc);

      try {
        await saveCollectionDoc('orderfulfilment', newRecord);
      } catch (err) {
        console.warn('[VIO-FIRESTORE] Warning syncing to orderfulfilment collection:', err);
      }

      const existingNew = existingDocs.find((d: any) => String(d.id) === String(newRecord.id));
      const isNewStatusChanged = didStatusChange(existingNew, newRecord);
      if (isNewStatusChanged) {
        const newDeliveryStatus = newRecord.itemdeliverystatus !== undefined ? newRecord.itemdeliverystatus : (newRecord.deliveryStatus || '');
        const newOutpackingStatus = newRecord.outpackingstatus !== undefined ? newRecord.outpackingstatus : (newRecord.orderfulfilment?.[0]?.outpackingstatus || newRecord.outstatus || '');
        newRecordAudit = await recordShipmentTrackingAudit(
          newRecord.shipid,
          newDeliveryStatus,
          newOutpackingStatus,
          updatedby,
          targetSalesOrderId
        );
      }
    }

    // Trigger stage notifications for order stage updates (e.g. SHIPPED, READY_FOR_DISPATCH, PACKING, IN_TRANSIT, DELIVERED)
    let notificationResult: any = null;
    if (targetSalesOrderId) {
      let stageName = '';
      if (statusVal === 'SHIPPED') {
        stageName = 'Shipped';
      } else if (statusVal === 'READY_FOR_DISPATCH') {
        stageName = 'Create Shipment';
      } else if (statusVal === 'PACKING' || statusVal === 'PACKED' || statusVal === 'COMPLETED') {
        stageName = 'Packing';
      } else if (statusVal === 'IN_TRANSIT' || statusVal === 'DISPATCHED') {
        stageName = 'In Transit';
      } else if (statusVal === 'DELIVERED') {
        stageName = 'Delivered';
      }

      if (stageName) {
        try {
          // Sync sales_orders deliveryStatus and tracking/courier details
          const salesOrders = await getCollectionDocs('sales_orders');
          const salesOrder = salesOrders.find((so: any) => String(so.id) === targetSalesOrderId || String(so.orderNumber) === targetSalesOrderId);
          const targetOrderId = salesOrder ? String(salesOrder.id) : targetSalesOrderId;
          const courierAgency = courierNameVal;
          const docketNo = docketNoVal;

          if (salesOrder) {
            salesOrder.deliveryStatus = statusVal;
            salesOrder.updatedAt = now;
            if (courierAgency) salesOrder.courierName = courierAgency;
            if (docketNo) salesOrder.trackingNumber = docketNo;
            await saveCollectionDoc('sales_orders', salesOrder);
          }

          // Sync order_shipments record if courier details are present
          if (courierAgency || docketNo) {
            const allShipments = await getCollectionDocs('order_shipments').catch(() => []);
            let existingShp = allShipments.find(
              (s: any) => String(s.orderId) === String(targetOrderId) || String(s.orderId) === String(targetSalesOrderId)
            );
            if (existingShp) {
              if (courierAgency) existingShp.courierAgency = courierAgency;
              if (docketNo) existingShp.trackingNumber = docketNo;
              existingShp.status = statusVal === 'SHIPPED' ? 'DISPATCHED' : (existingShp.status || 'CREATED');
              existingShp.updatedAt = now;
              await saveCollectionDoc('order_shipments', existingShp);
            } else if (docketNo) {
              const newShp = {
                id: `shp_${targetOrderId}`,
                shipmentId: `SHP_${Date.now()}_${Math.random().toString(36).substring(2, 6).toUpperCase()}`,
                orderId: targetOrderId,
                courierAgency: courierAgency || 'Delhivery',
                trackingNumber: docketNo,
                shipmentDate: now,
                packageCount: 1,
                weightKg: 0.5,
                charges: { baseCharge: 0, handlingCharge: 0, additionalCharge: 0, otherCharge: 0, totalCharge: 0 },
                status: statusVal === 'SHIPPED' ? 'DISPATCHED' : 'CREATED',
                createdAt: now,
                updatedAt: now,
              };
              await saveCollectionDoc('order_shipments', newShp);
            }
          }

          await operationsService.triggerStageNotifications(stageName, targetOrderId, {
            courierName: courierAgency,
            courierAgency,
            trackingNumber: docketNo,
            invoiceNumber: record.invoiceNumber || record.invoiceId,
            status: statusVal,
          });
          notificationResult = { stage: stageName, orderId: targetOrderId, status: 'dispatched' };
        } catch (notifErr: any) {
          console.warn(`[VIO-NOTIF] Warning triggering stage notification '${stageName}' on fulfilment save:`, notifErr);
          notificationResult = { stage: stageName, status: 'warning', error: notifErr?.message || String(notifErr) };
        }
      }
    }

    return res.json({
      success: true,
      message: "Packing record and fulfillment details saved successfully.",
      record: updatedChild,
      parentDoc,
      newRecord: newRecord || null,
      notification: notificationResult,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error?.message || "Failed to save packing record into database." });
  }
};
app.post("/api/operations/shipment-brand-owner-fulfilment/save", handleSaveShipmentBrandOwnerFulfilment);
app.post("/api/v1/operations/shipment-brand-owner-fulfilment/save", handleSaveShipmentBrandOwnerFulfilment);

// GET /api/operations/shipment-tracking & /api/v1/...
const handleGetShipmentTracking = async (req: express.Request, res: express.Response) => {
  try {
    const docs = await getCollectionDocs('shipment_tracking');
    const { shipid } = req.query;
    const filtered = shipid ? docs.filter((d: any) => String(d.shipid) === String(shipid)) : docs;
    return res.json({ success: true, count: filtered.length, docs: filtered });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error?.message || "Failed to retrieve shipment_tracking records" });
  }
};
app.get("/api/operations/shipment-tracking", handleGetShipmentTracking);
app.get("/api/v1/operations/shipment-tracking", handleGetShipmentTracking);

const handleSyncShipmentBrandOwnerFulfilmentFromOrders = async (req: express.Request, res: express.Response) => {
  try {
    const [salesOrders, existingDocs] = await Promise.all([
      getCollectionDocs('sales_orders'),
      getCollectionDocs('shipment_brand_owner_fulfilment'),
    ]);

    let addedCount = 0;
    const now = new Date().toISOString();
    const today = now.split('T')[0];

    for (const order of salesOrders) {
      const orderId = String(order.id);
      let parentDoc = existingDocs.find(
        (d: any) => (String(d.salesOrderId) === orderId || String(d.id) === `fulfil_${orderId}`) && Array.isArray(d.items)
      );

      if (!parentDoc) {
        parentDoc = {
          id: `fulfil_${orderId}`,
          salesOrderId: orderId,
          orderNumber: String(order.orderNumber || orderId),
          customerId: String(order.customerId || ''),
          customerName: String(order.customerName || ''),
          customerMobile: String(order.customerMobile || order.contactNo || ''),
          deliveryStatus: String(order.deliveryStatus || 'PACKING'),
          status: 'ASSIGNED',
          createdAt: now,
          updatedAt: now,
          items: [],
        };
        existingDocs.push(parentDoc);
      }

      const prods = Array.isArray(order.products) ? order.products : [];
      const assignments = Array.isArray(order.brandAssignments) ? order.brandAssignments : [];

      for (let idx = 0; idx < prods.length; idx++) {
        const prod = prods[idx];
        const pId = String(prod.productId || prod.id || `p_${idx}`);
        const iId = String(prod.itemId || prod.orderItemId || `item_${pId}`);

        const existingItem = parentDoc.items.find((item: any) => String(item.orderItemId) === iId || String(item.productId) === pId);
        if (!existingItem) {
          const matchAssignment = assignments.find((a: any) => String(a.productId) === pId || String(a.orderItemId) === iId);
          const brandOwnerName = matchAssignment?.brandOwnerName || prod.brandOwnerName || 'Vio Nature Science';
          const brandOwnerId = matchAssignment?.brandOwnerId || prod.brandOwnerId || 'bo_default';
          const qty = Number(prod.quantity ?? prod.qty ?? prod.orderqty ?? 1);
          const unit = String(prod.unit ?? prod.orderunit ?? 'PCS');
          const packingSize = String(prod.packingSize ?? prod.packingsize ?? prod.orderpackingsize ?? 'Standard');
          const newId = `boa_${order.id}_${pId}`;

          const newItem = {
            id: newId,
            shipid: `ship_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
            brandOwnerAssignid: newId,
            salesOrderId: orderId,
            orderItemId: iId,
            itemId: iId,
            productId: pId,
            productName: prod.name || prod.productName || `Product ${idx + 1}`,
            brandOwnerId,
            brandOwnerName,
            orderpackingsize: packingSize,
            orderunit: unit,
            orderqty: qty,
            outpackdate: today,
            outpackingsize: packingSize,
            outunit: unit,
            outquantity: qty,
            outstatus: 'PACKING',
            outbalanceqty: 0,
            outexpecteddateofdespatchdate: today,
            outdealyreasons: '',
            fulfillmentstatus: 'PACKING',
            itemstatus: 'ASSIGNED',
            deliverydate: '',
            deliverycondition: '',
            outdeliverydate: '',
            outdeliverycondition: '',
            orderfulfilment: [],
            createdAt: now,
            updatedAt: now,
          };
          parentDoc.items.push(newItem);
          addedCount++;
        }
      }

      await saveCollectionDoc('shipment_brand_owner_fulfilment', parentDoc);
    }

    const updatedDocs = await getCollectionDocs('shipment_brand_owner_fulfilment');
    const normalized = normalizeGroupedFulfilmentDocs(updatedDocs);
    return res.json({ success: true, addedCount, totalDocs: normalized.length, docs: normalized });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error?.message || "Failed to sync orders." });
  }
};
app.post("/api/operations/shipment-brand-owner-fulfilment/sync-from-orders", handleSyncShipmentBrandOwnerFulfilmentFromOrders);
app.post("/api/v1/operations/shipment-brand-owner-fulfilment/sync-from-orders", handleSyncShipmentBrandOwnerFulfilmentFromOrders);


// Generic Firestore Proxy Endpoints for BaseRepository Fallbacks
app.get("/api/db/:collection", async (req: express.Request, res: express.Response) => {
  try {
    if (protectedOperationCollections.has(String(req.params.collection).toLowerCase())) return res.status(403).json({ error: 'Operational records must be accessed through the order operations API.' });
    const docs = await getCollectionDocs(req.params.collection);
    return res.json({ success: true, docs });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || "Failed to query collection" });
  }
});

app.get("/api/db/:collection/:id", async (req: express.Request, res: express.Response) => {
  try {
    if (protectedOperationCollections.has(String(req.params.collection).toLowerCase())) return res.status(403).json({ error: 'Operational records must be accessed through the order operations API.' });
    const docs = await getCollectionDocs(req.params.collection);
    const doc = docs.find((d) => String(d.id) === String(req.params.id));
    return res.json({ success: true, doc });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || "Failed to fetch document" });
  }
});

app.post("/api/db/:collection", async (req: express.Request, res: express.Response) => {
  try {
    const colName = String(req.params.collection);
    if (protectedOperationCollections.has(colName.toLowerCase())) return res.status(403).json({ error: 'Operational records must be accessed through the order operations API.' });
    let docBody = { ...(req.body || {}) };
    if (colName === 'products' && adminDb) {
      const prodId = String(docBody.id || docBody._id || '');
      const existingSnap = prodId ? await adminDb.collection('products').doc(prodId).get() : null;
      if (existingSnap && existingSnap.exists) {
        const immutability = enforceSkuImmutabilityOnUpdate(existingSnap.data() as any, docBody, true);
        if (!immutability.allowed) {
          return res.status(400).json({ error: immutability.error });
        }
        docBody = immutability.sanitizedPatch;
      } else if (!isValidEightDigitNumericSku(docBody.sku)) {
        docBody.sku = await allocateUniqueEightDigitSku(adminDb);
      }
    }
    await saveCollectionDoc(colName, docBody);
    if (colName === 'products' && adminDb && (docBody.id || docBody._id)) {
      await syncProductToPublicProjectionAndQueueJobs(adminDb, {
        ...docBody,
        id: String(docBody.id || docBody._id),
      }).catch((err) => console.warn('[AI-COMMERCE] Projection sync warning:', err));
    }
    return res.json({ success: true, sku: docBody.sku });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || "Failed to save collection document" });
  }
});

app.delete("/api/db/:collection/:id", async (req: express.Request, res: express.Response) => {
  try {
    if (protectedOperationCollections.has(String(req.params.collection).toLowerCase())) return res.status(403).json({ error: 'Operational records must be accessed through the order operations API.' });
    await deleteCollectionDoc(req.params.collection, req.params.id);
    return res.json({ success: true });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || "Failed to delete collection document" });
  }
});

// 11. POST /api/operations/orders/:orderId/shipment & /api/v1/...
const handleCreateShipment = async (req: express.Request, res: express.Response) => {
  try {
    const { courierAgency, trackingNumber, expectedDeliveryDate, packageCount, weightKg, baseCharge, handlingCharge, additionalCharge, otherCharge, createdBy } = req.body || {};
    if (!courierAgency || !trackingNumber) {
      return res.status(400).json({ error: "courierAgency and trackingNumber are required" });
    }
    const shipment = await operationsService.createShipment(
      req.params.orderId,
      { courierAgency, trackingNumber, expectedDeliveryDate, packageCount, weightKg, baseCharge, handlingCharge, additionalCharge, otherCharge },
      createdBy,
      getIdempotencyKey(req)
    );
    return res.json({ success: true, shipment });
  } catch (error: any) {
    return res.status(400).json({ error: error?.message || "Failed to create shipment" });
  }
};
app.post("/api/operations/orders/:orderId/shipment", handleCreateShipment);
app.post("/api/v1/operations/orders/:orderId/shipment", handleCreateShipment);

// 12. POST /api/operations/shipments/:shipmentId/dispatch & /api/v1/...
const handleDispatchShipment = async (req: express.Request, res: express.Response) => {
  try {
    const { dispatchedBy } = req.body || {};
    const shipment = await operationsService.dispatchShipment(req.params.shipmentId, dispatchedBy, getIdempotencyKey(req));
    return res.json({ success: true, shipment });
  } catch (error: any) {
    const status = error?.message === "SHIPMENT_ALREADY_DISPATCHED" ? 409 : 400;
    return res.status(status).json({ error: error?.message || "Failed to dispatch shipment" });
  }
};
app.post("/api/operations/shipments/:shipmentId/dispatch", handleDispatchShipment);
app.post("/api/v1/operations/shipments/:shipmentId/dispatch", handleDispatchShipment);

// 12b. POST & PATCH /api/operations/shipments/:shipmentId/status & /api/operations/orders/:orderId/shipment-status
const handleUpdateShipmentStatus = async (req: express.Request, res: express.Response) => {
  try {
    const targetId = req.params.shipmentId || req.params.orderId;
    const { status, courierAgency, courierName, trackingNumber, expectedDeliveryDate, remarks, updatedBy } = req.body || {};
    if (!status) {
      return res.status(400).json({ error: "Shipment status is required" });
    }
    const result = await operationsService.updateShipmentStatus(
      targetId,
      status,
      { courierAgency: courierAgency || courierName, courierName, trackingNumber, expectedDeliveryDate, remarks, updatedBy },
      getIdempotencyKey(req)
    );
    return res.json({ success: true, ...result });
  } catch (error: any) {
    return res.status(400).json({ error: error?.message || "Failed to update shipment status" });
  }
};
app.post("/api/operations/shipments/:shipmentId/status", handleUpdateShipmentStatus);
app.post("/api/v1/operations/shipments/:shipmentId/status", handleUpdateShipmentStatus);
app.patch("/api/operations/shipments/:shipmentId/status", handleUpdateShipmentStatus);
app.patch("/api/v1/operations/shipments/:shipmentId/status", handleUpdateShipmentStatus);
app.post("/api/operations/orders/:orderId/shipment-status", handleUpdateShipmentStatus);
app.post("/api/v1/operations/orders/:orderId/shipment-status", handleUpdateShipmentStatus);

// 12c. POST /api/operations/orders/:orderId/send-whatsapp & /api/v1/... (Send & Verify Order Stage WhatsApp Notification)
const handleSendOrderWhatsApp = async (req: express.Request, res: express.Response) => {
  try {
    const { stage, metadata } = req.body || {};
    const result = await sendOrderStageWhatsAppNotification(
      (operationsService as any).db,
      stage || 'Shipped',
      req.params.orderId,
      metadata
    );
    return res.json({ success: result.success, ...result });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error?.message || "Failed to send WhatsApp message" });
  }
};
app.post("/api/operations/orders/:orderId/send-whatsapp", handleSendOrderWhatsApp);
app.post("/api/v1/operations/orders/:orderId/send-whatsapp", handleSendOrderWhatsApp);

// 13. POST /api/operations/shipments/:shipmentId/delivery & /api/v1/...
const handleRecordDelivery = async (req: express.Request, res: express.Response) => {
  try {
    const { deliveryDate, deliveryTime, recipientName, remarks, proofOfDeliveryUrl, recordedBy } = req.body || {};
    if (!recipientName) {
      return res.status(400).json({ error: "recipientName is required" });
    }
    const delivery = await operationsService.recordDelivery(
      req.params.shipmentId,
      { deliveryDate, deliveryTime, recipientName, remarks, proofOfDeliveryUrl },
      recordedBy,
      getIdempotencyKey(req)
    );
    return res.json({ success: true, delivery });
  } catch (error: any) {
    return res.status(400).json({ error: error?.message || "Failed to record delivery" });
  }
};
app.post("/api/operations/shipments/:shipmentId/delivery", handleRecordDelivery);
app.post("/api/v1/operations/shipments/:shipmentId/delivery", handleRecordDelivery);
app.post("/api/operations/orders/:orderId/delivery", handleRecordDelivery);
app.post("/api/v1/operations/orders/:orderId/delivery", handleRecordDelivery);

// 14. POST /api/operations/orders/:orderId/returns & /api/v1/...
const handleCreateReturn = async (req: express.Request, res: express.Response) => {
  try {
    const { items, reason, notes, requestedBy } = req.body || {};
    const returnRecord = await operationsService.createReturn(
      req.params.orderId,
      { items, reason, notes },
      requestedBy,
      getIdempotencyKey(req)
    );
    return res.json({ success: true, returnRecord });
  } catch (error: any) {
    return res.status(400).json({ error: error?.message || "Failed to create return request" });
  }
};
app.post("/api/operations/orders/:orderId/returns", handleCreateReturn);
app.post("/api/v1/operations/orders/:orderId/returns", handleCreateReturn);

// 15. POST /api/operations/returns/:returnId/reverse-shipment & /api/v1/...
const handleCreateReverseShipment = async (req: express.Request, res: express.Response) => {
  try {
    const { trackingNumber, courierAgency, shippedDate, expectedArrivalDate, remarks, createdBy } = req.body || {};
    if (!trackingNumber || !courierAgency) {
      return res.status(400).json({ error: "trackingNumber and courierAgency are required" });
    }
    const returnRecord = await operationsService.createReverseShipment(
      req.params.returnId,
      { trackingNumber, courierAgency, shippedDate, expectedArrivalDate, remarks },
      createdBy,
      getIdempotencyKey(req)
    );
    return res.json({ success: true, returnRecord });
  } catch (error: any) {
    return res.status(400).json({ error: error?.message || "Failed to create reverse shipment" });
  }
};
app.post("/api/operations/returns/:returnId/reverse-shipment", handleCreateReverseShipment);
app.post("/api/v1/operations/returns/:returnId/reverse-shipment", handleCreateReverseShipment);

// 16. POST /api/operations/returns/:returnId/received & /api/v1/...
const handleConfirmReturnReceived = async (req: express.Request, res: express.Response) => {
  try {
    const { receivedBy } = req.body || {};
    const returnRecord = await operationsService.confirmReturnReceived(req.params.returnId, receivedBy, getIdempotencyKey(req));
    return res.json({ success: true, returnRecord });
  } catch (error: any) {
    return res.status(400).json({ error: error?.message || "Failed to confirm return received" });
  }
};
app.post("/api/operations/returns/:returnId/received", handleConfirmReturnReceived);
app.post("/api/v1/operations/returns/:returnId/received", handleConfirmReturnReceived);

// 17. POST /api/operations/returns/:returnId/resolve & /api/v1/...
const handleResolveReturn = async (req: express.Request, res: express.Response) => {
  try {
    const { resolution, notes, resolvedBy } = req.body || {};
    if (!resolution || !['REFUND', 'REPLACEMENT', 'REJECTED'].includes(resolution)) {
      return res.status(400).json({ error: "valid resolution ('REFUND', 'REPLACEMENT', 'REJECTED') is required" });
    }
    const returnRecord = await operationsService.resolveReturn(req.params.returnId, resolution, notes, resolvedBy, getIdempotencyKey(req));
    return res.json({ success: true, returnRecord });
  } catch (error: any) {
    return res.status(400).json({ error: error?.message || "Failed to resolve return" });
  }
};
app.post("/api/operations/returns/:returnId/resolve", handleResolveReturn);
app.post("/api/v1/operations/returns/:returnId/resolve", handleResolveReturn);



// 20. CATEGORY MASTER API ENDPOINTS (GET, POST, PUT, DELETE) -> violeafydb database
const CATEGORY_ID_REGEX = /^CAT-[0-9]{4,}$/;
const allocateServerCategoryId = async (): Promise<string> => {
  const existingCategories = await getCollectionDocs("product_categories");
  let highest = 1000;
  const used = new Set<string>();
  for (const c of existingCategories) {
    const raw = String(c?.categoryId || '').trim().toUpperCase();
    if (CATEGORY_ID_REGEX.test(raw)) {
      used.add(raw);
      const n = Number.parseInt(raw.slice(4), 10);
      if (Number.isFinite(n) && n > highest) highest = n;
    }
  }
  if (adminDb) {
    const seqRef = adminDb.collection("category_id_sequences").doc("global");
    return adminDb.runTransaction(async (tx) => {
      const snap = await tx.get(seqRef);
      const stored = snap.exists ? Number(snap.data()?.currentNumber ?? 0) : 0;
      let candidate = Math.max(highest, stored, 1000) + 1;
      while (used.has(`CAT-${String(candidate).padStart(4, '0')}`)) {
        candidate += 1;
      }
      const nextCatId = `CAT-${String(candidate).padStart(4, '0')}`;
      tx.set(
        seqRef,
        {
          currentNumber: candidate,
          lastAllocatedCategoryId: nextCatId,
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      );
      return nextCatId;
    });
  }
  return `CAT-${String(highest + 1).padStart(4, '0')}`;
};

app.post("/api/admin/categories/allocate-id", async (_req, res) => {
  try {
    const categoryId = await allocateServerCategoryId();
    return res.json({ success: true, categoryId });
  } catch (error: any) {
    return res.status(500).json({ error: error?.message || "Failed to allocate category ID" });
  }
});

const handleGetCategories = async (req: express.Request, res: express.Response) => {
  try {
    const categories = await getCollectionDocs("product_categories");
    return res.json({ success: true, count: categories.length, docs: categories, categories });
  } catch (error: any) {
    return res.status(500).json({ error: error?.message || "Failed to fetch categories" });
  }
};
app.get("/api/categories", handleGetCategories);
app.get("/api/v1/categories", handleGetCategories);

const handleCreateOrUpdateCategory = async (req: express.Request, res: express.Response) => {
  try {
    const { id, categoryId, name, description, imageUrl, storagePath } = req.body || {};
    if (!name || typeof name !== 'string') {
      return res.status(400).json({ error: "Category name is required" });
    }
    const existingCategories = await getCollectionDocs("product_categories");
    const existing = id ? existingCategories.find((c) => String(c.id) === String(id)) : null;
    const catId = id || `cat_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
    const resolvedCategoryId =
      existing?.categoryId ||
      (categoryId && CATEGORY_ID_REGEX.test(String(categoryId).trim().toUpperCase())
        ? String(categoryId).trim().toUpperCase()
        : await allocateServerCategoryId());
    const categoryDoc = {
      ...(existing || {}),
      id: catId,
      categoryId: resolvedCategoryId,
      name: name.trim(),
      description: description || '',
      imageUrl: imageUrl || '',
      storagePath: storagePath || '',
      updatedAt: new Date().toISOString(),
      ...(id ? {} : { createdAt: new Date().toISOString() })
    };
    await saveCollectionDoc("product_categories", categoryDoc);
    return res.json({ success: true, doc: categoryDoc, category: categoryDoc });
  } catch (error: any) {
    return res.status(400).json({ error: error?.message || "Failed to save category" });
  }
};
app.post("/api/categories", handleCreateOrUpdateCategory);
app.post("/api/v1/categories", handleCreateOrUpdateCategory);

const handleUpdateCategoryById = async (req: express.Request, res: express.Response) => {
  try {
    const catId = req.params.id;
    const { name } = req.body || {};
    const existingCategories = await getCollectionDocs("product_categories");
    const existing = existingCategories.find((c) => String(c.id) === String(catId));
    const resolvedCategoryId = existing?.categoryId || (await allocateServerCategoryId());
    
    const categoryDoc = {
      ...(existing || {}),
      ...req.body,
      id: catId,
      categoryId: resolvedCategoryId,
      name: name ? name.trim() : existing?.name || '',
      updatedAt: new Date().toISOString(),
    };
    await saveCollectionDoc("product_categories", categoryDoc);
    return res.json({ success: true, doc: categoryDoc, category: categoryDoc });
  } catch (error: any) {
    return res.status(400).json({ error: error?.message || "Failed to update category" });
  }
};
app.put("/api/categories/:id", handleUpdateCategoryById);
app.put("/api/v1/categories/:id", handleUpdateCategoryById);

const handleDeleteCategoryById = async (req: express.Request, res: express.Response) => {
  try {
    const catId = req.params.id;
    await deleteCollectionDoc("product_categories", catId);
    return res.json({ success: true, message: `Category '${catId}' deleted successfully` });
  } catch (error: any) {
    return res.status(500).json({ error: error?.message || "Failed to delete category" });
  }
};
app.delete("/api/categories/:id", handleDeleteCategoryById);
app.delete("/api/v1/categories/:id", handleDeleteCategoryById);

const handleUploadCategoryPicture = async (req: express.Request, res: express.Response) => {
  try {
    const catId = req.params.id || req.body?.id || req.body?.categoryName;
    const file = req.file;
    const { imageUrl, categoryName } = req.body || {};

    const existingCategories = await getCollectionDocs("product_categories");
    let existing = existingCategories.find((c) => String(c.id) === String(catId) || c.name?.toLowerCase() === String(catId).toLowerCase() || c.name?.toLowerCase() === (categoryName || '').toLowerCase());

    let finalImageUrl = imageUrl || existing?.imageUrl || '';
    let storagePath = existing?.storagePath || `categories/${catId || 'default'}/main.jpg`;

    if (file && adminStorage) {
      try {
        const bucket = adminStorage.bucket();
        const fileRef = bucket.file(storagePath);
        await fileRef.save(file.buffer, {
          metadata: { contentType: file.mimetype || 'image/jpeg' }
        });
        await fileRef.makePublic().catch(() => {});
        finalImageUrl = `https://storage.googleapis.com/${bucket.name}/${storagePath}`;
      } catch (storageErr) {
        console.warn("[VIO-STORAGE] Storage save failed, falling back to base64 data URL", storageErr);
        const base64 = file.buffer.toString('base64');
        finalImageUrl = `data:${file.mimetype || 'image/jpeg'};base64,${base64}`;
      }
    } else if (file) {
      const base64 = file.buffer.toString('base64');
      finalImageUrl = `data:${file.mimetype || 'image/jpeg'};base64,${base64}`;
    }

    const docId = existing?.id || (catId && !catId.includes(' ') ? catId : `cat_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`);
    const categoryDoc = {
      ...(existing || {}),
      id: docId,
      name: existing?.name || categoryName || catId || 'New Category',
      imageUrl: finalImageUrl,
      storagePath,
      updatedAt: new Date().toISOString(),
    };

    await saveCollectionDoc("product_categories", categoryDoc);
    return res.json({ success: true, doc: categoryDoc, category: categoryDoc });
  } catch (error: any) {
    return res.status(400).json({ error: error?.message || "Failed to upload category picture" });
  }
};
app.post("/api/categories/:id/picture", upload.single("image"), handleUploadCategoryPicture);
app.post("/api/v1/categories/:id/picture", upload.single("image"), handleUploadCategoryPicture);
app.post("/api/categories/picture", upload.single("image"), handleUploadCategoryPicture);

// 21. BRAND MASTERS API ENDPOINTS (GET, POST, PUT, DELETE, PICTURE) -> violeafydb product_brands
const BRAND_ID_REGEX = /^BRD-[0-9]{4,}$/;
const allocateServerBrandId = async (): Promise<string> => {
  const existingBrands = await getCollectionDocs("product_brands");
  let highest = 1000;
  const used = new Set<string>();
  for (const b of existingBrands) {
    const raw = String(b?.brandId || '').trim().toUpperCase();
    if (BRAND_ID_REGEX.test(raw)) {
      used.add(raw);
      const n = Number.parseInt(raw.slice(4), 10);
      if (Number.isFinite(n) && n > highest) highest = n;
    }
  }
  if (adminDb) {
    const seqRef = adminDb.collection("brand_id_sequences").doc("global");
    return adminDb.runTransaction(async (tx) => {
      const snap = await tx.get(seqRef);
      const stored = snap.exists ? Number(snap.data()?.currentNumber ?? 0) : 0;
      let candidate = Math.max(highest, stored, 1000) + 1;
      while (used.has(`BRD-${String(candidate).padStart(4, '0')}`)) {
        candidate += 1;
      }
      const nextBid = `BRD-${String(candidate).padStart(4, '0')}`;
      tx.set(
        seqRef,
        {
          currentNumber: candidate,
          lastAllocatedBrandId: nextBid,
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      );
      return nextBid;
    });
  }
  return `BRD-${String(highest + 1).padStart(4, '0')}`;
};

app.post("/api/admin/brands/allocate-id", async (_req, res) => {
  try {
    const brandId = await allocateServerBrandId();
    return res.json({ success: true, brandId });
  } catch (error: any) {
    return res.status(500).json({ error: error?.message || "Failed to allocate brand ID" });
  }
});

const handleGetBrands = async (req: express.Request, res: express.Response) => {
  try {
    const brands = await getCollectionDocs("product_brands");
    return res.json({ success: true, count: brands.length, docs: brands, brands });
  } catch (error: any) {
    return res.status(500).json({ error: error?.message || "Failed to fetch brands" });
  }
};
app.get("/api/brands", handleGetBrands);
app.get("/api/v1/brands", handleGetBrands);

const handleCreateOrUpdateBrand = async (req: express.Request, res: express.Response) => {
  try {
    const { id, brandId: incomingBid, name, owner, description, imageUrl, storagePath } = req.body || {};
    if (!name || typeof name !== 'string') {
      return res.status(400).json({ error: "Brand name is required" });
    }
    const existingBrands = await getCollectionDocs("product_brands");
    const existing = id ? existingBrands.find((b) => String(b.id) === String(id)) : null;
    const docId = id || `brand_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
    const resolvedBrandId =
      existing?.brandId ||
      (incomingBid && BRAND_ID_REGEX.test(String(incomingBid).trim().toUpperCase())
        ? String(incomingBid).trim().toUpperCase()
        : await allocateServerBrandId());
    const brandDoc = {
      ...(existing || {}),
      id: docId,
      brandId: resolvedBrandId,
      name: name.trim(),
      owner: (owner || 'Generic Owner').trim(),
      description: description || '',
      imageUrl: imageUrl || '',
      storagePath: storagePath || '',
      updatedAt: new Date().toISOString(),
      ...(id ? {} : { createdAt: new Date().toISOString() })
    };
    await saveCollectionDoc("product_brands", brandDoc);
    return res.json({ success: true, doc: brandDoc, brand: brandDoc });
  } catch (error: any) {
    return res.status(400).json({ error: error?.message || "Failed to save brand" });
  }
};
app.post("/api/brands", handleCreateOrUpdateBrand);
app.post("/api/v1/brands", handleCreateOrUpdateBrand);

const handleUpdateBrandById = async (req: express.Request, res: express.Response) => {
  try {
    const docId = req.params.id;
    const { name, owner } = req.body || {};
    const existingBrands = await getCollectionDocs("product_brands");
    const existing = existingBrands.find((b) => String(b.id) === String(docId));
    const resolvedBrandId = existing?.brandId || (await allocateServerBrandId());

    const brandDoc = {
      ...(existing || {}),
      ...req.body,
      id: docId,
      brandId: resolvedBrandId,
      name: name ? name.trim() : existing?.name || '',
      owner: owner ? owner.trim() : existing?.owner || 'Generic Owner',
      updatedAt: new Date().toISOString(),
    };
    await saveCollectionDoc("product_brands", brandDoc);
    return res.json({ success: true, doc: brandDoc, brand: brandDoc });
  } catch (error: any) {
    return res.status(400).json({ error: error?.message || "Failed to update brand" });
  }
};
app.put("/api/brands/:id", handleUpdateBrandById);
app.put("/api/v1/brands/:id", handleUpdateBrandById);

const handleDeleteBrandById = async (req: express.Request, res: express.Response) => {
  try {
    const brandId = req.params.id;
    await deleteCollectionDoc("product_brands", brandId);
    return res.json({ success: true, message: `Brand '${brandId}' deleted successfully` });
  } catch (error: any) {
    return res.status(500).json({ error: error?.message || "Failed to delete brand" });
  }
};
app.delete("/api/brands/:id", handleDeleteBrandById);
app.delete("/api/v1/brands/:id", handleDeleteBrandById);

const handleUploadBrandPicture = async (req: express.Request, res: express.Response) => {
  try {
    const brandId = req.params.id || req.body?.id || req.body?.brandName;
    const file = req.file;
    const { imageUrl, brandName, owner } = req.body || {};

    const existingBrands = await getCollectionDocs("product_brands");
    let existing = existingBrands.find((b) => String(b.id) === String(brandId) || b.name?.toLowerCase() === String(brandId).toLowerCase() || b.name?.toLowerCase() === (brandName || '').toLowerCase());

    let finalImageUrl = imageUrl || existing?.imageUrl || '';
    let storagePath = existing?.storagePath || `brands/${brandId || 'default'}/main.jpg`;

    if (file && adminStorage) {
      try {
        const bucket = adminStorage.bucket();
        const fileRef = bucket.file(storagePath);
        await fileRef.save(file.buffer, {
          metadata: { contentType: file.mimetype || 'image/jpeg' }
        });
        await fileRef.makePublic().catch(() => {});
        finalImageUrl = `https://storage.googleapis.com/${bucket.name}/${storagePath}`;
      } catch (storageErr) {
        console.warn("[VIO-STORAGE] Storage save failed, falling back to base64 data URL", storageErr);
        const base64 = file.buffer.toString('base64');
        finalImageUrl = `data:${file.mimetype || 'image/jpeg'};base64,${base64}`;
      }
    } else if (file) {
      const base64 = file.buffer.toString('base64');
      finalImageUrl = `data:${file.mimetype || 'image/jpeg'};base64,${base64}`;
    }

    const docId = existing?.id || (brandId && !brandId.includes(' ') ? brandId : `brand_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`);
    const brandDoc = {
      ...(existing || {}),
      id: docId,
      name: existing?.name || brandName || brandId || 'New Brand',
      owner: existing?.owner || owner || 'Generic Owner',
      imageUrl: finalImageUrl,
      storagePath,
      updatedAt: new Date().toISOString(),
    };

    await saveCollectionDoc("product_brands", brandDoc);
    return res.json({ success: true, doc: brandDoc, brand: brandDoc });
  } catch (error: any) {
    return res.status(400).json({ error: error?.message || "Failed to upload brand picture" });
  }
};
app.post("/api/brands/:id/picture", upload.single("image"), handleUploadBrandPicture);
app.post("/api/v1/brands/:id/picture", upload.single("image"), handleUploadBrandPicture);
app.post("/api/brands/picture", upload.single("image"), handleUploadBrandPicture);

// 22. BRAND OWNER MASTERS API ENDPOINTS (GET, POST, PUT, DELETE, PICTURE) -> violeafydb product_brand_owners
const handleGetBrandOwners = async (req: express.Request, res: express.Response) => {
  try {
    const owners = await getCollectionDocs("product_brand_owners");
    return res.json({ success: true, count: owners.length, docs: owners, owners, brandOwners: owners });
  } catch (error: any) {
    return res.status(500).json({ error: error?.message || "Failed to fetch brand owners" });
  }
};
app.get("/api/brand-owners", handleGetBrandOwners);
app.get("/api/v1/brand-owners", handleGetBrandOwners);

const handleCreateOrUpdateBrandOwner = async (req: express.Request, res: express.Response) => {
  try {
    const { id, name, contactPerson, contactEmail, contactPhone, description, imageUrl, storagePath } = req.body || {};
    if (!name || typeof name !== 'string') {
      return res.status(400).json({ error: "Brand owner name is required" });
    }
    const ownerId = id || `owner_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
    const ownerDoc = {
      id: ownerId,
      name: name.trim(),
      contactPerson: contactPerson || '',
      contactEmail: contactEmail || '',
      contactPhone: contactPhone || '',
      description: description || '',
      imageUrl: imageUrl || '',
      storagePath: storagePath || '',
      updatedAt: new Date().toISOString(),
      ...(id ? {} : { createdAt: new Date().toISOString() })
    };
    await saveCollectionDoc("product_brand_owners", ownerDoc);
    return res.json({ success: true, doc: ownerDoc, owner: ownerDoc, brandOwner: ownerDoc });
  } catch (error: any) {
    return res.status(400).json({ error: error?.message || "Failed to save brand owner" });
  }
};
app.post("/api/brand-owners", handleCreateOrUpdateBrandOwner);
app.post("/api/v1/brand-owners", handleCreateOrUpdateBrandOwner);

const handleUpdateBrandOwnerById = async (req: express.Request, res: express.Response) => {
  try {
    const ownerId = req.params.id;
    const { name } = req.body || {};
    const existingOwners = await getCollectionDocs("product_brand_owners");
    const existing = existingOwners.find((o) => String(o.id) === String(ownerId));

    const ownerDoc = {
      ...(existing || {}),
      ...req.body,
      id: ownerId,
      name: name ? name.trim() : existing?.name || '',
      updatedAt: new Date().toISOString(),
    };
    await saveCollectionDoc("product_brand_owners", ownerDoc);
    return res.json({ success: true, doc: ownerDoc, owner: ownerDoc, brandOwner: ownerDoc });
  } catch (error: any) {
    return res.status(400).json({ error: error?.message || "Failed to update brand owner" });
  }
};
app.put("/api/brand-owners/:id", handleUpdateBrandOwnerById);
app.put("/api/v1/brand-owners/:id", handleUpdateBrandOwnerById);

const handleDeleteBrandOwnerById = async (req: express.Request, res: express.Response) => {
  try {
    const ownerId = req.params.id;
    await deleteCollectionDoc("product_brand_owners", ownerId);
    return res.json({ success: true, message: `Brand owner '${ownerId}' deleted successfully` });
  } catch (error: any) {
    return res.status(500).json({ error: error?.message || "Failed to delete brand owner" });
  }
};
app.delete("/api/brand-owners/:id", handleDeleteBrandOwnerById);
app.delete("/api/v1/brand-owners/:id", handleDeleteBrandOwnerById);

const handleUploadBrandOwnerPicture = async (req: express.Request, res: express.Response) => {
  try {
    const ownerId = req.params.id || req.body?.id || req.body?.ownerName;
    const file = req.file;
    const { imageUrl, ownerName } = req.body || {};

    const existingOwners = await getCollectionDocs("product_brand_owners");
    let existing = existingOwners.find((o) => String(o.id) === String(ownerId) || o.name?.toLowerCase() === String(ownerId).toLowerCase() || o.name?.toLowerCase() === (ownerName || '').toLowerCase());

    let finalImageUrl = imageUrl || existing?.imageUrl || '';
    let storagePath = existing?.storagePath || `brand_owners/${ownerId || 'default'}/main.jpg`;

    if (file && adminStorage) {
      try {
        const bucket = adminStorage.bucket();
        const fileRef = bucket.file(storagePath);
        await fileRef.save(file.buffer, {
          metadata: { contentType: file.mimetype || 'image/jpeg' }
        });
        await fileRef.makePublic().catch(() => {});
        finalImageUrl = `https://storage.googleapis.com/${bucket.name}/${storagePath}`;
      } catch (storageErr) {
        console.warn("[VIO-STORAGE] Storage save failed, falling back to base64 data URL", storageErr);
        const base64 = file.buffer.toString('base64');
        finalImageUrl = `data:${file.mimetype || 'image/jpeg'};base64,${base64}`;
      }
    } else if (file) {
      const base64 = file.buffer.toString('base64');
      finalImageUrl = `data:${file.mimetype || 'image/jpeg'};base64,${base64}`;
    }

    const docId = existing?.id || (ownerId && !ownerId.includes(' ') ? ownerId : `owner_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`);
    const ownerDoc = {
      ...(existing || {}),
      id: docId,
      name: existing?.name || ownerName || ownerId || 'New Brand Owner',
      imageUrl: finalImageUrl,
      storagePath,
      updatedAt: new Date().toISOString(),
    };

    await saveCollectionDoc("product_brand_owners", ownerDoc);
    return res.json({ success: true, doc: ownerDoc, owner: ownerDoc, brandOwner: ownerDoc });
  } catch (error: any) {
    return res.status(400).json({ error: error?.message || "Failed to upload brand owner picture" });
  }
};
app.post("/api/brand-owners/:id/picture", upload.single("image"), handleUploadBrandOwnerPicture);
app.post("/api/v1/brand-owners/:id/picture", upload.single("image"), handleUploadBrandOwnerPicture);
app.post("/api/brand-owners/picture", upload.single("image"), handleUploadBrandOwnerPicture);

// Unit Master API Endpoints
const DEFAULT_SERVER_UNITS = [
  { id: 'unit_bag', desc: 'BAG', uqc: 'BAG' },
  { id: 'unit_bdl', desc: 'Bundles', uqc: 'BDL' },
  { id: 'unit_bal', desc: 'Bale', uqc: 'BAL' },
  { id: 'unit_bkl', desc: 'Buckles', uqc: 'BKL' },
  { id: 'unit_box', desc: 'Box', uqc: 'BOX' },
  { id: 'unit_btl', desc: 'Bottles', uqc: 'BTL' },
  { id: 'unit_bun', desc: 'Bunches', uqc: 'BUN' },
  { id: 'unit_can', desc: 'Cans', uqc: 'CAN' },
  { id: 'unit_ctn', desc: 'Cartons', uqc: 'CTN' },
  { id: 'unit_doz', desc: 'Dozen', uqc: 'DOZ' },
  { id: 'unit_drm', desc: 'Drum', uqc: 'DRM' },
  { id: 'unit_grs', desc: 'Gross', uqc: 'GRS' },
  { id: 'unit_nos', desc: 'Numbers', uqc: 'NOS' },
  { id: 'unit_pac', desc: 'Packs', uqc: 'PAC' },
  { id: 'unit_pcs', desc: 'Pieces', uqc: 'PCS' },
  { id: 'unit_prs', desc: 'Pairs', uqc: 'PRS' },
  { id: 'unit_rol', desc: 'Rolls', uqc: 'ROL' },
  { id: 'unit_set', desc: 'Sets', uqc: 'SET' },
  { id: 'unit_tbs', desc: 'Tablets', uqc: 'TBS' }
];

const handleGetUnits = async (req: express.Request, res: express.Response) => {
  try {
    let units = await getCollectionDocs("product_units");
    if (!units || units.length === 0) {
      for (const u of DEFAULT_SERVER_UNITS) {
        await saveCollectionDoc("product_units", {
          ...u,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        });
      }
      units = await getCollectionDocs("product_units");
    }
    return res.json({ success: true, units, docs: units });
  } catch (error: any) {
    return res.status(500).json({ error: error?.message || "Failed to fetch units" });
  }
};
app.get("/api/units", handleGetUnits);
app.get("/api/v1/units", handleGetUnits);

const handleCreateOrUpdateUnit = async (req: express.Request, res: express.Response) => {
  try {
    const { id, desc, uqc } = req.body || {};
    const cleanDesc = (desc || '').trim();
    const cleanUqc = (uqc || '').trim().toUpperCase();

    if (!cleanDesc || !cleanUqc) {
      return res.status(400).json({ error: "Both Desc and UQC fields are mandatory." });
    }

    const existingUnits = await getCollectionDocs("product_units");
    const duplicate = existingUnits.find(u => String(u.id) !== String(id) && String(u.uqc).toUpperCase() === cleanUqc);
    if (duplicate) {
      return res.status(400).json({ error: `UQC must be unique. '${cleanUqc}' is already in use.` });
    }

    const unitId = id || `unit_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
    const unitDoc = {
      id: unitId,
      desc: cleanDesc,
      uqc: cleanUqc,
      updatedAt: new Date().toISOString(),
      ...(id ? {} : { createdAt: new Date().toISOString() })
    };
    await saveCollectionDoc("product_units", unitDoc);
    return res.json({ success: true, doc: unitDoc, unit: unitDoc });
  } catch (error: any) {
    return res.status(400).json({ error: error?.message || "Failed to save unit" });
  }
};
app.post("/api/units", handleCreateOrUpdateUnit);
app.post("/api/v1/units", handleCreateOrUpdateUnit);

const handleUpdateUnitById = async (req: express.Request, res: express.Response) => {
  try {
    const unitId = req.params.id;
    const { desc, uqc } = req.body || {};
    const cleanDesc = (desc || '').trim();
    const cleanUqc = (uqc || '').trim().toUpperCase();

    if (!cleanDesc || !cleanUqc) {
      return res.status(400).json({ error: "Both Desc and UQC fields are mandatory." });
    }

    const existingUnits = await getCollectionDocs("product_units");
    const duplicate = existingUnits.find(u => String(u.id) !== String(unitId) && String(u.uqc).toUpperCase() === cleanUqc);
    if (duplicate) {
      return res.status(400).json({ error: `UQC must be unique. '${cleanUqc}' is already in use by another unit.` });
    }

    const existing = existingUnits.find((u) => String(u.id) === String(unitId));
    const unitDoc = {
      ...(existing || {}),
      id: unitId,
      desc: cleanDesc,
      uqc: cleanUqc,
      updatedAt: new Date().toISOString(),
    };
    await saveCollectionDoc("product_units", unitDoc);
    return res.json({ success: true, doc: unitDoc, unit: unitDoc });
  } catch (error: any) {
    return res.status(400).json({ error: error?.message || "Failed to update unit" });
  }
};
app.put("/api/units/:id", handleUpdateUnitById);
app.put("/api/v1/units/:id", handleUpdateUnitById);

const handleDeleteUnitById = async (req: express.Request, res: express.Response) => {
  try {
    const unitId = req.params.id;
    await deleteCollectionDoc("product_units", unitId);
    return res.json({ success: true, message: `Unit '${unitId}' deleted successfully` });
  } catch (error: any) {
    return res.status(500).json({ error: error?.message || "Failed to delete unit" });
  }
};
app.delete("/api/units/:id", handleDeleteUnitById);
app.delete("/api/v1/units/:id", handleDeleteUnitById);

// GENERIC DATABASE PROXY ROUTE (Supports BaseRepository proxy fallbacks)
app.get("/api/db/:collection", async (req, res) => {
  try {
    if (protectedOperationCollections.has(String(req.params.collection).toLowerCase())) return res.status(403).json({ error: 'Operational records must be accessed through the order operations API.' });
    const docs = await getCollectionDocs(req.params.collection);
    return res.json({ success: true, docs });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message });
  }
});

app.get("/api/db/:collection/:id", async (req, res) => {
  try {
    if (protectedOperationCollections.has(String(req.params.collection).toLowerCase())) return res.status(403).json({ error: 'Operational records must be accessed through the order operations API.' });
    const docs = await getCollectionDocs(req.params.collection);
    const doc = docs.find((d) => String(d.id) === String(req.params.id));
    if (!doc) return res.status(404).json({ error: "Document not found" });
    return res.json({ success: true, doc });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message });
  }
});

app.post("/api/db/:collection", async (req, res) => {
  try {
    const colName = String(req.params.collection);
    if (protectedOperationCollections.has(colName.toLowerCase())) return res.status(403).json({ error: 'Operational records must be accessed through the order operations API.' });
    let docBody = { ...(req.body || {}) };
    if (colName === 'products' && adminDb) {
      const prodId = String(docBody.id || docBody._id || '');
      const existingSnap = prodId ? await adminDb.collection('products').doc(prodId).get() : null;
      if (existingSnap && existingSnap.exists) {
        const immutability = enforceSkuImmutabilityOnUpdate(existingSnap.data() as any, docBody, true);
        if (!immutability.allowed) {
          return res.status(400).json({ error: immutability.error });
        }
        docBody = immutability.sanitizedPatch;
      } else if (!isValidEightDigitNumericSku(docBody.sku)) {
        docBody.sku = await allocateUniqueEightDigitSku(adminDb);
      }
    }
    await saveCollectionDoc(colName, docBody);
    return res.json({ success: true, sku: docBody.sku });
  } catch (err: any) {
    return res.status(400).json({ error: err?.message });
  }
});

app.delete("/api/db/:collection/:id", async (req, res) => {
  try {
    if (protectedOperationCollections.has(String(req.params.collection).toLowerCase())) return res.status(403).json({ error: 'Operational records must be accessed through the order operations API.' });
    await deleteCollectionDoc(req.params.collection, req.params.id);
    return res.json({ success: true });
  } catch (err: any) {
    return res.status(400).json({ error: err?.message });
  }
});

app.all("/api/*", (req, res) => {
  res.status(404).json({ error: `API endpoint ${req.originalUrl} not found` });
});

async function startServer() {
  const isProduction =
    process.env.NODE_ENV === "production" ||
    Boolean(process.env.K_SERVICE) ||
    Boolean(process.argv[1]?.includes("dist"));

  if (!isProduction) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "custom"
    });
    app.use(vite.middlewares);
    app.use("*", async (req, res, next) => {
      if (req.originalUrl.startsWith("/api")) return next();
      const url = req.originalUrl;
      try {
        let template = fs.readFileSync(path.join(process.cwd(), "index.html"), "utf-8");
        template = await vite.transformIndexHtml(url, template);
        res.status(200).set({ "Content-Type": "text/html" }).end(template);
      } catch (error: any) {
        vite.ssrFixStacktrace(error);
        next(error);
      }
    });
  } else {
    const staticPath = path.resolve(process.cwd(), "dist");
    app.use(express.static(staticPath));
    app.get("*", (req, res) => {
      if (req.originalUrl.startsWith("/api")) return res.status(404).json({ error: `API endpoint ${req.originalUrl} not found` });
      res.sendFile(path.join(staticPath, "index.html"));
    });
  }

  const HOST = "0.0.0.0";
  app.listen(PORT, HOST, () => {
    console.log(`[SERVER] Running on http://${HOST}:${PORT} (production=${isProduction})`);
    // Run database seeding non-blockingly after listening on port
    void ensureDefaultCommissionRules().catch((err) => console.warn("[COMMISSION] Seeding rules warning:", err));
    void ensureDefaultPartnerLevels().catch((err) => console.warn("[COMMISSION] Seeding levels warning:", err));
  });
}

startServer().catch((error) => console.error("Failed to start server:", error));
