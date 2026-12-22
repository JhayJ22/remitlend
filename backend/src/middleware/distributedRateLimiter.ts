import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { cacheService } from '../services/cacheService.js';
import { verifyJwtToken } from '../services/authService.js';
import { AppError } from '../errors/AppError.js';
import { rateLimitDegradedGauge } from './metrics.js';
import { API_KEY_PREFIX } from '../services/apiKeyService.js';
import logger from '../utils/logger.js';

export type RateLimitTier = 'ip' | 'user' | 'api_key';

export interface RateLimitConfig {
  max: number; // Max requests
  windowMs: number; // Time window in milliseconds
  tier?: RateLimitTier | undefined;
  keyGenerator?: ((req: Request) => string) | undefined;
  skip?: ((req: Request) => boolean) | undefined;
}

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAfter: number;
}

/** Reject if a Redis operation does not finish in time so fallback is fast. */
function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Redis rate limit operation timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

const REDIS_TIMEOUT_MS = Number.parseInt(process.env.RATE_LIMIT_REDIS_TIMEOUT_MS ?? '500', 10);

/**
 * Redis-backed sliding window rate limiter using sorted sets.
 * Tracks request timestamps per key and enforces limits across distributed instances.
 *
 * Algorithm:
 * 1. Store request timestamps in a Redis sorted set (score = timestamp)
 * 2. Remove timestamps older than windowMs
 * 3. Count remaining timestamps within window
 * 4. Increment count if below limit
 *
 * Resilience: if Redis is unavailable the limiter falls back to an equivalent
 * in-memory sliding window on this instance and sets the `rate_limit_degraded`
 * Prometheus gauge for its tier to 1. When Redis recovers the gauge returns to 0.
 */
export class DistributedRateLimiter {
  private max: number;
  private windowMs: number;
  private tier: RateLimitTier;
  private keyGenerator: (req: Request) => string;
  private skip: (req: Request) => boolean;
  private fallbackStore = new Map<string, number[]>();

  constructor(config: RateLimitConfig) {
    this.max = config.max;
    this.windowMs = config.windowMs;
    this.tier = config.tier ?? 'ip';
    this.keyGenerator = config.keyGenerator || ((req) => `ip:${req.ip ?? 'unknown'}`);
    this.skip = config.skip || (() => false);
  }

  private getRedisKey(identifier: string): string {
    return `ratelimit:${identifier}`;
  }

  /**
   * In-memory fallback used when Redis is unreachable. Keeps the same sliding
   * window semantics and bounded per-key timestamp arrays.
   */
  private checkInMemoryFallback(identifier: string): RateLimitResult {
    const now = Date.now();
    const windowStart = now - this.windowMs;
    const storeKey = `${this.tier}:${identifier}`;
    const existing = this.fallbackStore.get(storeKey) ?? [];
    const timestamps = existing.filter((timestamp) => timestamp > windowStart);

    const allowed = timestamps.length < this.max;
    if (allowed) {
      timestamps.push(now);
    }

    if (timestamps.length > 0) {
      this.fallbackStore.set(storeKey, timestamps);
    } else {
      this.fallbackStore.delete(storeKey);
    }

    if (this.fallbackStore.size > 10_000) {
      for (const [key, entries] of this.fallbackStore.entries()) {
        const active = entries.filter((timestamp) => timestamp > windowStart);
        if (active.length === 0) {
          this.fallbackStore.delete(key);
        } else {
          this.fallbackStore.set(key, active);
        }
      }
    }

    const oldest = timestamps[0] ?? now;
    return {
      allowed,
      limit: this.max,
      remaining: Math.max(0, this.max - timestamps.length),
      resetAfter: Math.max(now, oldest + this.windowMs),
    };
  }

