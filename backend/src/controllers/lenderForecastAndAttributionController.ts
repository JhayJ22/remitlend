import type { Request, Response } from 'express';
import { query } from '../db/connection.js';
import { AppError } from '../errors/AppError.js';
import { ErrorCode } from '../errors/errorCodes.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { STROOP_SCALE, toStroops } from '../money/decimal.js';
import {
  LenderLiquidityForecastError,
  buildLiquidityForecast,
  compareForecastToRedemptionOutcome,
  type ForecastHorizonEstimate,
  type OutstandingCommitment,
} from '../services/lenderLiquidityForecastService.js';
import {
  LenderYieldAttributionError,
  attributeRealizedYield,
  type YieldSourceEvent,
} from '../services/lenderYieldAttributionService.js';

function parseDbAmountToStroops(value: unknown): bigint {
  if (typeof value === 'bigint') return value;
  const raw = String(value ?? '0').trim();
  if (!raw) return 0n;
  if (/^-?\d+$/.test(raw)) {
    return BigInt(raw) * STROOP_SCALE;
  }
  return toStroops(raw);
}

function serializeBigIntJson<T>(value: T): T {
  return JSON.parse(
    JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)),
  ) as T;
}

/**
 * GET /api/pool/depositor/:address/liquidity-forecast
 * Estimates non-guaranteed expected liquidity availability from pool rules and commitments.
 */
export const getDepositorLiquidityForecastEndpoint = asyncHandler(
  async (req: Request, res: Response) => {
    const depositorAddress = req.params.address as string;
    const actorAddress = req.user?.publicKey ?? '';

    let depositorRows: Record<string, unknown>[];
    let poolRows: Record<string, unknown>[];
    let loanRows: Record<string, unknown>[];

    try {
      const [depRes, poolRes, loansRes] = await Promise.all([
        query(
          `SELECT
             COALESCE(SUM(CASE WHEN event_type = 'Deposit' THEN CAST(amount AS NUMERIC) ELSE 0 END), 0)
               - COALESCE(SUM(CASE WHEN event_type = 'Withdraw' THEN CAST(amount AS NUMERIC) ELSE 0 END), 0)
               AS deposit_amount,
             MAX(CASE WHEN event_type = 'Deposit' THEN ledger_closed_at END) AS last_deposit_at
           FROM contract_events
           WHERE event_type IN ('Deposit', 'Withdraw') AND address = $1`,
          [depositorAddress],
        ),
        query(
          `SELECT
             COALESCE(SUM(CASE WHEN event_type = 'Deposit' THEN CAST(amount AS NUMERIC) ELSE 0 END), 0)
               - COALESCE(SUM(CASE WHEN event_type = 'Withdraw' THEN CAST(amount AS NUMERIC) ELSE 0 END), 0)
               AS pool_total
           FROM contract_events
           WHERE event_type IN ('Deposit', 'Withdraw')`,
        ),
        query(
          `SELECT loan_id, amount, ledger_closed_at, term_ledgers
           FROM contract_events
           WHERE event_type = 'LoanApproved'
           ORDER BY ledger_closed_at DESC
           LIMIT 50`,
        ),
      ]);
      depositorRows = depRes.rows as Record<string, unknown>[];
      poolRows = poolRes.rows as Record<string, unknown>[];
      loanRows = loansRes.rows as Record<string, unknown>[];
    } catch {
      throw new AppError(
        'Liquidity forecast data source is temporarily unavailable',
        503,
        ErrorCode.SERVICE_UNAVAILABLE,
      );
    }

    const positionStroops = parseDbAmountToStroops(depositorRows[0]?.deposit_amount ?? 0);
    const poolTotalStroops = parseDbAmountToStroops(poolRows[0]?.pool_total ?? 0);
    const lastDepositAt = depositorRows[0]?.last_deposit_at
      ? new Date(String(depositorRows[0].last_deposit_at)).toISOString()
      : null;

    const commitments: OutstandingCommitment[] = loanRows.map((row) => {
      const closedAtMs = row.ledger_closed_at
        ? new Date(String(row.ledger_closed_at)).getTime()
        : Date.now();
      const termLedgers = Number(row.term_ledgers ?? 17280);
      const expectedAt = new Date(closedAtMs + termLedgers * 5 * 1000).toISOString();
      return {
        commitmentId: `loan_${String(row.loan_id ?? '0')}`,
        kind: 'ACTIVE_LOAN_MATURITY',
        amountStroops: parseDbAmountToStroops(row.amount ?? 0),
        expectedAt,
      };
    });

    try {
      const forecast = buildLiquidityForecast({
        depositorAddress,
        actorAddress,
        positionStroops,
        poolLiquidBalanceStroops: poolTotalStroops,
        poolTotalPositionStroops: poolTotalStroops > 0n ? poolTotalStroops : positionStroops,
        lastDepositAt,
        rules: {
          poolId: process.env.POOL_TOKEN_ADDRESS ?? 'default-pool',
          cooldownLedgers: Number(process.env.POOL_COOLDOWN_LEDGERS ?? 720),
          ledgerCloseSeconds: 5,
          reserveBufferBps: 1000,
          noticePeriodSeconds: 0,
          snapshotAt: new Date().toISOString(),
          maxSnapshotAgeSeconds: 300,
        },
        commitments,
      });

      res.json({
        success: true,
        data: serializeBigIntJson(forecast),
      });
    } catch (err) {
      if (err instanceof LenderLiquidityForecastError) {
        throw new AppError(err.message, err.statusCode, ErrorCode.VALIDATION_ERROR);
      }
      throw err;
    }
  },
);

