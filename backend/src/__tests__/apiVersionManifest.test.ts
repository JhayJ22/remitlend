/**
 * Tests for issue #725 — machine-readable API version/capability manifest.
 *
 * Verifies:
 * - /api/v1/meta/versions returns machine-readable manifest
 * - cache headers are present for freshness control
 * - deprecated functionality is never advertised as current
 * - manifest matches supported-version source of truth
 * - legacy deprecation headers still point to current version
 */

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-jwt-secret-min-32-chars-long!!';
process.env.INTERNAL_API_KEY = 'test-internal-key';

import { jest } from '@jest/globals';
import request from 'supertest';

const VALID_CONTRACT = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
const VALID_ACCOUNT = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN';

function applyEnv(overrides: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

applyEnv({
  STELLAR_NETWORK: 'testnet',
  STELLAR_RPC_URL: 'https://soroban-testnet.stellar.org',
  STELLAR_NETWORK_PASSPHRASE: 'Test SDF Network ; September 2015',
  LOAN_MANAGER_CONTRACT_ID: VALID_CONTRACT,
  LENDING_POOL_CONTRACT_ID: VALID_CONTRACT,
  REMITTANCE_NFT_CONTRACT_ID: VALID_CONTRACT,
  MULTISIG_GOVERNANCE_CONTRACT_ID: VALID_CONTRACT,
  POOL_TOKEN_ADDRESS: VALID_CONTRACT,
  STELLAR_USDC_ISSUER: VALID_ACCOUNT,
  STELLAR_EURC_ISSUER: VALID_ACCOUNT,
  STELLAR_PHP_ISSUER: VALID_ACCOUNT,
});

jest.unstable_mockModule('../config/stellar.js', () => ({
  getStellarConfig: jest.fn(() => ({
    rpcUrl: process.env.STELLAR_RPC_URL,
    networkPassphrase: process.env.STELLAR_NETWORK_PASSPHRASE,
    network: process.env.STELLAR_NETWORK,
  })),
  getStellarRpcUrl: jest.fn(() => process.env.STELLAR_RPC_URL ?? ''),
  getStellarNetworkPassphrase: jest.fn(() => process.env.STELLAR_NETWORK_PASSPHRASE ?? ''),
  createSorobanRpcServer: jest.fn(() => ({
    getHealth: jest.fn<() => Promise<{ status: string }>>().mockResolvedValue({ status: 'healthy' }),
  })),
}));

jest.unstable_mockModule('../db/connection.js', () => ({
  default: { query: jest.fn() },
  pool: {},
  query: jest.fn(),
  getClient: jest.fn(),
  closePool: jest.fn(),
  withTransaction: jest.fn(),
  PoolSaturatedError: class PoolSaturatedError extends Error {},
}));

jest.unstable_mockModule('../services/cacheService.js', () => ({
  cacheService: {
    ping: jest.fn<() => Promise<string>>().mockResolvedValue('ok'),
    get: jest.fn(),
    set: jest.fn(),
    delete: jest.fn(),
    invalidatePattern: jest.fn(),
  },
}));

jest.unstable_mockModule('../services/sorobanService.js', () => ({
  sorobanService: {
    ping: jest.fn<() => Promise<string>>().mockResolvedValue('ok'),
  },
}));

const { default: app } = await import('../app.js');
const { SUPPORTED_API_VERSION_MANIFEST } = await import('../config/networkReadiness.js');

describe('GET /api/v1/meta/versions', () => {
  it('returns 200 with a machine-readable manifest and cache headers', async () => {
    const res = await request(app).get('/api/v1/meta/versions');

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toContain('max-age=300');
    expect(res.headers['cache-control']).toContain('stale-while-revalidate=60');
    expect(res.body.currentVersion).toBe('v1');
    expect(res.body.minApiVersion).toBe(SUPPORTED_API_VERSION_MANIFEST.minApiVersion);
    expect(res.body.maxApiVersion).toBe(SUPPORTED_API_VERSION_MANIFEST.maxApiVersion);
    expect(Array.isArray(res.body.versions)).toBe(true);
    expect(res.body.capabilities).toBeTruthy();
    expect(res.body.generatedAt).toEqual(expect.any(String));
  });

  it('marks deprecated versions as non-current and never advertises them as current', async () => {
    const res = await request(app).get('/api/v1/meta/versions');
    const versions = res.body.versions as Array<{
      id: string;
      status: string;
      deprecated: boolean;
      sunsetAt: string | null;
      successor: string | null;
    }>;

    const deprecated = versions.filter((v) => v.deprecated || v.status === 'deprecated');
    expect(deprecated.length).toBeGreaterThan(0);
    for (const v of deprecated) {
      expect(v.status).not.toBe('current');
      expect(v.deprecated).toBe(true);
      expect(v.sunsetAt).toEqual(expect.any(String));
      expect(v.successor).toBe('/api/v1');
    }

    const current = versions.filter((v) => v.status === 'current');
    expect(current.map((v) => v.id)).toEqual(['v1']);
    expect(current.every((v) => v.deprecated === false)).toBe(true);
  });

  it('includes capability support states and sunset metadata fields', async () => {
    const res = await request(app).get('/api/v1/meta/versions');

    expect(res.body.capabilities.authentication.status).toBe('current');
    expect(res.body.capabilities.idempotency.status).toBe('current');
    expect(res.body.capabilities.rateLimits.status).toBe('current');
    expect(res.body.capabilities.webhookVerification.status).toBe('current');
    expect(res.body.capabilities.privacyControls.status).toBe('current');
    expect(res.body.capabilities.recovery.status).toBe('current');

    const legacy = (res.body.versions as any[]).find((v) => v.id === 'legacy-unversioned');
    expect(legacy.sunsetAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('stays consistent with the /version readiness manifest', async () => {
    const [meta, version] = await Promise.all([
      request(app).get('/api/v1/meta/versions'),
      request(app).get('/version'),
    ]);

    expect(meta.status).toBe(200);
    expect(version.status).toBe(200);
    expect(meta.body.minApiVersion).toBe(version.body.supportedVersions.minApiVersion);
    expect(meta.body.maxApiVersion).toBe(version.body.supportedVersions.maxApiVersion);
    expect(meta.body.currentVersion).toBe(version.body.supportedVersions.currentVersion);
    expect(meta.body.deprecatedVersions).toEqual(version.body.supportedVersions.deprecatedVersions);
  });
});

describe('legacy deprecation headers', () => {
  it('legacy /api routes advertise v1 as successor, not a deprecated surface as current', async () => {
    const res = await request(app).get('/api/score/invalid').set('x-api-key', 'test-internal-key');
    // route may 401/404 depending auth; headers still emitted by middleware mounted on /api
    expect(res.headers['deprecation']).toBe('true');
    expect(res.headers['sunset']).toBeTruthy();
    expect(res.headers['link']).toContain('</api/v1>');
    expect(res.headers['link']).toContain('rel="successor-version"');
  });
});
