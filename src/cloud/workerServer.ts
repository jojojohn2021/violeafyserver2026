import express from 'express';
import { adminDb } from '../../firebase-admin';
import {
  processDueWhatsAppCampaigns,
  reconcileCampaignCounters,
  recoverStalePreparingCampaigns,
  WHATSAPP_TASK_OUTBOX_COLLECTION,
} from '../services/whatsappMarketingService';
import { requireInternalIamCaller } from './internalAuth';

/**
 * Isolated Private Cloud Run Entrypoint: `violeafy-whatsapp-worker`
 * Invoked exclusively via Cloud Scheduler and Cloud Tasks with OIDC/IAM auth.
 * Supports scale-to-zero (`minInstances: 0`).
 */
export function createWhatsAppWorkerApp() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  app.get('/healthz', (_req, res) => {
    res.status(200).json({ ok: true, service: 'violeafy-whatsapp-worker' });
  });

  app.post('/internal/whatsapp/scheduler/tick', requireInternalIamCaller, async (_req, res) => {
    try {
      const summary = await processDueWhatsAppCampaigns({ db: adminDb });
      return res.status(200).json({ success: true, ...summary });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message || 'Worker tick failed' });
    }
  });

  app.post('/internal/whatsapp/campaign/activate', requireInternalIamCaller, async (req, res) => {
    try {
      const campaignId = String(req.body?.campaignId || '').trim();
      const summary = await processDueWhatsAppCampaigns({ db: adminDb });
      if (campaignId) {
        await adminDb
          .collection(WHATSAPP_TASK_OUTBOX_COLLECTION)
          .doc(`activate_${campaignId}`)
          .set({ state: 'completed', updatedAt: new Date().toISOString() }, { merge: true });
      }
      return res.status(200).json({ success: true, campaignId, ...summary });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message || 'Activation failed' });
    }
  });

  app.post('/internal/whatsapp/recipient/dispatch', requireInternalIamCaller, async (_req, res) => {
    try {
      const summary = await processDueWhatsAppCampaigns({ db: adminDb });
      return res.status(200).json({ success: true, ...summary });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message || 'Dispatch failed' });
    }
  });

  app.post('/internal/whatsapp/reconcile', requireInternalIamCaller, async (req, res) => {
    try {
      const campaignId = String(req.body?.campaignId || '').trim();
      const recovered = await recoverStalePreparingCampaigns(adminDb);
      const campaign = campaignId ? await reconcileCampaignCounters(adminDb, campaignId) : null;
      return res.status(200).json({ success: true, recoveredStalePreparing: recovered, campaign });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message || 'Reconciliation failed' });
    }
  });

  app.post('/internal/whatsapp/maintenance', requireInternalIamCaller, async (_req, res) => {
    try {
      const recovered = await recoverStalePreparingCampaigns(adminDb);
      return res.status(200).json({ success: true, recoveredStalePreparing: recovered });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message || 'Maintenance failed' });
    }
  });

  return app;
}

if (process.argv[1]?.endsWith('workerServer.ts') || process.argv[1]?.endsWith('workerServer.cjs')) {
  const port = Number(process.env.PORT || 8080);
  const app = createWhatsAppWorkerApp();
  app.listen(port, () => {
    console.log(`[violeafy-whatsapp-worker] listening on port ${port}`);
  });
}