/**
 * POST /api/pool/depositor/:address/liquidity-forecast/compare
 * Compares a prior forecast horizon against an actual settled redemption outcome.
 */
export const compareDepositorLiquidityForecastEndpoint = asyncHandler(
  async (req: Request, res: Response) => {
    const depositorAddress = req.params.address as string;
    const actorAddress = req.user?.publicKey ?? '';
    const { forecastId, horizonLabel, actualRedeemedStroops, actualSettledAt, txHash } =
      req.body as {
        forecastId: string;
        horizonLabel: ForecastHorizonEstimate['horizonLabel'];
        actualRedeemedStroops: string;
        actualSettledAt: string;
        txHash: string;
      };

    try {
      const comparison = compareForecastToRedemptionOutcome({
        forecastId,
        depositorAddress,
        actorAddress,
        horizonLabel,
        actualRedeemedStroops: BigInt(actualRedeemedStroops),
        actualSettledAt,
        txHash,
      });

      res.json({
        success: true,
        data: serializeBigIntJson(comparison),
      });
    } catch (err) {
      if (err instanceof LenderLiquidityForecastError) {
        throw new AppError(err.message, err.statusCode, ErrorCode.VALIDATION_ERROR);
      }
      throw err;
    }
  },
);

/**
 * GET /api/pool/depositor/:address/yield-attribution
 * Attributes realized yield to interest, fees, incentives, and rounding with reconciliation.
 */
export const getDepositorYieldAttributionEndpoint = asyncHandler(
  async (req: Request, res: Response) => {
    const depositorAddress = req.params.address as string;
    const actorAddress = req.user?.publicKey ?? '';

    let depRes;
    let poolRes;
    let eventsRes;
    try {
      [depRes, poolRes, eventsRes] = await Promise.all([
        query(
          `SELECT
             COALESCE(SUM(CASE WHEN event_type = 'Deposit' THEN CAST(amount AS NUMERIC) ELSE 0 END), 0)
               - COALESCE(SUM(CASE WHEN event_type = 'Withdraw' THEN CAST(amount AS NUMERIC) ELSE 0 END), 0)
               AS deposit_amount
           FROM contract_events
           WHERE event_type IN ('Deposit', 'Withdraw') AND address = $1`,
          [depositorAddress],
        ),
        query(
          `SELECT
             COALESCE(SUM(CASE WHEN event_type = 'Deposit' THEN CAST(amount AS NUMERIC) ELSE 0 END), 0)
               - COALESCE(SUM(CASE WHEN event_type = 'Withdraw' THEN CAST(amount AS NUMERIC) ELSE 0 END), 0)
               AS pool_total
           FROM contract_events
           WHERE event_type IN ('Deposit', 'Withdraw')`,
        ),
        query(
          `SELECT id, event_type, amount, ledger, ledger_closed_at, tx_hash
           FROM contract_events
           WHERE event_type IN ('YieldDistributed', 'LoanRepaid', 'FeeCollected', 'IncentiveDistributed', 'InterestAccrued')
           ORDER BY ledger ASC, id ASC
           LIMIT 200`,
        ),
      ]);
    } catch {
      throw new AppError(
        'Yield attribution data source is temporarily unavailable',
        503,
        ErrorCode.SERVICE_UNAVAILABLE,
      );
    }

    const depositorWeight = parseDbAmountToStroops(depRes.rows[0]?.deposit_amount ?? 0);
    const totalPoolWeight = parseDbAmountToStroops(poolRes.rows[0]?.pool_total ?? 0);
    const effectivePoolWeight =
      totalPoolWeight > 0n ? totalPoolWeight : depositorWeight > 0n ? depositorWeight : 1n;

    const sourceEvents: YieldSourceEvent[] = (
      eventsRes.rows as Array<Record<string, unknown>>
    ).map((row) => {
      const eventType = String(row.event_type) as YieldSourceEvent['eventType'];
      const category: YieldSourceEvent['category'] =
        eventType === 'FeeCollected'
          ? 'FEES'
          : eventType === 'IncentiveDistributed'
            ? 'INCENTIVES'
            : 'INTEREST';
      return {
        eventId: String(row.id),
        txHash: String(row.tx_hash ?? ''),
        ledger: Number(row.ledger ?? 0),
        ledgerClosedAt: row.ledger_closed_at
          ? new Date(String(row.ledger_closed_at)).toISOString()
          : new Date(0).toISOString(),
        eventType,
        category,
        poolGrossAmountStroops: parseDbAmountToStroops(row.amount ?? 0),
        depositorWeight: depositorWeight > 0n ? depositorWeight : 0n,
        totalPoolWeight: effectivePoolWeight,
      };
    });

    try {
      const prelim = attributeRealizedYield({
        depositorAddress,
        actorAddress,
        sourceEvents,
        poolAccountingTotalStroops: 0n,
      });
      const report = attributeRealizedYield({
        depositorAddress,
        actorAddress,
        sourceEvents,
        poolAccountingTotalStroops: prelim.breakdown.totalRealizedYieldStroops,
      });

      res.json({
        success: true,
        data: serializeBigIntJson(report),
      });
    } catch (err) {
      if (err instanceof LenderYieldAttributionError) {
        throw new AppError(err.message, err.statusCode, ErrorCode.VALIDATION_ERROR);
      }
      throw err;
    }
  },
);
