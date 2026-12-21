/**
 * Per-route request deadline configuration (#743).
 *
 * Maps route-pattern + HTTP-method pairs to explicit timeout values in
 * milliseconds. The middleware reads this table and overrides the global
 * REQUEST_DEADLINE_MS default on a per-request basis.
 *
 * Rules:
 * - Patterns are matched as prefix strings against `req.path` (the path
 *   after the Express mount point, so `/api/v1/loans` → `/loans` after
 *   the router strips the prefix). We match against the full original URL
 *   (`req.url` as seen on the app) so the config works at the top-level
 *   middleware layer, before routing.
 * - Method is compared case-insensitively. Use `'*'` to match all methods.
 * - The first matching entry wins (most-specific first).
 * - If no entry matches, `REQUEST_DEADLINE_MS` env var is used as fallback
 *   (itself defaulting to `DEFAULT_REQUEST_DEADLINE_MS`).
 *
 * Timeout guidelines:
 *   - Fast reads  (GET): 5 000 ms
 *   - Mutations   (POST/PUT/PATCH): 15 000 ms
 *   - Tx submit   (signed XDR, waits for chain): 30 000 ms
 *   - Admin heavy (reindex, reconcile): 120 000 ms
 *   - Health      (infra liveness): 5 000 ms
 */

export interface RouteDeadlineEntry {
  /** Prefix to match against the full request path (e.g. `/api/v1/loans`). */
  pathPrefix: string;
  /** HTTP method to match, or `'*'` to match all methods. */
  method: string;
  /** Deadline in milliseconds. */
  deadlineMs: number;
}

/**
 * Ordered list of per-route deadline entries.
 * First match wins — put more-specific entries before broader ones.
 */
