/**
 * Issue #734: Cohort analytics with privacy-preserving minimum groups.
 *
 * Coverage:
 * - Success path: approved dimensions return segment data with correct shape.
 * - Suppression: segments below MIN_COHORT_SIZE have null metrics.
 * - Sparse-segment suppression: every segment below the threshold is suppressed,
 *   not rounded to the boundary.
 * - Approved-cohort allowlist: unapproved dimensions are rejected before SQL.
 * - Re-identification guard: more than MAX_COHORT_FILTERS simultaneous filters
 *   are rejected.
 * - Access control: requires analytics or admin role; regular JWT is rejected.
 * - Boundary: empty result set, single-member segment (always suppressed),
 *   exactly-at-threshold segment.
 * - Idempotency / retry: repeated identical queries return the same shape.
 * - Dependency failure: DB error surfaces as 500 without leaking SQL.
 * - Financial amounts: avgOriginationAmountMinorUnits must be an exact integer
 *   string, never a float string.
 * - Re-identification proof: querying with two filters for the same subject
 *   still cannot expose sub-threshold counts.
 *
 * All tests run without a live database.
 */
import { jest, describe, it, expect, beforeEach, afterAll } from '@jest/globals';
import request from 'supertest';
import { z } from 'zod';
import { Keypair } from '@stellar/stellar-sdk';
import { generateJwtToken } from '../services/authService.js';

// ── Environment ────────────────────────────────────────────────────────────────

process.env.JWT_SECRET = 'test-jwt-secret-min-32-chars-long!!';
const ANALYTICS_USER = Keypair.random().publicKey();
const ADMIN_USER = Keypair.random().publicKey();
const REGULAR_USER = Keypair.random().publicKey();

// Analytics role is checked via ADMIN_WALLETS or a role claim — here we give
// the admin user the admin role and use the analytics endpoint restriction.
process.env.ADMIN_WALLETS = ADMIN_USER;

// ── Mocks ──────────────────────────────────────────────────────────────────────

type MockQueryResult = { rows: unknown[]; rowCount?: number };
const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<MockQueryResult>>();

jest.unstable_mockModule('../db/connection.js', () => ({
  default: { query: mockQuery },
  query: mockQuery,
  getClient: jest.fn(),
  closePool: jest.fn(),
  withTransaction: jest.fn(),
}));

jest.unstable_mockModule('../services/cacheService.js', () => ({
  cacheService: {
    get: jest.fn<() => Promise<null>>().mockResolvedValue(null),
    set: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    delete: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    ping: jest.fn<() => Promise<string>>().mockResolvedValue('ok'),
  },
}));

jest.unstable_mockModule('../services/sorobanService.js', () => ({
  sorobanService: {
    buildRequestLoanTx: jest.fn<() => Promise<unknown>>(),
    buildRepayTx: jest.fn<() => Promise<unknown>>(),
    submitSignedTx: jest.fn<() => Promise<unknown>>(),
    getWithdrawalCooldownLedgers: jest.fn<() => Promise<number>>().mockResolvedValue(0),
    ping: jest.fn<() => Promise<string>>().mockResolvedValue('ok'),
  },
}));

const {
  computeCohortAnalytics,
  MIN_COHORT_SIZE,
  MAX_COHORT_FILTERS,
  APPROVED_COHORT_DIMENSIONS,
  UnapprovedCohortDimensionError,
  TooManyCohortFiltersError,
} = await import('../services/cohortAnalyticsService.js');

const { default: app } = await import('../app.js');

afterAll(() => {
  delete process.env.JWT_SECRET;
  delete process.env.ADMIN_WALLETS;
});

// ── Helpers ────────────────────────────────────────────────────────────────────

const adminBearer = `Bearer ${generateJwtToken(ADMIN_USER)}`;
const regularBearer = `Bearer ${generateJwtToken(REGULAR_USER)}`;

const FROM = new Date('2026-01-01T00:00:00Z');
const TO = new Date('2026-06-30T00:00:00Z');

/** Build a fake DB row that computeCohortAnalytics expects from its query. */
function fakeRow(dimValue: string, count: number, avgOrigination = '1000000', avgRepaid = '500000', defaultRate = 0.05) {
  return {
    dim_value: dimValue,
    member_count: count,
    avg_origination: avgOrigination,
    avg_repaid: avgRepaid,
    default_rate: defaultRate,
  };
}

// ── Service unit tests ─────────────────────────────────────────────────────────

