import { Request, Response } from 'express';
import { query } from '../db/connection.js';
import { withStellarAndDbTransaction } from '../db/transaction.js';
import { AppError } from '../errors/AppError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { sorobanService } from '../services/sorobanService.js';
import { cacheService } from '../services/cacheService.js';
import {
  buildDepositorYieldHistory,
  computeApy,
  normalizeYieldHistoryDays,
} from '../services/yieldHistoryService.js';
import logger from '../utils/logger.js';
import { CacheKeys, invalidateOnDeposit, invalidateOnWithdraw } from '../utils/cacheKeys.js';
import {
  DEFAULT_MODE,
  parseStroopsValue,
  roundDiv,
  scaledIntegerToNumber,
} from '../money/decimal.js';

/**
 * The on-chain share price is scaled by SHARE_PRICE_SCALE (1,000,000 = 1.0).
 * Divide the raw value by this constant to obtain the human-readable ratio.
 */
const SHARE_PRICE_SCALE_BIGINT = 1_000_000n;

/** Cache TTL for share price reads (30 seconds). Brief because price can move
 *  each ledger, but long enough to absorb burst requests on the same block. */
const SHARE_PRICE_CACHE_TTL_SECONDS = 30;

const ANNUAL_APY = 0.08; // 8% annual yield paid to depositors
const ANNUAL_APY_BPS = 800n; // 8% expressed in basis points for integer math
const MS_PER_YEAR = 365n * 24n * 60n * 60n * 1000n;

/**
 * Parse a database stroop aggregate into an exact bigint, returning `fallback`
 * (default 0n) for null/empty/malformed values. Never goes through floats.
 */
function safeStroops(value: unknown, fallback = 0n): bigint {
  try {
    return parseStroopsValue(value);
  } catch {
    return fallback;
  }
}

/** Convert a database integer count to a display number at the API boundary. */
function safeInteger(value: unknown, fallback = 0): number {
  return scaledIntegerToNumber(safeStroops(value, BigInt(fallback)), 0);
}

/**
 * GET /api/pool/stats
 * Returns aggregate pool statistics for the lender dashboard.
 */
export const getPoolStats = asyncHandler(async (_req: Request, res: Response) => {
  const [depositResult, loanResult, withdrawalCooldownLedgers] = await Promise.all([
    query(`
      SELECT
        COALESCE(SUM(CASE WHEN event_type = 'Deposit' THEN CAST(amount AS NUMERIC) ELSE 0 END), 0)
          - COALESCE(SUM(CASE WHEN event_type = 'Withdraw' THEN CAST(amount AS NUMERIC) ELSE 0 END), 0)
        AS total_deposits
      FROM contract_events
      WHERE event_type IN ('Deposit', 'Withdraw')
    `),
    query(`
      SELECT
        COALESCE(COUNT(DISTINCT loan_id) FILTER (
          WHERE event_type = 'LoanApproved'
        ), 0) AS active_loans_count,
        COALESCE(SUM(CASE WHEN event_type = 'LoanApproved' THEN CAST(amount AS NUMERIC) ELSE 0 END), 0)
          - COALESCE(SUM(CASE WHEN event_type = 'LoanRepaid' THEN CAST(amount AS NUMERIC) ELSE 0 END), 0)
        AS total_outstanding
      FROM contract_events
      WHERE event_type IN ('LoanApproved', 'LoanRepaid')
    `),
    sorobanService.getWithdrawalCooldownLedgers().catch(() => 0),
  ]);

  const totalDepositsStroops = safeStroops(depositResult.rows[0]?.total_deposits);
  const totalOutstandingStroops = safeStroops(loanResult.rows[0]?.total_outstanding);
  const activeLoansCount = safeInteger(loanResult.rows[0]?.active_loans_count);

  // Utilization is stored as an integer scaled by 10_000, so the scaled value
  // is also the basis-point figure. Cap at 100% (10_000 bps).
  const rawUtilizationScaled =
    totalDepositsStroops > 0n
      ? roundDiv(totalOutstandingStroops * 10_000n, totalDepositsStroops, DEFAULT_MODE)
      : 0n;
  const utilizationScaled =
    rawUtilizationScaled > 10_000n ? 10_000n : rawUtilizationScaled;

  res.json({
    success: true,
    data: {
      totalDeposits: scaledIntegerToNumber(totalDepositsStroops, 0),
      totalOutstanding: scaledIntegerToNumber(totalOutstandingStroops, 0),
      utilizationRate: scaledIntegerToNumber(utilizationScaled, 4),
      utilizationBps: scaledIntegerToNumber(utilizationScaled, 0),
      apy: ANNUAL_APY,
      activeLoansCount,
      poolTokenAddress: process.env.POOL_TOKEN_ADDRESS,
      withdrawalCooldownLedgers,
    },
  });
});

