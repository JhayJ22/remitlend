import type { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler.js';
import {
  borrowerAnnualSummaryService,
  BorrowerAnnualSummaryError,
} from '../services/borrowerAnnualSummaryService.js';

function parseYearParam(rawYear: unknown): number {
  const defaultYear = new Date().getUTCFullYear();
  if (rawYear === undefined || rawYear === '') return defaultYear;
  const parsed = Number.parseInt(String(rawYear), 10);
  if (!Number.isFinite(parsed)) {
    throw new BorrowerAnnualSummaryError(400, 'INVALID_TAX_YEAR', 'year must be a valid integer');
  }
  return parsed;
}

export const getBorrowerAnnualSummary = asyncHandler(async (req: Request, res: Response) => {
  const address = req.params.address as string;
  const taxYear = parseYearParam(req.query.year);

  const summary = await borrowerAnnualSummaryService.getAnnualSummary({
    borrowerAddress: address,
    taxYear,
  });

  res.json({
    success: true,
    data: summary,
  });
});

export const exportBorrowerAnnualSummary = asyncHandler(async (req: Request, res: Response) => {
  const address = req.params.address as string;
  const taxYear = parseYearParam(req.query.year);
  const format = String(req.query.format ?? 'csv').toLowerCase();

  if (format !== 'csv' && format !== 'json') {
    throw new BorrowerAnnualSummaryError(
      400,
      'INVALID_EXPORT_FORMAT',
      'format must be either csv or json',
    );
  }

  const summary = await borrowerAnnualSummaryService.getAnnualSummary({
    borrowerAddress: address,
    taxYear,
  });

  if (format === 'json') {
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="borrower-annual-summary-${taxYear}.json"`,
    );
    res.json(summary);
    return;
  }

  const csv = borrowerAnnualSummaryService.exportCsv(summary);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="borrower-annual-summary-${taxYear}.csv"`,
  );
  res.send(csv);
});
