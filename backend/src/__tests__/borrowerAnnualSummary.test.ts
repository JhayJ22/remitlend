import { jest } from '@jest/globals';
import {
  BorrowerAnnualSummaryService,
  type AnnualSummaryQueryFn,
} from '../services/borrowerAnnualSummaryService.js';

const BORROWER = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';

describe('BorrowerAnnualSummaryService (#682)', () => {
  it('aggregates finalized loan events in exact integer stroops and includes jurisdictional disclosure', async () => {
    const queryFn = jest.fn<AnnualSummaryQueryFn>().mockResolvedValue({
      rows: [
        {
          event_id: 'evt-1',
          loan_id: '101',
          event_type: 'LoanApproved',
          ledger_closed_at: '2025-03-15T10:00:00.000Z',
          ledger_sequence: 5001,
          tx_hash: 'hash-1',
          asset_code: 'USDC',
          principal_stroops: '1000000000',
          interest_stroops: '0',
          fee_stroops: '0',
          total_amount_stroops: '1000000000',
        },
        {
          event_id: 'evt-2',
          loan_id: '101',
          event_type: 'LoanRepaid',
          ledger_closed_at: '2025-06-15T12:00:00.000Z',
          ledger_sequence: 6002,
          tx_hash: 'hash-2',
          asset_code: 'USDC',
          principal_stroops: '400000000',
          interest_stroops: '25000000',
          fee_stroops: '5000000',
          total_amount_stroops: '430000000',
        },
      ],
    });

    const service = new BorrowerAnnualSummaryService({
      queryFn,
      now: () => new Date('2026-02-01T00:00:00.000Z'),
    });

    const summary = await service.getAnnualSummary({
      borrowerAddress: BORROWER,
      taxYear: 2025,
    });

    expect(summary.classification).toBe('INFORMATIONAL_ONLY');
    expect(summary.summaryLabel).toMatch(/Informational/i);
    expect(summary.jurisdictionalDisclosure).toMatch(/JURISDICTIONAL LIMITATIONS/i);
    expect(summary.totals.loansCount).toBe(1);
    expect(summary.totals.eventCount).toBe(2);
    expect(summary.totals.totalPrincipalBorrowedStroops).toBe('1000000000');
    expect(summary.totals.totalPrincipalRepaidStroops).toBe('400000000');
    expect(summary.totals.totalInterestPaidStroops).toBe('25000000');
    expect(summary.totals.totalFeesPaidStroops).toBe('5000000');
    expect(summary.totals.netPrincipalBalanceChangeStroops).toBe('600000000');
    expect(summary.lineItems).toHaveLength(2);
  });

  it('exports underlying line items to RFC-4180 CSV with formula-injection protection', async () => {
    const queryFn = jest.fn<AnnualSummaryQueryFn>().mockResolvedValue({
      rows: [
        {
          event_id: '=cmd()',
          loan_id: '102',
          event_type: 'LoanRepaid',
          ledger_closed_at: '2025-07-01T00:00:00.000Z',
          ledger_sequence: 7001,
          tx_hash: 'hash-3',
          asset_code: 'USDC',
          principal_stroops: '100000000',
          interest_stroops: '10000000',
          fee_stroops: '0',
          total_amount_stroops: '110000000',
        },
      ],
    });

    const service = new BorrowerAnnualSummaryService({
      queryFn,
      now: () => new Date('2026-02-01T00:00:00.000Z'),
    });

    const summary = await service.getAnnualSummary({ borrowerAddress: BORROWER, taxYear: 2025 });
    const csv = service.exportCsv(summary);

    expect(csv).toContain('# Informational Annual Borrower Activity & Interest Summary');
    expect(csv).toContain('# JURISDICTIONAL LIMITATIONS:');
    expect(csv).toContain(
      "'=cmd(),102,LoanRepaid,2025-07-01T00:00:00.000Z,7001,hash-3,USDC,100000000,10000000,0,110000000",
    );
  });

  it('rejects invalid tax years without querying the database', async () => {
    const queryFn = jest.fn<AnnualSummaryQueryFn>();
    const service = new BorrowerAnnualSummaryService({
      queryFn,
      now: () => new Date('2026-02-01T00:00:00.000Z'),
    });

    await expect(
      service.getAnnualSummary({ borrowerAddress: BORROWER, taxYear: 1999 }),
    ).rejects.toThrow(/year must be an integer/);
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('propagates database failures cleanly', async () => {
    const queryFn = jest.fn<AnnualSummaryQueryFn>().mockRejectedValue(new Error('DB timeout'));
    const service = new BorrowerAnnualSummaryService({
      queryFn,
      now: () => new Date('2026-02-01T00:00:00.000Z'),
    });

    await expect(
      service.getAnnualSummary({ borrowerAddress: BORROWER, taxYear: 2025 }),
    ).rejects.toThrow('DB timeout');
  });
});
