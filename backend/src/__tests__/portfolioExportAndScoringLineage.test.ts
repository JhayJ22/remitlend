import {
  escapeCsvCell,
  exportLenderPortfolioCsv,
  exportLenderPortfolioJson,
  type LenderPortfolioPosition,
} from '../services/lenderPortfolioExportService.js';
import { evaluateRetentionSweep } from '../services/scoreDataRetentionService.js';
import {
  ScoreCorrectionPropagationService,
  type ActiveLoanApplicationState,
  type HistoricalSnapshotAnnotation,
} from '../services/scoreCorrectionPropagationService.js';
import {
  attachDecisionFactorProvenance,
  summarizeProvenanceQuality,
} from '../services/decisionFactorProvenanceService.js';

describe('Lender portfolio export & scoring retention, correction propagation, and provenance (#695, #697, #698, #699)', () => {
  test('CSV and JSON exports share filtered dataset, escape untrusted cells, and preserve exact integer stroops', () => {
    const positions: LenderPortfolioPosition[] = [
      {
        positionId: 'pos-1',
        poolId: 'pool-usdc',
        poolLabel: '=HYPERLINK("https://evil.test","USDC Pool")',
        assetCode: 'USDC',
        shares: '10000000',
        depositedStroops: '10000000',
        currentValueStroops: '10500000',
        accruedYieldStroops: '500000',
        updatedAtLedger: 500,
      },
      {
        positionId: 'pos-2',
        poolId: 'pool-xlm',
        poolLabel: 'XLM Pool',
        assetCode: 'XLM',
        shares: '5000000',
        depositedStroops: '5000000',
        currentValueStroops: '5100000',
        accruedYieldStroops: '100000',
        updatedAtLedger: 505,
      },
    ];

    const jsonOut = exportLenderPortfolioJson({
      lenderAddress: 'GLENDER1',
      positions,
      filter: { assetCode: 'USDC' },
      generatedAtIso: '2026-02-01T00:00:00.000Z',
      snapshotLedger: 510,
    });
    const csvOut = exportLenderPortfolioCsv({
      lenderAddress: 'GLENDER1',
      positions,
      filter: { assetCode: 'USDC' },
      generatedAtIso: '2026-02-01T00:00:00.000Z',
      snapshotLedger: 510,
    });

    expect(jsonOut.positions).toHaveLength(1);
    expect(jsonOut.provenance.sha256Digest).toBe(csvOut.provenance.sha256Digest);
    expect(escapeCsvCell('=CMD()')).toBe("'=CMD()");
    expect(csvOut.csv).toContain("'=HYPERLINK");
    expect(csvOut.csv).toContain('10500000');
  });

  test('retention sweep deletes raw evidence, anonymizes features, and preserves minimal audit & legal holds', () => {
    const dayMs = 24 * 60 * 60 * 1000;
    const now = 1_800_000_000_000;
    const summary = evaluateRetentionSweep(
      [
        {
          recordId: 'raw-expired',
          borrowerId: 'u1',
          category: 'raw_evidence',
          purpose: 'underwriting_intake',
          createdAtMs: now - 100 * dayMs,
        },
        {
          recordId: 'raw-legal-hold',
          borrowerId: 'u1',
          category: 'raw_evidence',
          purpose: 'underwriting_intake',
          createdAtMs: now - 100 * dayMs,
          legalHold: true,
        },
        {
          recordId: 'feat-expired',
          borrowerId: 'u1',
          category: 'derived_features',
          purpose: 'active_credit_scoring',
          createdAtMs: now - 400 * dayMs,
        },
        {
          recordId: 'audit-old',
          borrowerId: 'u1',
          category: 'minimal_audit_records',
          purpose: 'regulatory_audit',
          createdAtMs: now - 3000 * dayMs,
        },
      ],
      now,
    );

    expect(summary.deletedIds).toEqual(['raw-expired']);
    expect(summary.anonymizedIds).toEqual(['feat-expired']);
    expect(summary.preservedAuditIds).toEqual(['raw-legal-hold', 'audit-old']);
  });

  test('correction propagation is idempotent and preserves historical snapshot immutability', () => {
    const svc = new ScoreCorrectionPropagationService();
    const apps: ActiveLoanApplicationState[] = [
      { applicationId: 'app-1', borrowerId: 'u1', status: 'in_review', requiresReassessment: false },
      { applicationId: 'app-2', borrowerId: 'u1', status: 'disbursed', requiresReassessment: false },
    ];
    const snaps: HistoricalSnapshotAnnotation[] = [
      { snapshotId: 'snap-1', borrowerId: 'u1', immutableScore: 640, supersededByCorrectionIds: [] },
    ];

    const event = {
      correctionId: 'corr-1',
      borrowerId: 'u1',
      sourceId: 'remit-feed-1',
      kind: 'revoked' as const,
      issuedBy: 'compliance-1',
      issuedAtIso: '2026-02-02T00:00:00.000Z',
    };

    const first = svc.propagateCorrection({
      event,
      activeApplications: apps,
      historicalSnapshots: snaps,
    });
    const replay = svc.propagateCorrection({
      event,
      activeApplications: apps,
      historicalSnapshots: snaps,
    });

    expect(first.idempotentReplay).toBe(false);
    expect(replay.idempotentReplay).toBe(true);
    expect(first.flaggedApplicationIds).toEqual(['app-1']);
    expect(apps[1]?.requiresReassessment).toBe(false);
    expect(snaps[0]?.immutableScore).toBe(640);
    expect(snaps[0]?.supersededByCorrectionIds).toEqual(['corr-1']);
    expect(svc.getFutureInput('u1', 'remit-feed-1')).toBeUndefined();
  });

  test('decision factor provenance distinguishes active, missing, and superseded sources', () => {
    const f1 = attachDecisionFactorProvenance({
      factorId: 'repayment',
      label: 'On-time repayments',
      points: 45,
      provenance: {
        sourceId: 'soroban:loan_manager:42',
        observedAtIso: '2026-02-01T10:00:00.000Z',
        transformationVersion: 'transform-v2.1',
        confidenceBps: 10_000,
        sourceStatus: 'active',
      },
    });
    const f2 = attachDecisionFactorProvenance({
      factorId: 'remittance',
      label: 'Remittance feed',
      points: 0,
      provenance: {
        sourceId: 'feed:missing',
        observedAtIso: null,
        transformationVersion: 'transform-v2.1',
        confidenceBps: 0,
        sourceStatus: 'missing',
      },
    });
    const f3 = attachDecisionFactorProvenance({
      factorId: 'income',
      label: 'Income verification',
      points: 15,
      provenance: {
        sourceId: 'doc:v1',
        observedAtIso: '2026-01-01T00:00:00.000Z',
        transformationVersion: 'transform-v2.0',
        confidenceBps: 8_000,
        sourceStatus: 'superseded',
        supersededBySourceId: 'doc:v2',
      },
    });

    expect(summarizeProvenanceQuality([f1, f2, f3])).toEqual({
      total: 3,
      activeCount: 1,
      missingCount: 1,
      supersededCount: 1,
    });
    expect(() =>
      attachDecisionFactorProvenance({
        factorId: 'bad',
        label: 'Bad',
        points: 10,
        provenance: {
          sourceId: 'doc:v1',
          observedAtIso: '2026-01-01T00:00:00.000Z',
          transformationVersion: 'v1',
          confidenceBps: 5_000,
          sourceStatus: 'superseded',
        },
      }),
    ).toThrow('SUPERSEDED_SOURCE_REQUIRES_REPLACEMENT_ID');
  });
});
