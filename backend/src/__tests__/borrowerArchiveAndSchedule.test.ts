import { jest } from '@jest/globals';

const mockQuery = jest.fn<(...args: unknown[]) => Promise<{ rows: unknown[] }>>();

jest.unstable_mockModule('../db/connection.js', () => ({
  query: mockQuery,
}));

const {
  BorrowerArchiveError,
  filterAndPaginateArchivedLoans,
  getBorrowerLoanArchive,
} = await import('../services/borrowerLoanArchiveService.js');

const {
  RepaymentSchedulePreviewError,
  acceptRepaymentSchedulePreview,
  clearRepaymentSchedulePreviewStoreForTests,
  generateRepaymentSchedulePreviews,
} = await import('../services/repaymentSchedulePreviewService.js');

describe('BorrowerLoanArchiveService (#680)', () => {
  const borrower = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
  const otherBorrower = 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';

  const sampleRecords = [
    {
      loanId: 101,
      borrowerAddress: borrower,
      authoritativeStatus: 'repaid' as const,
      principalStroops: 1_000_000_000n,
      interestStroops: 50_000_000n,
      totalRepaidStroops: 1_050_000_000n,
      settlementReference: {
        txHash: 'tx_repaid_101',
        ledger: 1200,
        settledAt: '2026-06-10T10:00:00.000Z',
        eventType: 'LoanRepaid',
      },
      approvedAt: '2026-05-10T10:00:00.000Z',
      closedAt: '2026-06-10T10:00:00.000Z',
      seq: '10',
    },
    {
      loanId: 102,
      borrowerAddress: borrower,
      authoritativeStatus: 'liquidated' as const,
      principalStroops: 2_000_000_000n,
      interestStroops: 0n,
      totalRepaidStroops: 1_500_000_000n,
      settlementReference: {
        txHash: 'tx_liq_102',
        ledger: 1250,
        settledAt: '2026-06-15T10:00:00.000Z',
        eventType: 'LoanLiquidated',
      },
      approvedAt: '2026-05-01T10:00:00.000Z',
      closedAt: '2026-06-15T10:00:00.000Z',
      seq: '20',
    },
    {
      loanId: 103,
      borrowerAddress: otherBorrower,
      authoritativeStatus: 'repaid' as const,
      principalStroops: 500_000_000n,
      interestStroops: 10_000_000n,
      totalRepaidStroops: 510_000_000n,
      settlementReference: {
        txHash: 'tx_other_103',
        ledger: 1260,
        settledAt: '2026-06-16T10:00:00.000Z',
        eventType: 'LoanRepaid',
      },
      approvedAt: '2026-05-05T10:00:00.000Z',
      closedAt: '2026-06-16T10:00:00.000Z',
      seq: '30',
    },
  ];

  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('filters terminal records by status and search query with stable cursor pagination', () => {
    const page1 = filterAndPaginateArchivedLoans(sampleRecords, {
      borrowerAddress: borrower,
      actorAddress: borrower,
      limit: 1,
    });

    expect(page1.items).toHaveLength(1);
    expect(page1.items[0]?.loanId).toBe(102);
    expect(page1.items[0]?.settlementReference.txHash).toBe('tx_liq_102');
    expect(page1.pageInfo.hasNext).toBe(true);
    expect(page1.pageInfo.nextCursor).toBeTruthy();

    const page2 = filterAndPaginateArchivedLoans(sampleRecords, {
      borrowerAddress: borrower,
      actorAddress: borrower,
      limit: 1,
      cursor: page1.pageInfo.nextCursor,
    });

    expect(page2.items).toHaveLength(1);
    expect(page2.items[0]?.loanId).toBe(101);
    expect(page2.pageInfo.hasNext).toBe(false);

    const searchRes = filterAndPaginateArchivedLoans(sampleRecords, {
      borrowerAddress: borrower,
      actorAddress: borrower,
      search: 'tx_repaid_101',
    });
    expect(searchRes.items.map((i) => i.loanId)).toEqual([101]);
  });

  it('rejects mismatched borrower ownership and non-terminal status filters', () => {
    expect(() =>
      filterAndPaginateArchivedLoans(sampleRecords, {
        borrowerAddress: borrower,
        actorAddress: otherBorrower,
      }),
    ).toThrow(BorrowerArchiveError);

    expect(() =>
      filterAndPaginateArchivedLoans(sampleRecords, {
        borrowerAddress: borrower,
        actorAddress: borrower,
        status: 'active' as unknown as 'repaid',
      }),
    ).toThrow(/not a terminal loan status/i);

    expect(() =>
      filterAndPaginateArchivedLoans(sampleRecords, {
        borrowerAddress: borrower,
        actorAddress: borrower,
        cursor: 'not-valid-base64',
      }),
    ).toThrow(/malformed/i);
  });

  it('surfaces typed dependency-failure error when database query fails', async () => {
    mockQuery.mockRejectedValueOnce(new Error('ECONNREFUSED'));

    await expect(
      getBorrowerLoanArchive({
        borrowerAddress: borrower,
        actorAddress: borrower,
      }),
    ).rejects.toMatchObject({
      code: 'ARCHIVE_DEPENDENCY_UNAVAILABLE',
      statusCode: 503,
    });
  });
});

