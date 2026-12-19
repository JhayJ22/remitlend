import { createHash } from 'node:crypto';

export const LENDER_PORTFOLIO_EXPORT_SCHEMA_VERSION = '1.0.0';

export interface LenderPortfolioPosition {
  positionId: string;
  poolId: string;
  poolLabel: string;
  assetCode: string;
  shares: string;
  depositedStroops: string;
  currentValueStroops: string;
  accruedYieldStroops: string;
  updatedAtLedger: number;
}

export interface LenderPortfolioExportFilter {
  poolId?: string;
  assetCode?: string;
  minShares?: bigint;
}

export interface LenderPortfolioExportProvenance {
  schemaVersion: string;
  lenderAddress: string;
  generatedAtIso: string;
  snapshotLedger: number;
  filters: {
    poolId: string | null;
    assetCode: string | null;
    minShares: string | null;
  };
  rowCount: number;
  sha256Digest: string;
}

export interface LenderPortfolioJsonExport {
  provenance: LenderPortfolioExportProvenance;
  positions: LenderPortfolioPosition[];
}

export interface LenderPortfolioCsvExport {
  provenance: LenderPortfolioExportProvenance;
  csv: string;
}

function assertExactIntegerString(value: string, fieldName: string): void {
  if (!/^-?\d+$/.test(value)) {
    throw new Error(`EXACT_INTEGER_REQUIRED:${fieldName}`);
  }
}

/**
 * Escape untrusted CSV cell values for RFC-4180 compliance and neutralize
 * spreadsheet formula injection prefixes (`=`, `+`, `-`, `@`, tab, CR).
 */
export function escapeCsvCell(raw: string): string {
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function filterLenderPositions(
  positions: ReadonlyArray<LenderPortfolioPosition>,
  filter: LenderPortfolioExportFilter = {},
): LenderPortfolioPosition[] {
  const out: LenderPortfolioPosition[] = [];
  for (const p of positions) {
    assertExactIntegerString(p.shares, 'shares');
    assertExactIntegerString(p.depositedStroops, 'depositedStroops');
    assertExactIntegerString(p.currentValueStroops, 'currentValueStroops');
    assertExactIntegerString(p.accruedYieldStroops, 'accruedYieldStroops');

    if (filter.poolId !== undefined && p.poolId !== filter.poolId) continue;
    if (filter.assetCode !== undefined && p.assetCode !== filter.assetCode) continue;
    if (filter.minShares !== undefined && BigInt(p.shares) < filter.minShares) continue;
    out.push({ ...p });
  }
  return out;
}

function buildProvenance(
  lenderAddress: string,
  generatedAtIso: string,
  snapshotLedger: number,
  filter: LenderPortfolioExportFilter,
  positions: ReadonlyArray<LenderPortfolioPosition>,
): LenderPortfolioExportProvenance {
  const digest = createHash('sha256')
    .update(JSON.stringify({ lenderAddress, snapshotLedger, positions }))
    .digest('hex');

  return {
    schemaVersion: LENDER_PORTFOLIO_EXPORT_SCHEMA_VERSION,
    lenderAddress,
    generatedAtIso,
    snapshotLedger,
    filters: {
      poolId: filter.poolId ?? null,
      assetCode: filter.assetCode ?? null,
      minShares: filter.minShares !== undefined ? filter.minShares.toString() : null,
    },
    rowCount: positions.length,
    sha256Digest: digest,
  };
}

export function exportLenderPortfolioJson(params: {
  lenderAddress: string;
  positions: ReadonlyArray<LenderPortfolioPosition>;
  filter?: LenderPortfolioExportFilter;
  generatedAtIso: string;
  snapshotLedger: number;
}): LenderPortfolioJsonExport {
  const filter = params.filter ?? {};
  const filtered = filterLenderPositions(params.positions, filter);
  const provenance = buildProvenance(
    params.lenderAddress,
    params.generatedAtIso,
    params.snapshotLedger,
    filter,
    filtered,
  );
  return { provenance, positions: filtered };
}

export function exportLenderPortfolioCsv(params: {
  lenderAddress: string;
  positions: ReadonlyArray<LenderPortfolioPosition>;
  filter?: LenderPortfolioExportFilter;
  generatedAtIso: string;
  snapshotLedger: number;
}): LenderPortfolioCsvExport {
  const filter = params.filter ?? {};
  const filtered = filterLenderPositions(params.positions, filter);
  const provenance = buildProvenance(
    params.lenderAddress,
    params.generatedAtIso,
    params.snapshotLedger,
    filter,
    filtered,
  );

  const header = [
    'position_id',
    'pool_id',
    'pool_label',
    'asset_code',
    'shares',
    'deposited_stroops',
    'current_value_stroops',
    'accrued_yield_stroops',
    'updated_at_ledger',
    'schema_version',
    'snapshot_ledger',
    'generated_at_iso',
  ].join(',');

  const rows = filtered.map((p) =>
    [
      escapeCsvCell(p.positionId),
      escapeCsvCell(p.poolId),
      escapeCsvCell(p.poolLabel),
      escapeCsvCell(p.assetCode),
      escapeCsvCell(p.shares),
      escapeCsvCell(p.depositedStroops),
      escapeCsvCell(p.currentValueStroops),
      escapeCsvCell(p.accruedYieldStroops),
      String(p.updatedAtLedger),
      escapeCsvCell(provenance.schemaVersion),
      String(provenance.snapshotLedger),
      escapeCsvCell(provenance.generatedAtIso),
    ].join(','),
  );

  return {
    provenance,
    csv: [header, ...rows].join('\n'),
  };
}
