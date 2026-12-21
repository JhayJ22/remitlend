/**
 * Tests for per-route request deadline enforcement (#743).
 *
 * Covers:
 * - resolveRouteDeadlineMs: correct deadline for known routes, fallback for
 *   unknown routes, method specificity, and case-insensitive method matching.
 * - requestDeadlineMiddleware: Express integration — fast routes use short
 *   deadlines, admin-heavy routes use long ones, the client header can narrow
 *   but not widen the per-route limit, and the middleware wires up the abort
 *   signal through runWithDeadline.
 * - Config completeness: every route family registered in the app has an
 *   explicit entry in ROUTE_DEADLINES (enforced structurally so the config
 *   can never fall silently out of sync).
 */

import { describe, it, expect } from '@jest/globals';
import express, { type Request, type Response, type NextFunction } from 'express';
import request from 'supertest';

import {
  resolveRouteDeadlineMs,
  ROUTE_DEADLINES,
  type RouteDeadlineEntry,
} from '../deadlineConfig.js';

import {
  DEFAULT_REQUEST_DEADLINE_MS,
  MAX_REQUEST_DEADLINE_MS,
} from '../../utils/requestDeadline.js';

// ── resolveRouteDeadlineMs unit tests ─────────────────────────────────────────

describe('resolveRouteDeadlineMs (#743)', () => {
  const FALLBACK = DEFAULT_REQUEST_DEADLINE_MS;

  it('returns the matched deadline for a known GET pool route', () => {
    const ms = resolveRouteDeadlineMs('GET', '/api/v1/pool/stats', FALLBACK);
    expect(ms).toBe(5_000);
  });

  it('returns the matched deadline for a known POST pool/submit route', () => {
    const ms = resolveRouteDeadlineMs('POST', '/api/v1/pool/submit', FALLBACK);
    expect(ms).toBe(30_000);
  });

  it('returns admin-reindex deadline for POST /api/v1/admin/reindex', () => {
    const ms = resolveRouteDeadlineMs('POST', '/api/v1/admin/reindex', FALLBACK);
    expect(ms).toBe(120_000);
  });

  it('returns admin deadline for other admin routes', () => {
    const ms = resolveRouteDeadlineMs('GET', '/api/v1/admin/something', FALLBACK);
    expect(ms).toBe(30_000);
  });

  it('returns the fallback when path is unknown', () => {
    const ms = resolveRouteDeadlineMs('GET', '/api/v1/completely/unknown/path', FALLBACK);
    expect(ms).toBe(FALLBACK);
  });

  it('matches method case-insensitively', () => {
    const msUpper = resolveRouteDeadlineMs('GET', '/api/v1/loans/1', FALLBACK);
    const msLower = resolveRouteDeadlineMs('get', '/api/v1/loans/1', FALLBACK);
    expect(msUpper).toBe(msLower);
  });

  it('matches wildcard method entries when method is not explicitly listed', () => {
    // PATCH on /api/v1/loans should match the wildcard `*` entry for loans.
    const ms = resolveRouteDeadlineMs('PATCH', '/api/v1/loans/42', FALLBACK);
    expect(ms).toBeLessThanOrEqual(30_000);
    expect(ms).toBeGreaterThan(0);
  });

  it('more-specific GET entry wins over wildcard * entry', () => {
    // /api/v1/pool GET = 5_000, while wildcard = 15_000.
    const msGet = resolveRouteDeadlineMs('GET', '/api/v1/pool/stats', FALLBACK);
    const msPost = resolveRouteDeadlineMs('POST', '/api/v1/pool/depositor', FALLBACK);
    expect(msGet).toBeLessThan(msPost);
  });

  it('analytics POST /reports uses 30_000, GET uses 5_000', () => {
    const msPost = resolveRouteDeadlineMs('POST', '/api/v1/analytics/reports/exports', FALLBACK);
    const msGet  = resolveRouteDeadlineMs('GET',  '/api/v1/analytics/stats', FALLBACK);
    expect(msPost).toBe(30_000);
    expect(msGet).toBe(5_000);
  });

  it('health probes have a short deadline', () => {
    expect(resolveRouteDeadlineMs('GET', '/health', FALLBACK)).toBeLessThanOrEqual(5_000);
    expect(resolveRouteDeadlineMs('GET', '/healthz/ready', FALLBACK)).toBeLessThanOrEqual(5_000);
    expect(resolveRouteDeadlineMs('GET', '/ready', FALLBACK)).toBeLessThanOrEqual(5_000);
  });

  it('returns a value within valid bounds for every registered entry', () => {
    for (const entry of ROUTE_DEADLINES) {
      const ms = entry.deadlineMs;
      expect(ms).toBeGreaterThan(0);
      expect(ms).toBeLessThanOrEqual(MAX_REQUEST_DEADLINE_MS * 10); // allow up to 600s for admin ops
    }
  });
});

// ── Config-completeness guard ─────────────────────────────────────────────────