export const ROUTE_DEADLINES: RouteDeadlineEntry[] = [
  // ── Admin heavy operations (reindex, reconciliation, proof review) ────────
  { pathPrefix: '/api/v1/admin/reindex',       method: 'POST',  deadlineMs: 120_000 },
  { pathPrefix: '/api/admin/reindex',          method: 'POST',  deadlineMs: 120_000 },
  { pathPrefix: '/api/v1/admin/data-quality',  method: '*',     deadlineMs: 60_000  },
  { pathPrefix: '/api/admin/data-quality',     method: '*',     deadlineMs: 60_000  },
  { pathPrefix: '/api/v1/admin/proof-review',  method: '*',     deadlineMs: 60_000  },
  { pathPrefix: '/api/admin/proof-review',     method: '*',     deadlineMs: 60_000  },
  { pathPrefix: '/api/v1/admin',               method: '*',     deadlineMs: 30_000  },
  { pathPrefix: '/api/admin',                  method: '*',     deadlineMs: 30_000  },
  { pathPrefix: '/api/internal',               method: '*',     deadlineMs: 30_000  },

  // ── Pool: submit (waits for chain confirmation) ───────────────────────────
  { pathPrefix: '/api/v1/pool/submit',         method: 'POST',  deadlineMs: 30_000  },
  { pathPrefix: '/api/pool/submit',            method: 'POST',  deadlineMs: 30_000  },
  { pathPrefix: '/api/v1/pool/build-',         method: 'POST',  deadlineMs: 15_000  },
  { pathPrefix: '/api/pool/build-',            method: 'POST',  deadlineMs: 15_000  },
  { pathPrefix: '/api/v1/pool',                method: 'GET',   deadlineMs: 5_000   },
  { pathPrefix: '/api/pool',                   method: 'GET',   deadlineMs: 5_000   },
  { pathPrefix: '/api/v1/pool',                method: '*',     deadlineMs: 15_000  },
  { pathPrefix: '/api/pool',                   method: '*',     deadlineMs: 15_000  },

  // ── Loans ─────────────────────────────────────────────────────────────────
  { pathPrefix: '/api/v1/loans',               method: 'GET',   deadlineMs: 5_000   },
  { pathPrefix: '/api/loans',                  method: 'GET',   deadlineMs: 5_000   },
  { pathPrefix: '/api/v1/loans',               method: '*',     deadlineMs: 15_000  },
  { pathPrefix: '/api/loans',                  method: '*',     deadlineMs: 15_000  },

  // ── Transactions (submit waits for chain) ─────────────────────────────────
  { pathPrefix: '/api/v1/transactions/submit', method: 'POST',  deadlineMs: 30_000  },
  { pathPrefix: '/api/transactions/submit',    method: 'POST',  deadlineMs: 30_000  },
  { pathPrefix: '/api/v1/transactions',        method: 'GET',   deadlineMs: 5_000   },
  { pathPrefix: '/api/transactions',           method: 'GET',   deadlineMs: 5_000   },
  { pathPrefix: '/api/v1/transactions',        method: '*',     deadlineMs: 15_000  },
  { pathPrefix: '/api/transactions',           method: '*',     deadlineMs: 15_000  },

  // ── Remittances ───────────────────────────────────────────────────────────
  { pathPrefix: '/api/v1/remittances',         method: 'GET',   deadlineMs: 5_000   },
  { pathPrefix: '/api/remittances',            method: 'GET',   deadlineMs: 5_000   },
  { pathPrefix: '/api/v1/remittances',         method: '*',     deadlineMs: 15_000  },
  { pathPrefix: '/api/remittances',            method: '*',     deadlineMs: 15_000  },

  // ── Statements ────────────────────────────────────────────────────────────
  { pathPrefix: '/api/v1/statements',          method: 'GET',   deadlineMs: 10_000  },
  { pathPrefix: '/api/statements',             method: 'GET',   deadlineMs: 10_000  },
  { pathPrefix: '/api/v1/statements',          method: '*',     deadlineMs: 20_000  },
  { pathPrefix: '/api/statements',             method: '*',     deadlineMs: 20_000  },

  // ── Analytics (export generation can be heavy) ────────────────────────────
  { pathPrefix: '/api/v1/analytics/reports',   method: 'POST',  deadlineMs: 30_000  },
  { pathPrefix: '/api/analytics/reports',      method: 'POST',  deadlineMs: 30_000  },
  { pathPrefix: '/api/v1/analytics',           method: 'GET',   deadlineMs: 5_000   },
  { pathPrefix: '/api/analytics',              method: 'GET',   deadlineMs: 5_000   },
  { pathPrefix: '/api/v1/analytics',           method: '*',     deadlineMs: 15_000  },
  { pathPrefix: '/api/analytics',              method: '*',     deadlineMs: 15_000  },

  // ── Indexer ───────────────────────────────────────────────────────────────
  { pathPrefix: '/api/v1/indexer',             method: 'GET',   deadlineMs: 5_000   },
  { pathPrefix: '/api/indexer',                method: 'GET',   deadlineMs: 5_000   },
  { pathPrefix: '/api/v1/indexer',             method: '*',     deadlineMs: 60_000  },
  { pathPrefix: '/api/indexer',                method: '*',     deadlineMs: 60_000  },

  // ── Score / simulation ────────────────────────────────────────────────────
  { pathPrefix: '/api/v1/score',               method: '*',     deadlineMs: 10_000  },
  { pathPrefix: '/api/score',                  method: '*',     deadlineMs: 10_000  },
  { pathPrefix: '/api/v1',                     method: 'GET',   deadlineMs: 5_000   },
  { pathPrefix: '/api',                        method: 'GET',   deadlineMs: 5_000   },

  // ── Auth ──────────────────────────────────────────────────────────────────
  { pathPrefix: '/api/v1/auth',                method: '*',     deadlineMs: 10_000  },
  { pathPrefix: '/api/auth',                   method: '*',     deadlineMs: 10_000  },

  // ── Users ─────────────────────────────────────────────────────────────────
  { pathPrefix: '/api/v1/users',               method: 'GET',   deadlineMs: 5_000   },
  { pathPrefix: '/users',                      method: 'GET',   deadlineMs: 5_000   },
  { pathPrefix: '/user',                       method: 'GET',   deadlineMs: 5_000   },
  { pathPrefix: '/api/v1/users',               method: '*',     deadlineMs: 15_000  },
  { pathPrefix: '/users',                      method: '*',     deadlineMs: 15_000  },
  { pathPrefix: '/user',                       method: '*',     deadlineMs: 15_000  },

  // ── Notifications / events ────────────────────────────────────────────────
  { pathPrefix: '/api/v1/notifications',       method: '*',     deadlineMs: 10_000  },
  { pathPrefix: '/api/notifications',          method: '*',     deadlineMs: 10_000  },
  { pathPrefix: '/api/v1/events',              method: '*',     deadlineMs: 10_000  },
  { pathPrefix: '/api/events',                 method: '*',     deadlineMs: 10_000  },

  // ── Partner ───────────────────────────────────────────────────────────────
  { pathPrefix: '/api/v1/partner',             method: '*',     deadlineMs: 15_000  },

  // ── CSP report (fire-and-forget, short) ──────────────────────────────────
  { pathPrefix: '/api/v1/csp-report',          method: 'POST',  deadlineMs: 3_000   },

  // ── Health / infra probes ─────────────────────────────────────────────────
  { pathPrefix: '/health',                     method: '*',     deadlineMs: 5_000   },
  { pathPrefix: '/healthz',                    method: '*',     deadlineMs: 5_000   },
  { pathPrefix: '/ready',                      method: '*',     deadlineMs: 5_000   },
  { pathPrefix: '/version',                    method: '*',     deadlineMs: 2_000   },
  { pathPrefix: '/',                           method: 'GET',   deadlineMs: 2_000   },

  // ── Metrics / capacity (admin, can be slow) ───────────────────────────────
  { pathPrefix: '/metrics',                    method: '*',     deadlineMs: 10_000  },
  { pathPrefix: '/capacity',                   method: '*',     deadlineMs: 10_000  },
];

/**
 * Resolve the deadline for a request by scanning `ROUTE_DEADLINES`.
 *
 * @param method  HTTP method (e.g. `'GET'`), compared case-insensitively.
 * @param path    Full request path (e.g. `'/api/v1/loans/42'`).
 * @param fallbackMs  Deadline to use when no entry matches.
 * @returns The matched deadline in milliseconds, or `fallbackMs`.
 */
export function resolveRouteDeadlineMs(
  method: string,
  path: string,
  fallbackMs: number,
): number {
  const upperMethod = method.toUpperCase();
  for (const entry of ROUTE_DEADLINES) {
    if (!path.startsWith(entry.pathPrefix)) continue;
    if (entry.method !== '*' && entry.method.toUpperCase() !== upperMethod) continue;
    return entry.deadlineMs;
  }
  return fallbackMs;
}