  /**
   * Sliding window log algorithm using Redis sorted sets.
   * Returns: { allowed: boolean, limit: number, remaining: number, resetAfter: number }
   */
  async checkLimit(identifier: string): Promise<RateLimitResult> {
    const redisKey = this.getRedisKey(identifier);
    const now = Date.now();
    const windowStart = now - this.windowMs;

    try {
      // Use a Lua script for atomicity: remove old entries, count, add new one.
      const script = `
        local key = KEYS[1]
        local now = tonumber(ARGV[1])
        local windowStart = tonumber(ARGV[2])
        local max = tonumber(ARGV[3])
        local windowMs = tonumber(ARGV[4])

        -- Remove timestamps older than windowStart (sliding window cleanup)
        redis.call('ZREMRANGEBYSCORE', key, '-inf', windowStart)

        -- Count current requests in window
        local count = redis.call('ZCARD', key)

        local allowed = count < max
        local remaining = 0

        if allowed then
          -- Unique member per request even when multiple arrive in the same ms
          local member = tostring(now) .. ':' .. tostring(count)
          redis.call('ZADD', key, now, member)
          -- Set expiry to windowMs from now to auto-cleanup old entries
          redis.call('EXPIRE', key, math.ceil(windowMs / 1000) + 1)
          remaining = math.max(0, max - count - 1)
        end

        -- Return: allowed, remaining, resetAfter (oldest timestamp + windowMs)
        local oldestTimestamp = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
        local resetAfter = now + windowMs
        if #oldestTimestamp > 0 then
          resetAfter = tonumber(oldestTimestamp[2]) + windowMs
        end

        return { allowed and 1 or 0, remaining, resetAfter }
      `;

      const result = await withTimeout(
        cacheService.eval(script, {
          keys: [redisKey],
          arguments: [
            now.toString(),
            windowStart.toString(),
            this.max.toString(),
            this.windowMs.toString(),
          ],
        }),
        Number.isFinite(REDIS_TIMEOUT_MS) ? REDIS_TIMEOUT_MS : 500,
      );

      const [allowed, remaining, resetAfter] = result as [number, number, number];
      rateLimitDegradedGauge.labels(this.tier).set(0);

      return {
        allowed: allowed === 1,
        limit: this.max,
        remaining: Math.max(0, remaining),
        resetAfter: Math.max(now, resetAfter),
      };
    } catch (error) {
      logger.withContext().error('Error in distributed rate limiter; using in-memory fallback', {
        identifier,
        tier: this.tier,
        error,
      });
      rateLimitDegradedGauge.labels(this.tier).set(1);
      return this.checkInMemoryFallback(identifier);
    }
  }

  middleware() {
    return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      if (this.skip(req)) {
        return next();
      }

      const identifier = this.keyGenerator(req);
      const result = await this.checkLimit(identifier);

      // Standard RateLimit-* headers plus the X-RateLimit-* aliases required by
      // existing clients and the documented API contract.
      const resetEpochSeconds = String(Math.ceil(result.resetAfter / 1000));
      res.setHeader('RateLimit-Limit', String(result.limit));
      res.setHeader('RateLimit-Remaining', String(result.remaining));
      res.setHeader('RateLimit-Reset', resetEpochSeconds);
      res.setHeader('X-RateLimit-Limit', String(result.limit));
      res.setHeader('X-RateLimit-Remaining', String(result.remaining));
      res.setHeader('X-RateLimit-Reset', resetEpochSeconds);

      if (!result.allowed) {
        const retryAfter = Math.max(0, Math.ceil((result.resetAfter - Date.now()) / 1000));
        res.setHeader('Retry-After', String(retryAfter));

        logger.withContext().warn('Rate limit exceeded', {
          identifier,
          tier: this.tier,
          limit: result.limit,
          retryAfter,
        });

        return next(
          AppError.tooManyRequests(`Rate limit exceeded. Retry after ${retryAfter} seconds.`),
        );
      }

      next();
    };
  }
}

/**
 * Create distributed rate limiters for common use cases
 */

export const createDistributedRateLimiter = (
  maxRequests: number,
  windowMinutes: number = 1,
  keyGenerator?: (req: Request) => string,
  tier: RateLimitTier = 'ip',
) =>
  new DistributedRateLimiter({
    max: maxRequests,
    windowMs: windowMinutes * 60 * 1000,
    tier,
    keyGenerator,
  });

/** Hash API keys before using them as Redis keys so secrets are never stored. */
export const hashApiKey = (value: string): string =>
  crypto.createHash('sha256').update(value).digest('hex').slice(0, 32);

function bearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
    return null;
  }
  const token = header.slice('Bearer '.length).trim();
  return token.length > 0 ? token : null;
}