describe('RepaymentSchedulePreviewService (#681)', () => {
  const borrower = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
  const otherBorrower = 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';

  const activeLoan = {
    loanId: 77,
    borrowerAddress: borrower,
    status: 'active' as const,
    remainingPrincipalStroops: 1_000_000_000n,
    baseInterestRateBps: 1200,
    remainingTermDays: 30,
    startDateIso: '2026-06-01T00:00:00.000Z',
  };

  beforeEach(() => {
    clearRepaymentSchedulePreviewStoreForTests();
  });

  it('generates canonical schedule alternatives without modifying loan state and requires explicit acceptance', () => {
    const preview = generateRepaymentSchedulePreviews({
      loan: activeLoan,
      actorAddress: borrower,
      nowMs: 1_780_000_000_000,
    });

    expect(preview.contractModified).toBe(false);
    expect(preview.requiresExplicitAcceptance).toBe(true);
    expect(preview.alternatives).toHaveLength(3);

    for (const alt of preview.alternatives) {
      const sumPrincipal = alt.installments.reduce((acc, i) => acc + i.principalStroops, 0n);
      const sumInterest = alt.installments.reduce((acc, i) => acc + i.interestStroops, 0n);
      const sumFees = alt.installments.reduce((acc, i) => acc + i.feeStroops, 0n);
      expect(sumPrincipal).toBe(alt.totalPrincipalStroops);
      expect(sumInterest).toBe(alt.totalInterestStroops);
      expect(sumFees).toBe(alt.totalFeeStroops);
    }

    // Rejects submission without explicit acceptance
    expect(() =>
      acceptRepaymentSchedulePreview({
        previewId: preview.previewId,
        loanId: 77,
        borrowerAddress: borrower,
        actorAddress: borrower,
        selectedAlternative: 'BIWEEKLY_ACCELERATED',
        termsDigest: preview.termsDigest,
        explicitlyAccepted: false,
        idempotencyKey: 'idem-1',
        nowMs: 1_780_000_010_000,
      }),
    ).toThrow(RepaymentSchedulePreviewError);

    // Explicit acceptance succeeds and is idempotent on retry
    const first = acceptRepaymentSchedulePreview({
      previewId: preview.previewId,
      loanId: 77,
      borrowerAddress: borrower,
      actorAddress: borrower,
      selectedAlternative: 'BIWEEKLY_ACCELERATED',
      termsDigest: preview.termsDigest,
      explicitlyAccepted: true,
      idempotencyKey: 'idem-1',
      nowMs: 1_780_000_010_000,
    });
    expect(first.submissionReady).toBe(true);
    expect(first.idempotentReplay).toBe(false);

    const replay = acceptRepaymentSchedulePreview({
      previewId: preview.previewId,
      loanId: 77,
      borrowerAddress: borrower,
      actorAddress: borrower,
      selectedAlternative: 'BIWEEKLY_ACCELERATED',
      termsDigest: preview.termsDigest,
      explicitlyAccepted: true,
      idempotencyKey: 'idem-1',
      nowMs: 1_780_000_020_000,
    });
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.acceptanceId).toBe(first.acceptanceId);
  });

  it('rejects expired previews, non-active loans, and mismatched ownership', () => {
    expect(() =>
      generateRepaymentSchedulePreviews({
        loan: { ...activeLoan, status: 'repaid' },
        actorAddress: borrower,
      }),
    ).toThrow(/active loans/i);

    expect(() =>
      generateRepaymentSchedulePreviews({
        loan: activeLoan,
        actorAddress: otherBorrower,
      }),
    ).toThrow(/does not own/i);

    const preview = generateRepaymentSchedulePreviews({
      loan: activeLoan,
      actorAddress: borrower,
      nowMs: 1_780_000_000_000,
    });

    expect(() =>
      acceptRepaymentSchedulePreview({
        previewId: preview.previewId,
        loanId: 77,
        borrowerAddress: borrower,
        actorAddress: borrower,
        selectedAlternative: 'STANDARD_MONTHLY',
        termsDigest: preview.termsDigest,
        explicitlyAccepted: true,
        idempotencyKey: 'idem-expired',
        nowMs: 1_780_005_000_000, // > 15m TTL
      }),
    ).toThrow(/expired/i);
  });
});