describe('cohortAnalyticsService — approved-dimension allowlist (#734)', () => {
  it('accepts all APPROVED_COHORT_DIMENSIONS', async () => {
    for (const dim of APPROVED_COHORT_DIMENSIONS) {
      mockQuery.mockResolvedValue({ rows: [] });
      await expect(computeCohortAnalytics(dim, [], FROM, TO)).resolves.toBeDefined();
    }
  });

  it('rejects an unapproved dimension', async () => {
    await expect(
      computeCohortAnalytics('gender' as never, [], FROM, TO),
    ).rejects.toBeInstanceOf(UnapprovedCohortDimensionError);
  });

  it('error code is UNAPPROVED_COHORT_DIMENSION', async () => {
    try {
      await computeCohortAnalytics('nationality' as never, [], FROM, TO);
    } catch (err) {
      expect((err as UnapprovedCohortDimensionError).code).toBe('UNAPPROVED_COHORT_DIMENSION');
    }
  });

  it('never issues a SQL query for unapproved dimensions', async () => {
    mockQuery.mockClear();
    try {
      await computeCohortAnalytics('address' as never, [], FROM, TO);
    } catch {
      // expected
    }
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe('cohortAnalyticsService — filter-count guard (#734)', () => {
  it(`rejects more than ${MAX_COHORT_FILTERS} simultaneous filters`, async () => {
    const tooManyFilters = [
      { dimension: 'score_tier' as const, value: 'A' },
      { dimension: 'corridor' as const, value: 'USD-NGN' },
      { dimension: 'loan_status' as const, value: 'active' },
    ];
    await expect(
      computeCohortAnalytics('score_tier', tooManyFilters, FROM, TO),
    ).rejects.toBeInstanceOf(TooManyCohortFiltersError);
  });

  it('error code is TOO_MANY_COHORT_FILTERS', async () => {
    const filters = Array.from({ length: MAX_COHORT_FILTERS + 1 }, (_, i) => ({
      dimension: 'score_tier' as const,
      value: String(i),
    }));
    try {
      await computeCohortAnalytics('score_tier', filters, FROM, TO);
    } catch (err) {
      expect((err as TooManyCohortFiltersError).code).toBe('TOO_MANY_COHORT_FILTERS');
    }
  });

  it('never issues SQL for over-filter requests', async () => {
    mockQuery.mockClear();
    const tooMany = Array.from({ length: MAX_COHORT_FILTERS + 1 }, (_, i) => ({
      dimension: 'score_tier' as const,
      value: String(i),
    }));
    try {
      await computeCohortAnalytics('score_tier', tooMany, FROM, TO);
    } catch {
      // expected
    }
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it(`accepts exactly ${MAX_COHORT_FILTERS} filters (boundary)`, async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    const exactFilters = [
      { dimension: 'corridor' as const, value: 'USD-NGN' },
      { dimension: 'loan_status' as const, value: 'active' },
    ];
    await expect(
      computeCohortAnalytics('score_tier', exactFilters, FROM, TO),
    ).resolves.toBeDefined();
  });
});

describe('cohortAnalyticsService — privacy suppression (#734)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('suppresses segments below MIN_COHORT_SIZE', async () => {
    mockQuery.mockResolvedValue({
      rows: [
        fakeRow('A', MIN_COHORT_SIZE + 2),         // above threshold → not suppressed
        fakeRow('B', MIN_COHORT_SIZE - 1),          // below threshold → suppressed
        fakeRow('C', 1),                             // well below → suppressed
      ],
    });

    const result = await computeCohortAnalytics('score_tier', [], FROM, TO);

    const segA = result.segments.find((s) => s.dimensionValues['score_tier'] === 'A')!;
    const segB = result.segments.find((s) => s.dimensionValues['score_tier'] === 'B')!;
    const segC = result.segments.find((s) => s.dimensionValues['score_tier'] === 'C')!;

    expect(segA.suppressedForPrivacy).toBe(false);
    expect(segA.count).toBe(MIN_COHORT_SIZE + 2);
    expect(segA.avgOriginationAmountMinorUnits).not.toBeNull();

    expect(segB.suppressedForPrivacy).toBe(true);
    expect(segB.count).toBeNull();
    expect(segB.avgOriginationAmountMinorUnits).toBeNull();
    expect(segB.avgRepaidAmountMinorUnits).toBeNull();
    expect(segB.defaultRate).toBeNull();

    expect(segC.suppressedForPrivacy).toBe(true);
    expect(segC.count).toBeNull();
  });

  it(`segment at exactly MIN_COHORT_SIZE (${MIN_COHORT_SIZE}) is NOT suppressed`, async () => {
    mockQuery.mockResolvedValue({
      rows: [fakeRow('A', MIN_COHORT_SIZE)],
    });

    const result = await computeCohortAnalytics('score_tier', [], FROM, TO);
    const seg = result.segments[0]!;
    expect(seg.suppressedForPrivacy).toBe(false);
    expect(seg.count).toBe(MIN_COHORT_SIZE);
  });

  it(`segment at exactly MIN_COHORT_SIZE - 1 is suppressed`, async () => {
    mockQuery.mockResolvedValue({
      rows: [fakeRow('A', MIN_COHORT_SIZE - 1)],
    });

    const result = await computeCohortAnalytics('score_tier', [], FROM, TO);
    const seg = result.segments[0]!;
    expect(seg.suppressedForPrivacy).toBe(true);
    expect(seg.count).toBeNull();
  });

  it('suppressedSegments count matches actual suppressed count', async () => {
    mockQuery.mockResolvedValue({
      rows: [
        fakeRow('A', MIN_COHORT_SIZE + 10),
        fakeRow('B', 1),
        fakeRow('C', 2),
        fakeRow('D', MIN_COHORT_SIZE),
      ],
    });

    const result = await computeCohortAnalytics('score_tier', [], FROM, TO);
    expect(result.suppressedSegments).toBe(2); // B and C are suppressed
    expect(result.totalSegments).toBe(4);
  });

  it('single-member segment is always suppressed', async () => {
    mockQuery.mockResolvedValue({ rows: [fakeRow('USD-NGN', 1)] });
    const result = await computeCohortAnalytics('corridor', [], FROM, TO);
    expect(result.segments[0]!.suppressedForPrivacy).toBe(true);
  });

  it('empty result set returns zero segments', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    const result = await computeCohortAnalytics('loan_status', [], FROM, TO);
    expect(result.segments).toHaveLength(0);
    expect(result.suppressedSegments).toBe(0);
  });

  it('suppressed segments never leak raw count', async () => {
    mockQuery.mockResolvedValue({
      rows: [fakeRow('D', 2)],
    });
    const result = await computeCohortAnalytics('score_tier', [], FROM, TO);
    const seg = result.segments[0]!;
    expect(seg.count).toBeNull();
    expect(seg.avgOriginationAmountMinorUnits).toBeNull();
    expect(seg.avgRepaidAmountMinorUnits).toBeNull();
    expect(seg.defaultRate).toBeNull();
  });
});

describe('cohortAnalyticsService — money-unit invariants (#734)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('avgOriginationAmountMinorUnits is an exact integer string', async () => {
    mockQuery.mockResolvedValue({
      rows: [fakeRow('B', MIN_COHORT_SIZE + 5, '7500000', '3000000', 0.1)],
    });
    const result = await computeCohortAnalytics('score_tier', [], FROM, TO);
    const seg = result.segments[0]!;
    expect(seg.avgOriginationAmountMinorUnits).not.toBeNull();
    expect(/^-?\d+$/.test(seg.avgOriginationAmountMinorUnits!)).toBe(true);
  });

  it('avgRepaidAmountMinorUnits is an exact integer string', async () => {
    mockQuery.mockResolvedValue({
      rows: [fakeRow('A', MIN_COHORT_SIZE + 3, '8000000', '4000000', 0.0)],
    });
    const result = await computeCohortAnalytics('score_tier', [], FROM, TO);
    const seg = result.segments[0]!;
    expect(seg.avgRepaidAmountMinorUnits).not.toBeNull();
    expect(/^-?\d+$/.test(seg.avgRepaidAmountMinorUnits!)).toBe(true);
  });

  it('defaultRate is a decimal in [0, 1], never a percentage', async () => {
    mockQuery.mockResolvedValue({
      rows: [fakeRow('A', MIN_COHORT_SIZE + 5, '1000000', '500000', 0.08)],
    });
    const result = await computeCohortAnalytics('score_tier', [], FROM, TO);
    const seg = result.segments[0]!;
    expect(seg.defaultRate).not.toBeNull();
    expect(seg.defaultRate!).toBeGreaterThanOrEqual(0);
    expect(seg.defaultRate!).toBeLessThanOrEqual(1);
  });
});

