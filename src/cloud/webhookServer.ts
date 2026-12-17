import crypto from 'crypto';
import express from 'express';
import { adminDb } from '../../firebase-admin';
import {
  processMetaWebhookPayload,
  verifyMetaWebhookSignature,
} from '../services/whatsappMarketingService';

/**
 * Isolated Public Cloud Run Entrypoint: `violeafy-whatsapp-webhook`
 * Handles Meta GET verification challenge and POST HMAC-SHA256 signed webhook ingress.
 * Keeps surface area minimal: no admin UI routes or customer listing endpoints.
 */
export function createWhatsAppWebhookApp() {
  const app = express();
  app.use(
    express.json({
      limit: '2mb',
      verify: (req: any, _res, buf) => {
        req.rawBody = buf;
      },
    })
  );

  app.get('/healthz', (_req, res) => {
    res.status(200).json({ ok: true, service: 'violeafy-whatsapp-webhook' });
  });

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

  app.post('/api/whatsapp/webhook', async (req, res) => {
    try {
      const appSecret = String(process.env.WHATSAPP_APP_SECRET || '').trim();
      const rawBody: Buffer | string = (req as any).rawBody || JSON.stringify(req.body || {});
      const sigHeader = req.headers['x-hub-signature-256'] as string | undefined;

      if (!verifyMetaWebhookSignature(rawBody, sigHeader, appSecret)) {
        return res.status(401).json({ error: 'Invalid webhook signature.' });
      }

      const result = await processMetaWebhookPayload(adminDb, req.body);
      return res.status(200).json({ success: true, ...result });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'Webhook processing failed.' });
    }
  });

  return app;
}

if (process.argv[1]?.endsWith('webhookServer.ts') || process.argv[1]?.endsWith('webhookServer.cjs')) {
  const port = Number(process.env.PORT || 8080);
  const app = createWhatsAppWebhookApp();
  app.listen(port, () => {
    console.log(`[violeafy-whatsapp-webhook] listening on port ${port}`);
  });
}
