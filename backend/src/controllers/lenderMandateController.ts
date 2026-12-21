import type { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler.js';
import { lenderMandateService } from '../services/lenderMandateService.js';
import type { AssetRiskTier } from '../services/lenderPoolComparisonService.js';

export const getLenderMandate = asyncHandler(async (req: Request, res: Response) => {
  const address = req.params.address as string;
  const state = await lenderMandateService.getMandateState(address);
  res.json({
    success: true,
    data: state,
  });
});

export const proposeLenderMandate = asyncHandler(async (req: Request, res: Response) => {
  const address = req.params.address as string;
  const { policy, expectedActiveVersion } = req.body;
  const pending = await lenderMandateService.proposePolicyChange({
    lenderAddress: address,
    policy,
    expectedActiveVersion,
  });
  res.status(201).json({
    success: true,
    data: pending,
  });
});

export const approveLenderMandate = asyncHandler(async (req: Request, res: Response) => {
  const address = req.params.address as string;
  const actorAddress = req.user?.publicKey ?? '';
  const { version, approved, approvalDigest } = req.body as {
    version: number;
    approved: boolean;
    approvalDigest: string;
  };
  const activated = await lenderMandateService.approvePolicyChange({
    lenderAddress: address,
    actorAddress,
    version,
    approved,
    approvalDigest,
  });
  res.json({
    success: true,
    data: activated,
  });
});

export const validateLenderAllocation = asyncHandler(async (req: Request, res: Response) => {
  const address = req.params.address as string;
  const body = req.body as {
    totalCapitalStroops: string;
    pools: Array<{
      poolId: string;
      assetCode: string;
      riskTier: AssetRiskTier;
      availableCapacityStroops: string;
      utilizationBps: number;
      reserveCoverageBps: number;
      lockupSeconds: number;
      projectedNetYieldBps: number;
      totalFeeDragBps: number;
    }>;
    proposedAllocations: Array<{
      poolId: string;
      amountStroops: string;
    }>;
  };

  const result = await lenderMandateService.validateProposedAllocation({
    lenderAddress: address,
    totalCapitalStroops: BigInt(body.totalCapitalStroops),
    pools: body.pools.map((p) => ({
      ...p,
      availableCapacityStroops: BigInt(p.availableCapacityStroops),
    })),
    proposedAllocations: body.proposedAllocations.map((a) => ({
      poolId: a.poolId,
      amountStroops: BigInt(a.amountStroops),
    })),
  });

  res.json({
    success: true,
    data: result,
  });
});