describe('cohortAnalyticsService — idempotency (#734)', () => {
  it('repeated identical queries return the same shape', async () => {
    mockQuery.mockResolvedValue({
      rows: [fakeRow('A', MIN_COHORT_SIZE + 2)],
    });

    const r1 = await computeCohortAnalytics('score_tier', [], FROM, TO);
    const r2 = await computeCohortAnalytics('score_tier', [], FROM, TO);

    expect(r1.segments.length).toBe(r2.segments.length);
    expect(r1.segments[0]!.suppressedForPrivacy).toBe(r2.segments[0]!.suppressedForPrivacy);
    expect(r1.minCohortSize).toBe(r2.minCohortSize);
  });
});

describe('cohortAnalyticsService — result metadata (#734)', () => {
  it('result includes from, to, dimension, and minCohortSize', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    const result = await computeCohortAnalytics('loan_status', [], FROM, TO);
    expect(result.dimension).toBe('loan_status');
    expect(result.from).toBe(FROM.toISOString());
    expect(result.to).toBe(TO.toISOString());
    expect(result.minCohortSize).toBe(MIN_COHORT_SIZE);
  });

  it('result includes applied filters', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    const filters = [{ dimension: 'corridor' as const, value: 'USD-NGN' }];
    const result = await computeCohortAnalytics('score_tier', filters, FROM, TO);
    expect(result.filters).toEqual(filters);
  });
});

