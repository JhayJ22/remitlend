import type { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler.js';
import { lenderDiversificationService } from '../services/lenderDiversificationService.js';

export const getDepositorDiversification = asyncHandler(async (req: Request, res: Response) => {
  const address = req.params.address as string;
  const report = await lenderDiversificationService.getPortfolioDiversification(address);
  res.json({
    success: true,
    data: report,
  });
});
