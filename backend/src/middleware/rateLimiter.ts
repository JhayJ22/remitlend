import type { Request } from 'express';
import { ipKeyGenerator } from 'express-rate-limit';
import {
  DistributedRateLimiter,
  distributedTieredRateLimiter,
  type RateLimitTier,
} from './distributedRateLimiter.js';

/**
 * Rate limiter → endpoint mapping (see issue #44, #747).
 *
 * All production limiters are backed by the Redis sliding-window
 * `DistributedRateLimiter` so counters are shared across instances behind a
 * load balancer. If Redis is unavailable the limiter falls back to an in-memory
 * sliding window and raises the `rate_limit_degraded` Prometheus gauge.
 *
 *   challengeRateLimiter   → POST   /api/auth/challenge
 *   loginRateLimiter       → POST   /api/auth/login        (keyed by IP + pubkey)
 *   ipLoginRateLimiter     → POST   /api/auth/login        (keyed by IP)
 *   verifyRateLimiter      → GET    /api/auth/verify
 *   strictRateLimiter      → admin routes (disputes, indexer, webhooks)
 *   globalRateLimiter      → tiered guard mounted for all API routes
 *   simulationRateLimiter  → simulation routes (skipped in test env)
 */

const ipIdentifier = (req: Request) => ipKeyGenerator(req.ip ?? 'unknown');

export const createRateLimiter = (
  max: number,
  windowMinutes: number = 15,
  tier: RateLimitTier = 'ip',
) =>
  new DistributedRateLimiter({
    max,
    windowMs: windowMinutes * 60 * 1000,
    tier,
    keyGenerator: (req) => `ip:${ipIdentifier(req)}`,
  }).middleware();

// The global guard selects per-API-key, per-user-JWT, or per-IP automatically.
export const globalRateLimiter = distributedTieredRateLimiter;
export const strictRateLimiter = createRateLimiter(10, 45);

// Auth endpoints: 10 req/min per IP (stricter rate limiting for brute-force protection)
export const challengeRateLimiter = new DistributedRateLimiter({
  max: 10,
  windowMs: 60 * 1000,
  tier: 'ip',
  keyGenerator: (req) => `ip:${ipIdentifier(req)}`,
}).middleware();

export const loginRateLimiter = new DistributedRateLimiter({
  max: 5,
  windowMs: 60 * 1000,
  tier: 'ip',
  keyGenerator: (req) =>
    `${ipIdentifier(req)}:${req.body?.publicKey ?? 'unknown'}`,
}).middleware();

export const ipLoginRateLimiter = new DistributedRateLimiter({
  max: 5,
  windowMs: 60 * 1000,
  tier: 'ip',
  keyGenerator: (req) => `ip:${ipIdentifier(req)}`,
}).middleware();

export const verifyRateLimiter = new DistributedRateLimiter({
  max: 10,
  windowMs: 60 * 1000,
  tier: 'ip',
  keyGenerator: (req) => `ip:${ipIdentifier(req)}`,
}).middleware();

// Simulation endpoints: 5 req/min per authenticated user
export const simulationRateLimiter = new DistributedRateLimiter({
  max: 5,
  windowMs: 60 * 1000,
  tier: 'user',
  keyGenerator: (req) => {
    const user = (req as unknown as { user?: { publicKey: string } }).user;
    return user?.publicKey ?? `ip:${ipIdentifier(req)}`;
  },
  skip: () => process.env.NODE_ENV === 'test',
}).middleware();
