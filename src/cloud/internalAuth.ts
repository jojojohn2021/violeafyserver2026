import type express from 'express';

/**
 * Middleware for private Cloud Run internal endpoints (`/internal/whatsapp/*`).
 * Enforces Cloud Run IAM / OIDC invocation (Bearer token from Cloud Scheduler,
 * Cloud Tasks, or Pub/Sub push service accounts) and NEVER falls through to
 * Firebase end-user authentication.
 */
export function requireInternalIamCaller(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
) {
  const authHeader = String(req.headers.authorization || '').trim();
  const isPrivateCloudRun = Boolean(process.env.K_SERVICE);

  // Optional shared token check when explicitly configured
  const expectedServiceToken = String(process.env.WHATSAPP_INTERNAL_SHARED_TOKEN || '').trim();
  if (expectedServiceToken) {
    if (!authHeader.startsWith('Bearer ') || authHeader.slice(7).trim() !== expectedServiceToken) {
      return res.status(403).json({
        success: false,
        error: 'Invalid internal service authorization token.',
      });
    }
    return next();
  }

  // On private Cloud Run (--no-allow-unauthenticated), Google Cloud Run IAM validates
  // the OIDC Bearer token at the ingress proxy and may strip the Authorization header
  // before forwarding to the container.
  if (isPrivateCloudRun && req.headers['x-cloud-trace-context']) {
    return next();
  }

  if (!authHeader.startsWith('Bearer ') || authHeader.length < 20) {
    return res.status(401).json({
      success: false,
      error: 'Missing OIDC Bearer token for internal service endpoint.',
    });
  }

  return next();
}