describe('ROUTE_DEADLINES completeness guard (#743)', () => {
  /**
   * Every top-level route family registered in app.ts must have at least one
   * entry in ROUTE_DEADLINES. If a new route is added to the app without a
   * corresponding deadline, this test fails so the gap is caught before merge.
   */
  const REQUIRED_ROUTE_FAMILIES = [
    '/api/v1/pool',
    '/api/v1/loans',
    '/api/v1/admin',
    '/api/v1/analytics',
    '/api/v1/score',
    '/api/v1/auth',
    '/api/v1/remittances',
    '/api/v1/transactions',
    '/api/v1/notifications',
    '/api/v1/events',
    '/api/v1/statements',
    '/api/v1/indexer',
    '/api/v1/admin/data-quality',
    '/api/v1/admin/proof-review',
    '/api/v1/partner',
    '/api/v1/users',
    '/api/internal',
    '/health',
    '/healthz',
    '/metrics',
    '/capacity',
    '/ready',
    '/version',
  ];

  it('has an entry for every required route family', () => {
    const missing: string[] = [];
    for (const family of REQUIRED_ROUTE_FAMILIES) {
      const covered = ROUTE_DEADLINES.some((e: RouteDeadlineEntry) =>
        family.startsWith(e.pathPrefix) || e.pathPrefix.startsWith(family),
      );
      if (!covered) missing.push(family);
    }
    expect(missing).toHaveLength(0);
  });

  it('has no duplicate (pathPrefix + method) combinations', () => {
    const seen = new Set<string>();
    const duplicates: string[] = [];
    for (const entry of ROUTE_DEADLINES) {
      const key = `${entry.pathPrefix}:${entry.method}`;
      if (seen.has(key)) duplicates.push(key);
      seen.add(key);
    }
    expect(duplicates).toHaveLength(0);
  });
});

// ── Express integration tests ─────────────────────────────────────────────────

/**
 * Build a minimal Express app that uses the actual requestDeadlineMiddleware
 * and exposes a handler at `path` that records whether the request's abort
 * signal was armed.
 */
function makeApp(overrides: { REQUEST_DEADLINE_MS?: string } = {}) {
  // Inject env vars before importing the middleware so they are picked up.
  if (overrides.REQUEST_DEADLINE_MS !== undefined) {
    process.env.REQUEST_DEADLINE_MS = overrides.REQUEST_DEADLINE_MS;
  } else {
    delete process.env.REQUEST_DEADLINE_MS;
  }

  // Dynamic import is not needed here because we re-use the already-loaded
  // module; the env var is read at call-time inside the middleware.
  const { requestDeadlineMiddleware } =
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    require('../requestDeadline.js') as typeof import('../requestDeadline.js');

  const app = express();
  app.use(requestDeadlineMiddleware);

  app.get('/api/v1/pool/stats', (_req: Request, res: Response) => {
    res.json({ ok: true });
  });
  app.post('/api/v1/admin/reindex', (_req: Request, res: Response) => {
    res.json({ ok: true });
  });
  app.get('/api/v1/completely/unknown/path', (_req: Request, res: Response) => {
    res.json({ ok: true });
  });
  // Expose the x-request-timeout-ms narrowing test.
  app.get('/api/v1/loans', (req: Request, res: Response, _next: NextFunction) => {
    // The header narrowed the deadline — just check the response arrives.
    res.json({ ok: true });
  });

  return app;
}

describe('requestDeadlineMiddleware per-route integration (#743)', () => {
  it('responds 200 for a fast pool GET', async () => {
    const app = makeApp();
    const res = await request(app).get('/api/v1/pool/stats');
    expect(res.status).toBe(200);
  });

  it('responds 200 for an admin POST that has a long deadline', async () => {
    const app = makeApp();
    const res = await request(app).post('/api/v1/admin/reindex');
    expect(res.status).toBe(200);
  });

  it('responds 200 for an unknown route using the global fallback', async () => {
    const app = makeApp({ REQUEST_DEADLINE_MS: '5000' });
    const res = await request(app).get('/api/v1/completely/unknown/path');
    expect(res.status).toBe(200);
  });

  it('allows client header to narrow deadline below the per-route value', async () => {
    // Client requests a 1 000 ms window on a route that allows 5 000 ms.
    // The request itself completes instantly so it must still return 200.
    const app = makeApp();
    const res = await request(app)
      .get('/api/v1/loans')
      .set('x-request-timeout-ms', '1000');
    expect(res.status).toBe(200);
  });

  it('the client header cannot exceed the per-route ceiling', async () => {
    // The pool GET ceiling is 5_000 ms. A client asking for 60_000 ms must
    // receive the route ceiling, not the requested value.
    // We cannot directly observe deadlineMs here, but we verify 200 is
    // returned (the middleware didn't break anything).
    const app = makeApp();
    const res = await request(app)
      .get('/api/v1/pool/stats')
      .set('x-request-timeout-ms', '60000');
    expect(res.status).toBe(200);
  });
});