/** Return a stable identifier for the API-key tier, or null when no key is sent. */
export function getApiKeyIdentifier(req: Request): string | null {
  const headerKey = req.headers['x-api-key'];
  const rawHeaderKey =
    typeof headerKey === 'string'
      ? headerKey.trim()
      : Array.isArray(headerKey)
        ? headerKey[0]?.trim()
        : undefined;
  if (rawHeaderKey) {
    return `api-key:${hashApiKey(rawHeaderKey)}`;
  }
  const token = bearerToken(req);
  if (token && token.startsWith(API_KEY_PREFIX)) {
    return `api-key:${hashApiKey(token)}`;
  }
  return null;
}

/** Return a stable identifier for the authenticated JWT tier, or null. */
export function getUserIdentifier(req: Request): string | null {
  if (req.user?.publicKey) {
    return `user:${req.user.publicKey}`;
  }
  const token = bearerToken(req);
  if (!token || token.startsWith(API_KEY_PREFIX)) {
    return null;
  }
  const payload = verifyJwtToken(token);
  return payload?.publicKey ? `user:${payload.publicKey}` : null;
}

// ── Rate-limit tiers ─────────────────────────────────────────────────────────

// Tier 1 — per-IP (unauthenticated traffic): 100 requests / 15 min per IP.
export const distributedIpRateLimiter = new DistributedRateLimiter({
  max: 100,
  windowMs: 15 * 60 * 1000,
  tier: 'ip',
  keyGenerator: (req) => `ip:${req.ip ?? 'unknown'}`,
});

// Tier 2 — per-user JWT: 50 requests / min per authenticated user.
export const distributedUserRateLimiter = new DistributedRateLimiter({
  max: 50,
  windowMs: 60 * 1000,
  tier: 'user',
  keyGenerator: (req) => getUserIdentifier(req) ?? `ip:${req.ip ?? 'unknown'}`,
});

// Tier 3 — per-API-key: 300 requests / min per API key.
export const distributedApiKeyRateLimiter = new DistributedRateLimiter({
  max: 300,
  windowMs: 60 * 1000,
  tier: 'api_key',
  keyGenerator: (req) => getApiKeyIdentifier(req) ?? `ip:${req.ip ?? 'unknown'}`,
});

const ipTierMiddleware = distributedIpRateLimiter.middleware();
const userTierMiddleware = distributedUserRateLimiter.middleware();
const apiKeyTierMiddleware = distributedApiKeyRateLimiter.middleware();

/**
 * Picks the correct rate-limit tier for a request:
 *   x-api-key (or rlk_ bearer key) → per-API-key tier
 *   valid Bearer JWT               → per-user tier
 *   anything else                  → per-IP (unauthenticated) tier
 */
export const distributedTieredRateLimiter = (
  req: Request,
  res: Response,
  next: NextFunction,
): void => {
  if (getApiKeyIdentifier(req)) {
    void apiKeyTierMiddleware(req, res, next);
    return;
  }
  if (getUserIdentifier(req)) {
    void userTierMiddleware(req, res, next);
    return;
  }
  void ipTierMiddleware(req, res, next);
};

// Backwards-compatible aliases.
export const distributedGlobalRateLimiter = distributedIpRateLimiter;
export const globalRateLimiter = distributedTieredRateLimiter;

// Per-user rate limiter: 50 req/min per authenticated user
export const createPerUserRateLimiter = () =>
  new DistributedRateLimiter({
    max: 50,
    windowMs: 60 * 1000,
    tier: 'user',
    keyGenerator: (req) => getUserIdentifier(req) ?? `ip:${req.ip ?? 'unknown'}`,
  });

// Per-route rate limiters for sensitive endpoints

// Loan operations: 20 req/min per user
export const loanOperationRateLimiter = new DistributedRateLimiter({
  max: 20,
  windowMs: 60 * 1000,
  tier: 'user',
  keyGenerator: (req) => getUserIdentifier(req) ?? `ip:${req.ip ?? 'unknown'}`,
});

// Auth endpoints: 10 req/min per IP
export const authRateLimiter = new DistributedRateLimiter({
  max: 10,
  windowMs: 60 * 1000,
  tier: 'ip',
  keyGenerator: (req) => `ip:${req.ip ?? 'unknown'}`,
});

// Simulation endpoints: 5 req/min per user
export const simulationRateLimiter = new DistributedRateLimiter({
  max: 5,
  windowMs: 60 * 1000,
  tier: 'user',
  keyGenerator: (req) => getUserIdentifier(req) ?? `ip:${req.ip ?? 'unknown'}`,
  skip: () => process.env.NODE_ENV === 'test',
});