/**
 * GET /api/pool/depositor/:address
 * Returns portfolio details for a specific depositor address.
 */
export const getDepositorPortfolio = asyncHandler(async (req: Request, res: Response) => {
  const { address } = req.params;

  const [depositorResult, poolTotalResult] = await Promise.all([
    query(
      `
      SELECT
        COALESCE(SUM(CASE WHEN event_type = 'Deposit' THEN CAST(amount AS NUMERIC) ELSE 0 END), 0)
          - COALESCE(SUM(CASE WHEN event_type = 'Withdraw' THEN CAST(amount AS NUMERIC) ELSE 0 END), 0)
        AS deposit_amount,
        MIN(CASE WHEN event_type = 'Deposit' THEN ledger_closed_at END) AS first_deposit_at,
        MAX(CASE WHEN event_type = 'Deposit' THEN ledger_closed_at END) AS last_deposit_at
      FROM contract_events
      WHERE event_type IN ('Deposit', 'Withdraw')
        AND address = $1
      `,
      [address],
    ),
    query(`
      SELECT
        COALESCE(SUM(CASE WHEN event_type = 'Deposit' THEN CAST(amount AS NUMERIC) ELSE 0 END), 0)
          - COALESCE(SUM(CASE WHEN event_type = 'Withdraw' THEN CAST(amount AS NUMERIC) ELSE 0 END), 0)
        AS pool_total
      FROM contract_events
      WHERE event_type IN ('Deposit', 'Withdraw')
    `),
  ]);

  const depositStroops = safeStroops(depositorResult.rows[0]?.deposit_amount);
  const poolTotalStroops = safeStroops(poolTotalResult.rows[0]?.pool_total);
  const firstDepositAt = depositorResult.rows[0]?.first_deposit_at ?? null;
  const lastDepositAt = depositorResult.rows[0]?.last_deposit_at ?? null;

  // Share of the pool, scaled to 6 decimals with integer arithmetic.
  const shareScaled =
    poolTotalStroops > 0n
      ? roundDiv(depositStroops * 1_000_000n, poolTotalStroops, DEFAULT_MODE)
      : 0n;

  const elapsedMs = firstDepositAt
    ? BigInt(Date.now() - new Date(firstDepositAt).getTime())
    : 0n;
  const positiveElapsedMs = elapsedMs > 0n ? elapsedMs : 0n;

  // estimated_yield = deposit * (APY bps / 10_000) * (elapsed / one year)
  const estimatedYieldStroops = roundDiv(
    depositStroops * ANNUAL_APY_BPS * positiveElapsedMs,
    10_000n * MS_PER_YEAR,
    DEFAULT_MODE,
  );

  res.json({
    success: true,
    data: {
      address,
      depositAmount: scaledIntegerToNumber(depositStroops, 0),
      sharePercent: scaledIntegerToNumber(shareScaled, 6),
      estimatedYield: scaledIntegerToNumber(estimatedYieldStroops, 0),
      apy: ANNUAL_APY,
      firstDepositAt,
      lastDepositAt,
    },
  });
});

/**
 * GET /api/pool/depositor/:address/yield-history
 * Returns a time series of depositor yield reconstructed from indexed pool events.
 */
