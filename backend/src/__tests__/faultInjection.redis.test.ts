/**
 * Fault-injection tests — Redis / cacheService (#402).
 *
 * Verifies that Redis connection failures and command errors are handled
 * gracefully by the cacheService without crashing or propagating raw errors
 * to callers. Cache operations are fail-safe by design.
 *
 * Threat-model notes
 * ------------------
 * Redis is used for rate-limiting and response caching. A Redis outage must
 * degrade the cache silently (returning null / not caching) rather than
 * bringing down the API. The cacheService must absorb Redis errors.
 *
 * Compatibility impact: read-only unit test — no schema or contract changes.
 * Rollout steps: runs automatically in CI on every PR.
 */

import { jest, describe, it, expect, beforeEach } from '@jest/globals';

// ─── Mocks ────────────────────────────────────────────────────────────────────

const mockConnect = jest.fn<() => Promise<void>>();
const mockOn = jest.fn();
const mockGet = jest.fn<() => Promise<string | null>>();
const mockSet = jest.fn<() => Promise<string>>();
const mockDel = jest.fn<() => Promise<number>>();
const mockPing = jest.fn<() => Promise<string>>();
const mockEval = jest.fn<() => Promise<unknown>>();

jest.unstable_mockModule('redis', () => ({
  createClient: () => ({
    connect: mockConnect,
    on: mockOn,
    get: mockGet,
    set: mockSet,
    del: mockDel,
    ping: mockPing,
    eval: mockEval,
  }),
}));

// ─── Modules under test ───────────────────────────────────────────────────────
const { cacheService } = await import('../services/cacheService.js');
const { DistributedRateLimiter } = await import('../middleware/distributedRateLimiter.js');
const { rateLimitDegradedGauge } = await import('../middleware/metrics.js');

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('Fault injection – Redis (cacheService)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Default: connect succeeds
    mockConnect.mockResolvedValue(undefined);
  });

  it('returns null (not an error) when GET throws ECONNREFUSED', async () => {
    const err = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6379'), {
      code: 'ECONNREFUSED',
    });
    mockGet.mockRejectedValue(err);

    const result = await cacheService.get('some-key');
    // cacheService.get must swallow errors and return null on failure
    expect(result).toBeNull();
  });

  it('returns null when GET throws a generic Redis command error', async () => {
    mockGet.mockRejectedValue(new Error('ERR command not allowed on replica'));

    const result = await cacheService.get('some-key');
    expect(result).toBeNull();
  });

  it('does not throw when SET fails with ECONNRESET', async () => {
    mockSet.mockRejectedValue(new Error('ECONNRESET'));

    await expect(cacheService.set('k', 'v', 60)).resolves.not.toThrow();
  });

  it('does not throw when DELETE fails with a connection error', async () => {
    mockDel.mockRejectedValue(new Error('ECONNREFUSED'));

    await expect(cacheService.delete('k')).resolves.not.toThrow();
  });

  it('returns false from deleteIfMatch when Redis eval throws', async () => {
    mockEval.mockRejectedValue(new Error('Redis connection failed'));

    const result = await cacheService.deleteIfMatch('lock:test', 'my-value');
    expect(result).toBe(false);
  });
});

describe('Fault injection – distributed rate limiter fallback (#747)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockConnect.mockResolvedValue(undefined);
    rateLimitDegradedGauge.labels('ip').set(0);
  });

  async function currentGaugeValue(tier: string): Promise<number | undefined> {
    const metric = await rateLimitDegradedGauge.get();
    return metric.values.find((entry) => entry.labels.tier === tier)?.value;
  }

  it('falls back to the in-memory limiter and sets rate_limit_degraded=1 when Redis fails', async () => {
    mockEval.mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:6379'));

    const limiter = new DistributedRateLimiter({
      max: 2,
      windowMs: 60_000,
      tier: 'ip',
      keyGenerator: () => 'ip:127.0.0.1',
    });
    const middleware = limiter.middleware();

    const req = {
      ip: '127.0.0.1',
      headers: {},
      method: 'GET',
      path: '/api/loans',
    } as unknown as Parameters<typeof middleware>[0];

    const runRequest = async () => {
      const headers: Record<string, string> = {};
      const res = {
        setHeader: (name: string, value: unknown) => {
          headers[name] = String(value);
        },
      } as unknown as Parameters<typeof middleware>[1];
      const next = jest.fn();
      await middleware(req, res, next);
      return { headers, next };
    };

    const first = await runRequest();
    expect(first.next).toHaveBeenCalledWith();
    expect(first.headers['X-RateLimit-Limit']).toBe('2');
    expect(first.headers['X-RateLimit-Remaining']).toBe('1');
    expect(first.headers['X-RateLimit-Reset']).toBeDefined();
    expect(first.headers['RateLimit-Limit']).toBe('2');

    const second = await runRequest();
    expect(second.next).toHaveBeenCalledWith();
    expect(second.headers['X-RateLimit-Remaining']).toBe('0');

    // Third request exceeds the in-memory fallback limit.
    const third = await runRequest();
    expect(third.next).toHaveBeenCalledTimes(1);
    expect(third.next.mock.calls[0]?.[0]).toBeInstanceOf(Error);
    expect(third.headers['Retry-After']).toBeDefined();

    expect(await currentGaugeValue('ip')).toBe(1);
  });

  it('clears the degraded gauge when Redis is healthy', async () => {
    const now = Date.now();
    mockEval.mockResolvedValue([1, 4, now + 60_000]);

    const limiter = new DistributedRateLimiter({
      max: 5,
      windowMs: 60_000,
      tier: 'ip',
      keyGenerator: () => 'ip:127.0.0.1',
    });
    const middleware = limiter.middleware();
    const req = {
      ip: '127.0.0.1',
      headers: {},
      method: 'GET',
      path: '/api/loans',
    } as unknown as Parameters<typeof middleware>[0];
    const headers: Record<string, string> = {};
    const res = {
      setHeader: (name: string, value: unknown) => {
        headers[name] = String(value);
      },
    } as unknown as Parameters<typeof middleware>[1];
    const next = jest.fn();

    await middleware(req, res, next);

    expect(next).toHaveBeenCalledWith();
    expect(headers['X-RateLimit-Limit']).toBe('5');
    expect(headers['X-RateLimit-Remaining']).toBe('4');
    expect(headers['RateLimit-Remaining']).toBe('4');
    expect(await currentGaugeValue('ip')).toBe(0);
  });
});
