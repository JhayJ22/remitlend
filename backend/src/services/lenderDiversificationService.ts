import { query } from '../db/connection.js';

export type BorrowerRiskBand = 'low' | 'medium' | 'high';
export type MaturityBucket = '0-30d' | '31-90d' | '91-180d' | '180d+';
export type BucketDataStatus = 'ok' | 'zero_exposure' | 'missing_data';

export const KNOWN_RISK_BANDS: readonly BorrowerRiskBand[] = ['low', 'medium', 'high'];
export const KNOWN_MATURITY_BUCKETS: readonly MaturityBucket[] = [
  '0-30d',
  '31-90d',
  '91-180d',
  '180d+',
];

export interface AuthoritativeLenderPosition {
  poolId: string | null;
  poolLabel?: string | null;
  assetCode: string | null;
  exposureStroops: string;
  borrowerRiskBand: BorrowerRiskBand | null;
  maturityBucket: MaturityBucket | null;
}

export interface ConcentrationThresholds {
  maxSingleAssetShareBps: number;
  maxSinglePoolShareBps: number;
  maxHighRiskShareBps: number;
  maxLongMaturityShareBps: number;
}

export const DEFAULT_CONCENTRATION_THRESHOLDS: ConcentrationThresholds = {
  maxSingleAssetShareBps: 5000,
  maxSinglePoolShareBps: 4000,
  maxHighRiskShareBps: 2500,
  maxLongMaturityShareBps: 3000,
};

export interface DiversificationBucket {
  key: string;
  label: string;
  exposureStroops: string;
  shareBps: number;
  positionCount: number;
  status: BucketDataStatus;
  thresholdBps: number | null;
  exceedsThreshold: boolean;
  headroomBps: number | null;
}

export interface ConcentrationAlert {
  dimension: 'asset' | 'pool' | 'borrowerRiskBand' | 'maturity';
  key: string;
  kind: 'THRESHOLD_EXCEEDED' | 'MISSING_DATA';
  message: string;
}

export interface PortfolioDiversificationReport {
  lenderAddress: string;
  totalExposureStroops: string;
  positionCount: number;
  thresholds: ConcentrationThresholds;
  byAsset: DiversificationBucket[];
  byPool: DiversificationBucket[];
  byBorrowerRiskBand: DiversificationBucket[];
  byMaturity: DiversificationBucket[];
  concentrationAlerts: ConcentrationAlert[];
  assumptions: string[];
}

export class LenderDiversificationError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'LenderDiversificationError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export type DiversificationQueryFn = (
  text: string,
  values?: unknown[],
) => Promise<{ rows: Array<Record<string, unknown>> }>;

const BPS_DENOMINATOR = 10_000n;
const MISSING_KEY = '__MISSING_DATA__';

function parseExactNonNegativeStroops(raw: string, field: string): bigint {
  if (!/^\d+$/.test(raw)) {
    throw new LenderDiversificationError(
      400,
      'INVALID_STROOPS_AMOUNT',
      `${field} must be a non-negative exact integer string`,
    );
  }
  return BigInt(raw);
}

function computeShareBps(exposure: bigint, total: bigint): number {
  if (total <= 0n || exposure <= 0n) return 0;
  return Number((exposure * BPS_DENOMINATOR) / total);
}

function aggregateDimension(params: {
  dimension: ConcentrationAlert['dimension'];
  positions: ReadonlyArray<AuthoritativeLenderPosition>;
  totalExposure: bigint;
  extractKey: (p: AuthoritativeLenderPosition) => { key: string | null; label?: string };
  fixedKeys?: ReadonlyArray<string>;
  getThresholdBps: (key: string) => number | null;
}): { buckets: DiversificationBucket[]; alerts: ConcentrationAlert[] } {
  const map = new Map<
    string,
    { label: string; exposure: bigint; count: number; isMissing: boolean }
  >();

  for (const fk of params.fixedKeys ?? []) {
    map.set(fk, { label: fk, exposure: 0n, count: 0, isMissing: false });
  }

  for (const pos of params.positions) {
    const exposure = parseExactNonNegativeStroops(pos.exposureStroops, 'exposureStroops');
    const extracted = params.extractKey(pos);
    const isMissing = extracted.key === null || extracted.key.trim() === '';
    const mapKey = isMissing ? MISSING_KEY : extracted.key!.trim();
    const label = isMissing ? 'Missing / Unclassified Data' : (extracted.label ?? mapKey);

    const existing = map.get(mapKey);
    if (existing) {
      existing.exposure += exposure;
      existing.count += 1;
    } else {
      map.set(mapKey, { label, exposure, count: 1, isMissing });
    }
  }

  const buckets: DiversificationBucket[] = [];
  const alerts: ConcentrationAlert[] = [];

  for (const [key, entry] of map.entries()) {
    const shareBps = computeShareBps(entry.exposure, params.totalExposure);
    const status: BucketDataStatus = entry.isMissing
      ? 'missing_data'
      : entry.exposure === 0n
        ? 'zero_exposure'
        : 'ok';

    const thresholdBps = entry.isMissing ? null : params.getThresholdBps(key);
    const exceedsThreshold = thresholdBps !== null && shareBps > thresholdBps;
    const headroomBps = thresholdBps !== null ? thresholdBps - shareBps : null;

    buckets.push({
      key,
      label: entry.label,
      exposureStroops: entry.exposure.toString(),
      shareBps,
      positionCount: entry.count,
      status,
      thresholdBps,
      exceedsThreshold,
      headroomBps,
    });

    if (entry.isMissing) {
      alerts.push({
        dimension: params.dimension,
        key,
        kind: 'MISSING_DATA',
        message: `${entry.count} position(s) (${entry.exposure.toString()} stroops) lack ${params.dimension} classification.`,
      });
    } else if (exceedsThreshold && thresholdBps !== null) {
      alerts.push({
        dimension: params.dimension,
        key,
        kind: 'THRESHOLD_EXCEEDED',
        message: `${params.dimension} "${entry.label}" share (${shareBps} bps) exceeds concentration threshold (${thresholdBps} bps).`,
      });
    }
  }

  return { buckets, alerts };
}

