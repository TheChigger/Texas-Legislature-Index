import crypto from 'crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';

export interface WriteGuardConfig {
  readOnlyMode: boolean;
  adminToken: string;
  protectAiEndpoints: boolean;
}

const AI_MUTATING_PATHS = new Set(['/research/ask']);
const AI_BILL_BRIEF_RE = /^\/bills\/[^/]+\/ai-brief$/;

export function getWriteGuardConfig(): WriteGuardConfig {
  const readOnlyRaw = (process.env.READ_ONLY_MODE ?? '').trim().toLowerCase();
  const readOnlyMode = readOnlyRaw === 'true' || readOnlyRaw === '1' || readOnlyRaw === 'yes';
  const adminToken = (process.env.ADMIN_API_TOKEN ?? '').trim();
  const protectAiRaw = (process.env.PROTECT_AI_ENDPOINTS ?? '').trim().toLowerCase();
  const protectAiEndpoints =
    protectAiRaw === ''
      ? readOnlyMode || adminToken.length > 0
      : protectAiRaw === 'true' || protectAiRaw === '1' || protectAiRaw === 'yes';

  return { readOnlyMode, adminToken, protectAiEndpoints };
}

function extractRequestToken(req: Request): string {
  const auth = req.header('authorization') ?? '';
  if (/^Bearer\s+/i.test(auth)) {
    return auth.replace(/^Bearer\s+/i, '').trim();
  }
  const headerToken = req.header('x-admin-token');
  return headerToken ? headerToken.trim() : '';
}

function timingSafeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function isAuthorizedAdminRequest(req: Request, cfg = getWriteGuardConfig()): boolean {
  if (!cfg.readOnlyMode && !cfg.adminToken) return true;
  if (!cfg.adminToken) return false;
  const supplied = extractRequestToken(req);
  if (!supplied) return false;
  return timingSafeEquals(supplied, cfg.adminToken);
}

/**
 * Optional write-protection middleware (Issue #14).
 * - When neither READ_ONLY_MODE nor ADMIN_API_TOKEN is set: open local mode.
 * - When READ_ONLY_MODE=true: blocks all POST/PUT/PATCH/DELETE requests with 403
 *   unless a matching ADMIN_API_TOKEN is presented.
 * - When ADMIN_API_TOKEN is set (without READ_ONLY_MODE): requires Bearer or
 *   X-Admin-Token header on mutating routes (401 if missing/invalid).
 * - Set PROTECT_AI_ENDPOINTS=false to allow unauthenticated AI Research Desk / Brief
 *   calls while keeping all database writes and sync triggers protected.
 */
export function writeProtectionMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    next();
    return;
  }

  const cfg = getWriteGuardConfig();
  if (!cfg.readOnlyMode && !cfg.adminToken) {
    next();
    return;
  }

  const isAiEndpoint = AI_MUTATING_PATHS.has(req.path) || AI_BILL_BRIEF_RE.test(req.path);
  if (isAiEndpoint && !cfg.protectAiEndpoints) {
    next();
    return;
  }

  if (isAuthorizedAdminRequest(req, cfg)) {
    next();
    return;
  }

  if (cfg.readOnlyMode) {
    res.status(403).json({
      error: cfg.adminToken
        ? 'Server is in read-only mode. Provide a valid Authorization: Bearer or X-Admin-Token header.'
        : 'Server is running in read-only mode. Write and sync endpoints are disabled.',
      readOnlyMode: true,
    });
    return;
  }

  res.status(401).json({
    error: 'Admin API token required for write and sync endpoints (Authorization: Bearer or X-Admin-Token).',
    authRequired: true,
  });
}

export const authRouter = Router();

authRouter.get('/auth/status', (req, res) => {
  const cfg = getWriteGuardConfig();
  res.json({
    readOnlyMode: cfg.readOnlyMode,
    tokenConfigured: cfg.adminToken.length > 0,
    protectAiEndpoints: cfg.protectAiEndpoints,
    writesAllowed: isAuthorizedAdminRequest(req, cfg),
  });
});
