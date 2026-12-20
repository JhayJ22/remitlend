import type { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler.js';
import { generateLoanStatement, getLoanStatement, listLoanStatements, downloadLoanStatement } from '../services/loanStatementService.js';
import { AppError } from '../errors/AppError.js';

export const generateStatement = asyncHandler(async (req: Request, res: Response) => {
  const borrowerId = req.user?.publicKey;
  if (!borrowerId) throw AppError.unauthorized('Wallet address not found');
  const loanId = parseInt(req.params.loanId ?? '', 10);
  if (Number.isNaN(loanId)) throw AppError.badRequest('Invalid loanId');
  const { periodStart, periodEnd, currency } = req.body as { periodStart: string; periodEnd: string; currency?: string };
  if (!periodStart || !periodEnd) throw AppError.badRequest('periodStart and periodEnd are required');
  const statement = await generateLoanStatement({
    loanId, borrowerId,
    periodStart: new Date(periodStart),
    periodEnd: new Date(periodEnd),
    currency,
  });
  res.status(201).json({ success: true, data: statement });
});

export const listStatements = asyncHandler(async (req: Request, res: Response) => {
  const borrowerId = req.user?.publicKey;
  if (!borrowerId) throw AppError.unauthorized('Wallet address not found');
  const loanId = parseInt(req.params.loanId ?? '', 10);
  if (Number.isNaN(loanId)) throw AppError.badRequest('Invalid loanId');
  const statements = await listLoanStatements(loanId, borrowerId);
  res.json({ success: true, data: statements });
});

export const getStatement = asyncHandler(async (req: Request, res: Response) => {
  const borrowerId = req.user?.publicKey;
  if (!borrowerId) throw AppError.unauthorized('Wallet address not found');
  const id = parseInt(req.params.statementId ?? '', 10);
  if (Number.isNaN(id)) throw AppError.badRequest('Invalid statementId');
  const statement = await getLoanStatement(id, borrowerId);
  res.json({ success: true, data: statement });
});

export const downloadStatement = asyncHandler(async (req: Request, res: Response) => {
  const borrowerId = req.user?.publicKey;
  if (!borrowerId) throw AppError.unauthorized('Wallet address not found');
  const id = parseInt(req.params.statementId ?? '', 10);
  if (Number.isNaN(id)) throw AppError.badRequest('Invalid statementId');
  const { json, contentHash, filename } = await downloadLoanStatement(id, borrowerId);
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('X-Content-Hash', contentHash);
  res.send(json);
});
