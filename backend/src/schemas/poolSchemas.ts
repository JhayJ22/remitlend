import { z } from 'zod';
import { stellarAddressSchema } from './stellarSchemas.js';
import { submitTxSchema, positiveAmountSchema } from './loanSchemas.js';

export const buildPoolTransactionSchema = z.object({
  depositorPublicKey: stellarAddressSchema,
  token: stellarAddressSchema,
  amount: positiveAmountSchema,
});

export const emergencyWithdrawSchema = z.object({
  depositorPublicKey: stellarAddressSchema,
  token: stellarAddressSchema,
  shares: positiveAmountSchema,
});

export const getDepositorYieldHistorySchema = z.object({
  params: z.object({
    address: stellarAddressSchema,
  }),
  query: z.object({
    days: z.coerce
      .number()
      .int()
      .refine((v) => v === 7 || v === 30 || v === 90, {
        message: 'days must be 7, 30, or 90',
      })
      .optional(),
    token: stellarAddressSchema.optional(),
  }),
});

export const compareLiquidityForecastSchema = z.object({
  forecastId: z.string().min(1, 'forecastId is required'),
  horizonLabel: z.enum(['IMMEDIATE', '7D', '30D', '90D', 'FULL_MATURITY']),
  actualRedeemedStroops: z.string().regex(/^\d+$/, 'actualRedeemedStroops must be a non-negative integer string'),
  actualSettledAt: z.string().refine((v) => !Number.isNaN(Date.parse(v)), {
    message: 'actualSettledAt must be a valid ISO-8601 timestamp',
  }),
  txHash: z.string().min(1, 'txHash is required').max(128),
});

export { submitTxSchema };
