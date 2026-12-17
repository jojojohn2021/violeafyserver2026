import express from 'express';
import { adminDb } from '../../firebase-admin';
import { processMetaWebhookPayload } from '../services/whatsappMarketingService';
import { requireInternalIamCaller } from './internalAuth';

/**
 * Isolated Private Cloud Run Entrypoint: `violeafy-whatsapp-events`
 * Receives Pub/Sub push deliveries for validated Meta webhook events and
 * updates Firestore delivery milestones + inbound STOP suppressions idempotently.
 */
export function createWhatsAppEventsApp() {
  const app = express();
  app.use(express.json({ limit: '2mb' }));

  app.get('/healthz', (_req, res) => {
    res.status(200).json({ ok: true, service: 'violeafy-whatsapp-events' });
  });

  app.post('/internal/whatsapp/events/process', requireInternalIamCaller, async (req, res) => {
    try {
      let payload = req.body;
      // Decode standard Cloud Pub/Sub push envelope if present
      if (payload?.message?.data && typeof payload.message.data === 'string') {
        const decoded = Buffer.from(payload.message.data, 'base64').toString('utf8');
        payload = JSON.parse(decoded);
      }
      const result = await processMetaWebhookPayload(adminDb, payload);
      return res.status(200).json({ success: true, ...result });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message || 'Event processing failed.' });
    }
  });

  return app;
}

if (process.argv[1]?.endsWith('eventsServer.ts') || process.argv[1]?.endsWith('eventsServer.cjs')) {
  const port = Number(process.env.PORT || 8080);
  const app = createWhatsAppEventsApp();
  app.listen(port, () => {
    console.log(`[violeafy-whatsapp-events] listening on port ${port}`);
  });
}