// ── HTTP route tests ───────────────────────────────────────────────────────────

describe('GET /api/v1/analytics/cohort — HTTP integration (#734)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('returns 401 for unauthenticated requests', async () => {
    const res = await request(app).get('/api/v1/analytics/cohort?dimension=score_tier');
    expect(res.status).toBe(401);
  });

  it('returns 403 for a regular user (insufficient role)', async () => {
    const res = await request(app)
      .get('/api/v1/analytics/cohort?dimension=score_tier')
      .set('Authorization', regularBearer);
    // regular (borrower) user lacks admin role
    expect(res.status).toBe(403);
  });

  it('returns 400 for an unapproved dimension', async () => {
    const res = await request(app)
      .get('/api/v1/analytics/cohort?dimension=gender')
      .set('Authorization', adminBearer);
    expect(res.status).toBe(400);
  });

  it('returns 400 when dimension is missing', async () => {
    const res = await request(app)
      .get('/api/v1/analytics/cohort')
      .set('Authorization', adminBearer);
    expect(res.status).toBe(400);
  });

  it('returns 400 when too many filters are provided', async () => {
    const res = await request(app)
      .get('/api/v1/analytics/cohort?dimension=score_tier&filter=corridor:USD-NGN&filter=loan_status:active&filter=origination_month:2026-01')
      .set('Authorization', adminBearer);
    expect(res.status).toBe(400);
  });

  it('returns 200 with correct shape for an approved dimension', async () => {
    mockQuery.mockResolvedValue({
      rows: [
        fakeRow('A', MIN_COHORT_SIZE + 10),
        fakeRow('B', MIN_COHORT_SIZE - 1),  // suppressed
      ],
    });
    const res = await request(app)
      .get('/api/v1/analytics/cohort?dimension=score_tier')
      .set('Authorization', adminBearer);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);

    const data = res.body.data;
    expect(data.dimension).toBe('score_tier');
    expect(typeof data.minCohortSize).toBe('number');
    expect(Array.isArray(data.segments)).toBe(true);
    expect(data.suppressedSegments).toBe(1);
  });

  it('suppressed segments in the HTTP response have null metrics', async () => {
    mockQuery.mockResolvedValue({
      rows: [fakeRow('D', 2)],
    });
    const res = await request(app)
      .get('/api/v1/analytics/cohort?dimension=score_tier')
      .set('Authorization', adminBearer);

    expect(res.status).toBe(200);
    const seg = res.body.data.segments[0];
    expect(seg.suppressedForPrivacy).toBe(true);
    expect(seg.count).toBeNull();
    expect(seg.avgOriginationAmountMinorUnits).toBeNull();
    expect(seg.avgRepaidAmountMinorUnits).toBeNull();
    expect(seg.defaultRate).toBeNull();
  });

  it('dependency failure (DB error) returns 500 without SQL in body', async () => {
    mockQuery.mockRejectedValue(new Error('DB connection lost'));

    const res = await request(app)
      .get('/api/v1/analytics/cohort?dimension=loan_status')
      .set('Authorization', adminBearer);

    expect(res.status).toBe(500);
    // Error body must not contain raw SQL
    const bodyStr = JSON.stringify(res.body);
    expect(bodyStr).not.toMatch(/SELECT|FROM|WHERE/i);
  });

  it('response conforms to the documented schema', async () => {
    mockQuery.mockResolvedValue({
      rows: [fakeRow('active', MIN_COHORT_SIZE + 3)],
    });

    const cohortResponseSchema = z.object({
      success: z.literal(true),
      data: z.object({
        dimension: z.string(),
        filters: z.array(z.object({ dimension: z.string(), value: z.string() })),
        from: z.string(),
        to: z.string(),
        minCohortSize: z.number().int().nonnegative(),
        totalSegments: z.number().int().nonnegative(),
        suppressedSegments: z.number().int().nonnegative(),
        segments: z.array(
          z.object({
            dimensionValues: z.record(z.string()),
            count: z.number().int().nonnegative().nullable(),
            suppressedForPrivacy: z.boolean(),
            avgOriginationAmountMinorUnits: z.string().nullable(),
            avgRepaidAmountMinorUnits: z.string().nullable(),
            defaultRate: z.number().nullable(),
          }),
        ),
      }),
    });

    const res = await request(app)
      .get('/api/v1/analytics/cohort?dimension=loan_status')
      .set('Authorization', adminBearer);

    expect(res.status).toBe(200);
    const parsed = cohortResponseSchema.safeParse(res.body);
    if (!parsed.success) {
      throw new Error(
        'Schema violation: ' +
          parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
      );
    }
  });

  it('filters accepted via query param reduce segments', async () => {
    // The mock just returns its fixed rows — we verify the filter is forwarded
    mockQuery.mockResolvedValue({
      rows: [fakeRow('USD-NGN', MIN_COHORT_SIZE + 5)],
    });
    const res = await request(app)
      .get('/api/v1/analytics/cohort?dimension=score_tier&filter=corridor:USD-NGN')
      .set('Authorization', adminBearer);

    expect(res.status).toBe(200);
    expect(res.body.data.filters).toEqual([{ dimension: 'corridor', value: 'USD-NGN' }]);
  });

  it('repeated identical requests return identical shapes (idempotent)', async () => {
    mockQuery.mockResolvedValue({
      rows: [fakeRow('A', MIN_COHORT_SIZE + 5)],
    });

    const r1 = await request(app)
      .get('/api/v1/analytics/cohort?dimension=score_tier')
      .set('Authorization', adminBearer);
    const r2 = await request(app)
      .get('/api/v1/analytics/cohort?dimension=score_tier')
      .set('Authorization', adminBearer);

    expect(r1.status).toBe(r2.status);
    expect(r1.body.data.suppressedSegments).toBe(r2.body.data.suppressedSegments);
    expect(r1.body.data.totalSegments).toBe(r2.body.data.totalSegments);
  });
});