export const getDepositorYieldHistory = asyncHandler(async (req: Request, res: Response) => {
  const address = req.params.address as string;
  const days = normalizeYieldHistoryDays(req.query.days ? Number(req.query.days) : undefined);
  const token =
    typeof req.query.token === 'string' && req.query.token.length > 0
      ? req.query.token
      : process.env.POOL_TOKEN_ADDRESS;

  if (!token) {
    throw AppError.internal('POOL_TOKEN_ADDRESS is not configured');
  }

  let currentSharePrice: number | undefined;
  try {
    currentSharePrice = await sorobanService.getSharePrice(token);
  } catch (error) {
    logger.warn('Could not fetch on-chain share price for yield history', {
      address,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  const history = await buildDepositorYieldHistory(address, token, days, currentSharePrice);

  const firstTimestamp = history[0]?.timestamp;
  const daysElapsed = firstTimestamp
    ? Math.max(1, (Date.now() - new Date(firstTimestamp).getTime()) / (1000 * 60 * 60 * 24))
    : 1;

  const data = history.map((point) => ({
    timestamp: point.timestamp,
    depositedValue: point.depositedValue,
    currentValue: point.currentValue,
    netYield: point.netYield,
    date: point.timestamp,
    earnings: point.netYield,
    principal: point.depositedValue,
    apy: computeApy(point.netYield, point.depositedValue, daysElapsed),
  }));

  res.json({
    success: true,
    data,
    pageInfo: {
      // Yield history is a computed time series, not a database cursor walk.
      // The full series for the requested `days` window is always returned in
      // one response (capped at MAX_POINTS = 90). hasNext is therefore always
      // false and nextCursor is always null. The fields are present so callers
      // can use the same envelope shape as all other collection endpoints.
      hasNext: false,
      nextCursor: null,
      limit: data.length,
    },
  });
});

/**
 * POST /api/pool/build-deposit
 * Build an unsigned LendingPool deposit transaction.
 */
export const depositToPool = asyncHandler(async (req: Request, res: Response) => {
  const { depositorPublicKey, token, amount } = req.body as {
    depositorPublicKey: string;
    token: string;
    amount: number;
  };

  if (!depositorPublicKey || !token || !amount || amount === 0) {
    throw AppError.badRequest('depositorPublicKey, token, and a positive amount are required');
  }

  if (depositorPublicKey !== req.user?.publicKey) {
    throw AppError.forbidden('depositorPublicKey must match your authenticated wallet');
  }

  const result = await sorobanService.buildDepositTx(depositorPublicKey, token, amount);

  // Invalidate stale pool stats cache now that a deposit has been initiated
  await invalidateOnDeposit(depositorPublicKey);

  logger.withContext().info('Deposit transaction built', {
    depositor: depositorPublicKey,
    token,
    amount,
  });

  res.json({
    success: true,
    unsignedTxXdr: result.unsignedTxXdr,
    networkPassphrase: result.networkPassphrase,
  });
});

/**
 * POST /api/pool/build-withdraw
 * Build an unsigned LendingPool withdraw transaction.
 */
export const withdrawFromPool = asyncHandler(async (req: Request, res: Response) => {
  const { depositorPublicKey, token, amount } = req.body as {
    depositorPublicKey: string;
    token: string;
    amount: number;
  };

  // Note: 'amount' here refers to shares to withdraw.
  if (!depositorPublicKey || !token || !amount || amount <= 0) {
    throw AppError.badRequest(
      'depositorPublicKey, token, and a positive amount (shares) are required',
    );
  }

  if (depositorPublicKey !== req.user?.publicKey) {
    throw AppError.forbidden('depositorPublicKey must match your authenticated wallet');
  }

  const result = await sorobanService.buildWithdrawTx(depositorPublicKey, token, amount);

  // Invalidate stale pool stats cache now that a withdrawal has been initiated
  await invalidateOnWithdraw(depositorPublicKey);

  logger.withContext().info('Withdraw transaction built', {
    depositor: depositorPublicKey,
    token,
    shares: amount,
  });

  res.json({
    success: true,
    unsignedTxXdr: result.unsignedTxXdr,
    networkPassphrase: result.networkPassphrase,
  });
});

/**
 * POST /api/pool/build-emergency-withdraw
 * Build an unsigned LendingPool emergency_withdraw transaction.
 */
export const emergencyWithdrawFromPool = asyncHandler(async (req: Request, res: Response) => {
  const { depositorPublicKey, token, shares } = req.body as {
    depositorPublicKey: string;
    token: string;
    shares: number;
  };

  if (!depositorPublicKey || !token || !shares || shares <= 0) {
    throw AppError.badRequest(
      'depositorPublicKey, token, and a positive shares amount are required',
    );
  }

  if (depositorPublicKey !== req.user?.publicKey) {
    throw AppError.forbidden('depositorPublicKey must match your authenticated wallet');
  }

  const result = await sorobanService.buildEmergencyWithdrawTx(depositorPublicKey, token, shares);

  await invalidateOnWithdraw(depositorPublicKey);

  logger.info('Emergency withdraw transaction built', {
    depositor: depositorPublicKey,
    token,
    shares,
  });

  res.json({
    success: true,
    unsignedTxXdr: result.unsignedTxXdr,
    networkPassphrase: result.networkPassphrase,
  });
});

/**
 * POST /api/pool/submit
 * Submit a signed pool transaction to the Stellar network.
 */
export const submitPoolTransaction = asyncHandler(async (req: Request, res: Response) => {
  const { signedTxXdr } = req.body as { signedTxXdr: string };

  if (!signedTxXdr) {
    throw AppError.badRequest('signedTxXdr is required');
  }

  // Use transaction wrapper for consistency with multi-step operations
  const result = await withStellarAndDbTransaction(
    // Stellar operation
    async () => {
      return await sorobanService.submitSignedTx(signedTxXdr);
    },
    // Database operations (currently none, but structured for future use)
    async (stellarResult: unknown, client) => {
      const sr = stellarResult as { txHash: string; status: string };
      await client.query(
        `INSERT INTO transaction_submissions (tx_hash, status, submitted_at, submitted_by, transaction_type, envelope_xdr)
           VALUES ($1, $2, NOW(), $3, $4, $5)
           ON CONFLICT (tx_hash) DO UPDATE SET
             status = EXCLUDED.status,
             submitted_at = EXCLUDED.submitted_at`,
        [sr.txHash, sr.status, req.user?.publicKey || null, 'pool', signedTxXdr],
      );

      logger.withContext().info('Pool transaction submission recorded', {
        txHash: sr.txHash,
        status: sr.status,
        submittedBy: req.user?.publicKey,
        transactionType: 'pool',
      });

      return { recorded: true };
    },
  );

  const sr = result.stellarResult as {
    txHash: string;
    status: string;
    resultXdr?: string;
  };

  logger.withContext().info('Pool transaction submitted successfully', {
    txHash: sr.txHash,
    status: sr.status,
  });

  // A confirmed deposit/withdraw moves pool stats and share price.
  await invalidateOnDeposit(req.user?.publicKey ?? '');

  res.json({
    success: true,
    txHash: sr.txHash,
    status: sr.status,
    ...(sr.resultXdr ? { resultXdr: sr.resultXdr } : {}),
  });
});

/**
 * GET /api/pool/:token/share-price
 * Returns the current on-chain share price for the given token.
 * Cached briefly to absorb burst requests.
 */
export const getPoolSharePrice = asyncHandler(async (req: Request, res: Response) => {
  const token = req.params.token as string;

  if (!token) {
    throw AppError.badRequest('Token address is required');
  }

  const cacheKey = CacheKeys.poolSharePrice(token);
  const cached = await cacheService.get<{
    sharePrice: number;
    sharePriceRatio: number;
  }>(cacheKey);

  if (cached !== null) {
    res.json({
      success: true,
      data: cached,
      cached: true,
    });
    return;
  }

  const sharePrice = await sorobanService.getSharePrice(token);
  // Derive the human-readable ratio with integer arithmetic, then convert to
  // a display number once at the API boundary.
  const sharePriceStroops = safeStroops(sharePrice);
  const sharePriceRatioScaled = roundDiv(
    sharePriceStroops * 1_000_000n,
    SHARE_PRICE_SCALE_BIGINT,
    DEFAULT_MODE,
  );
  const sharePriceRatio = scaledIntegerToNumber(sharePriceRatioScaled, 6);

  const data = { sharePrice, sharePriceRatio };

  await cacheService.set(cacheKey, data, SHARE_PRICE_CACHE_TTL_SECONDS);

  res.json({
    success: true,
    data,
    cached: false,
  });
});