export function computePortfolioDiversification(params: {
  lenderAddress: string;
  positions: ReadonlyArray<AuthoritativeLenderPosition>;
  thresholds?: Partial<ConcentrationThresholds>;
}): PortfolioDiversificationReport {
  const thresholds: ConcentrationThresholds = {
    ...DEFAULT_CONCENTRATION_THRESHOLDS,
    ...params.thresholds,
  };

  let totalExposure = 0n;
  for (const pos of params.positions) {
    totalExposure += parseExactNonNegativeStroops(pos.exposureStroops, 'exposureStroops');
  }

  const assetAgg = aggregateDimension({
    dimension: 'asset',
    positions: params.positions,
    totalExposure,
    extractKey: (p) => ({ key: p.assetCode ? p.assetCode.toUpperCase() : null }),
    getThresholdBps: () => thresholds.maxSingleAssetShareBps,
  });

  const poolAgg = aggregateDimension({
    dimension: 'pool',
    positions: params.positions,
    totalExposure,
    extractKey: (p) => ({
      key: p.poolId,
      label: p.poolLabel ?? p.poolId ?? undefined,
    }),
    getThresholdBps: () => thresholds.maxSinglePoolShareBps,
  });

  const riskAgg = aggregateDimension({
    dimension: 'borrowerRiskBand',
    positions: params.positions,
    totalExposure,
    extractKey: (p) => ({ key: p.borrowerRiskBand }),
    fixedKeys: KNOWN_RISK_BANDS,
    getThresholdBps: (key) => (key === 'high' ? thresholds.maxHighRiskShareBps : null),
  });

  const maturityAgg = aggregateDimension({
    dimension: 'maturity',
    positions: params.positions,
    totalExposure,
    extractKey: (p) => ({ key: p.maturityBucket }),
    fixedKeys: KNOWN_MATURITY_BUCKETS,
    getThresholdBps: (key) => (key === '180d+' ? thresholds.maxLongMaturityShareBps : null),
  });

  return {
    lenderAddress: params.lenderAddress,
    totalExposureStroops: totalExposure.toString(),
    positionCount: params.positions.length,
    thresholds,
    byAsset: assetAgg.buckets,
    byPool: poolAgg.buckets,
    byBorrowerRiskBand: riskAgg.buckets,
    byMaturity: maturityAgg.buckets,
    concentrationAlerts: [
      ...assetAgg.alerts,
      ...poolAgg.alerts,
      ...riskAgg.alerts,
      ...maturityAgg.alerts,
    ],
    assumptions: [
      'Exposures are aggregated in exact integer stroops from authoritative depositor positions.',
      'Zero exposure (0 stroops in a known classification) is explicitly distinguished from missing_data (unclassified positions).',
    ],
  };
}

export class LenderDiversificationService {
  private readonly queryFn: DiversificationQueryFn;

  constructor(queryFn?: DiversificationQueryFn) {
    this.queryFn = queryFn ?? ((text, values = []) => query(text, values));
  }

  async getPortfolioDiversification(
    lenderAddress: string,
    thresholds?: Partial<ConcentrationThresholds>,
  ): Promise<PortfolioDiversificationReport> {
    const result = await this.queryFn(
      `SELECT
         COALESCE(pool_id, 'default-pool') AS pool_id,
         pool_label,
         asset_code,
         borrower_risk_band,
         maturity_bucket,
         (
           COALESCE(SUM(CASE WHEN event_type = 'Deposit' THEN CAST(amount AS NUMERIC) ELSE 0 END), 0)
           - COALESCE(SUM(CASE WHEN event_type = 'Withdraw' THEN CAST(amount AS NUMERIC) ELSE 0 END), 0)
         )::bigint::text AS exposure_stroops
       FROM contract_events
       WHERE address = $1
         AND event_type IN ('Deposit', 'Withdraw')
       GROUP BY pool_id, pool_label, asset_code, borrower_risk_band, maturity_bucket
       HAVING (
         COALESCE(SUM(CASE WHEN event_type = 'Deposit' THEN CAST(amount AS NUMERIC) ELSE 0 END), 0)
         - COALESCE(SUM(CASE WHEN event_type = 'Withdraw' THEN CAST(amount AS NUMERIC) ELSE 0 END), 0)
       ) > 0`,
      [lenderAddress],
    );

    const positions: AuthoritativeLenderPosition[] = result.rows.map((row) => ({
      poolId: row.pool_id ? String(row.pool_id) : null,
      poolLabel: row.pool_label ? String(row.pool_label) : null,
      assetCode: row.asset_code ? String(row.asset_code) : null,
      exposureStroops: String(row.exposure_stroops ?? '0'),
      borrowerRiskBand: (row.borrower_risk_band as BorrowerRiskBand | null) ?? null,
      maturityBucket: (row.maturity_bucket as MaturityBucket | null) ?? null,
    }));

    return computePortfolioDiversification({
      lenderAddress,
      positions,
      thresholds,
    });
  }
}

export const lenderDiversificationService = new LenderDiversificationService();
