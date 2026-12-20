import { z } from 'zod';

const integerStringSchema = z
  .string()
  .regex(/^\d+$/, 'Must be a non-negative exact integer string in stroops');

const bpsSchema = z.number().int().min(0).max(10_000);

export const lenderMandatePolicySchema = z.object({
  permittedAssets: z
    .array(z.string().trim().min(1).max(16))
    .min(1, 'At least one permitted asset is required')
    .transform((assets) => Array.from(new Set(assets.map((a) => a.toUpperCase())))),
  maxExposureStroops: integerStringSchema.refine((v) => BigInt(v) > 0n, {
    message: 'maxExposureStroops must be greater than 0',
  }),
  minLiquidityStroops: integerStringSchema,
  maxSinglePoolShareBps: bpsSchema,
  maxSingleAssetShareBps: bpsSchema,
  minLiquidReserveBps: bpsSchema,
  maxLockupSeconds: z.number().int().min(0),
  maxPoolUtilizationBps: bpsSchema,
  minReserveCoverageBps: bpsSchema,
  allowedRiskTiers: z
    .array(z.enum(['low', 'medium', 'high']))
    .min(1, 'At least one allowed risk tier is required')
    .transform((tiers) => Array.from(new Set(tiers))),
});

export const proposeMandateSchema = z.object({
  policy: lenderMandatePolicySchema,
  expectedActiveVersion: z.number().int().min(0).optional(),
});

export const approveMandateSchema = z.object({
  version: z.number().int().min(1),
  approved: z.literal(true, {
    error: 'Explicit approval (approved: true) is required to activate a mandate policy change',
  }),
  approvalDigest: z.string().min(16),
});

export const validateAllocationSchema = z.object({
  totalCapitalStroops: integerStringSchema.refine((v) => BigInt(v) > 0n, {
    message: 'totalCapitalStroops must be greater than 0',
  }),
  pools: z
    .array(
      z.object({
        poolId: z.string().min(1),
        assetCode: z.string().min(1),
        riskTier: z.enum(['low', 'medium', 'high']),
        availableCapacityStroops: integerStringSchema,
        utilizationBps: bpsSchema,
        reserveCoverageBps: bpsSchema,
        lockupSeconds: z.number().int().min(0),
        projectedNetYieldBps: z.number().int().min(0),
        totalFeeDragBps: z.number().int().min(0),
      }),
    )
    .min(1),
  proposedAllocations: z
    .array(
      z.object({
        poolId: z.string().min(1),
        amountStroops: integerStringSchema,
      }),
    )
    .min(1),
});