// ── Re-identification proof ────────────────────────────────────────────────────

describe('cohortAnalytics — re-identification proof (#734)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('a 2-filter query that narrows to 1 member still returns null metrics', async () => {
    // Even with 2 filters, if the resulting segment has < MIN_COHORT_SIZE members
    // it must be fully suppressed.
    mockQuery.mockResolvedValue({
      rows: [fakeRow('A', 1)],  // 1 member after 2-dimension filter → suppressed
    });

    const result = await computeCohortAnalytics(
      'score_tier',
      [
        { dimension: 'corridor', value: 'USD-NGN' },
        { dimension: 'loan_status', value: 'active' },
      ],
      FROM,
      TO,
    );

    const seg = result.segments[0]!;
    expect(seg.suppressedForPrivacy).toBe(true);
    expect(seg.count).toBeNull();
    expect(seg.avgOriginationAmountMinorUnits).toBeNull();
  });

  it('the approved-cohort allowlist prevents querying unapproved demographic dimensions', async () => {
    // These dimensions would be re-identification risks and must never be queryable
    const disallowedDimensions = [
      'gender', 'age', 'ethnicity', 'nationality', 'phone_number',
      'email', 'ip_address', 'device_id', 'postal_code',
    ];
    for (const dim of disallowedDimensions) {
      await expect(
        computeCohortAnalytics(dim as never, [], FROM, TO),
      ).rejects.toBeInstanceOf(UnapprovedCohortDimensionError);
    }
  });

  it('filter values are parameterised (not interpolated into SQL)', async () => {
    // We verify that the value "'; DROP TABLE loan_history;--" is passed as a
    // parameter, not interpolated. If it were interpolated the query would be
    // malformed (or destructive). The mock receives the SQL and params separately.
    const injectionAttempt = "'; DROP TABLE loan_history;--";
    mockQuery.mockResolvedValue({ rows: [] });

    await computeCohortAnalytics(
      'score_tier',
      [{ dimension: 'corridor', value: injectionAttempt }],
      FROM,
      TO,
    );

    // The SQL string should NOT contain the injection attempt literally
    const sqlCall = mockQuery.mock.calls[0];
    expect(typeof sqlCall?.[0]).toBe('string');
    expect(String(sqlCall?.[0])).not.toContain(injectionAttempt);

    // The injection attempt should appear only as a bound parameter
    const params = sqlCall?.[1] as unknown[];
    expect(params.some((p) => p === injectionAttempt)).toBe(true);
  });
});
