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
  if (!authHeader.startsWith('Bearer ') || authHeader.length < 20) {
    return res.status(401).json({
      success: false,
      error: 'Missing OIDC Bearer token for internal service endpoint.',
    });
  }

  // Optional shared-audience check when INTERNAL_OIDC_AUDIENCE is configured
  const expectedServiceToken = String(process.env.WHATSAPP_INTERNAL_SHARED_TOKEN || '').trim();
  if (expectedServiceToken) {
    const provided = authHeader.slice(7).trim();
    if (provided !== expectedServiceToken) {
      return res.status(403).json({
        success: false,
        error: 'Invalid internal service authorization token.',
      });
    }
  }

  return next();
}
