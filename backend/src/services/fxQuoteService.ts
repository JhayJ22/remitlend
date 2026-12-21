/**
 * FX quote lifecycle & realized-rate reconciliation service (#663).
 *
 * Models quote source, quoted rate (exact integer scaled by RATE_SCALE = 10^7),
 * expiry, spread (basis points), and realized settlement rate. Rejects expired or
 * non-active quotes before authorization without partial financial side effects,
 * and retains the final realized rate for receipt and reconciliation.
 */

import crypto from 'node:crypto';
import { query } from '../db/connection.js';
import { withTransaction } from '../db/transaction.js';
import { AppError } from '../errors/AppError.js';

export const RATE_SCALE = 10_000_000n;
export const BPS_DENOMINATOR = 10_000n;

export const FX_QUOTE_STATUSES = [
  'active',
  'authorized',
  'settled',
  'expired',
  'cancelled',
] as const;

export type FxQuoteStatus = (typeof FX_QUOTE_STATUSES)[number];

export interface FxQuote {
  id: string;
  corridorId: string | null;
  corridorVersion: number | null;
  sendCurrency: string;
  payoutCurrency: string;
  /** Exact integer minor units (10^7 = 1 unit). */
  sendAmountMinor: string;
  quoteSource: string;
  /** Exact integer scaled by rateScale (default 10^7). */
  quotedRateScaled: string;
  rateScale: string;
  spreadBps: number;
  /** Exact integer minor units after applying spread. */
  quotedPayoutMinor: string;
  status: FxQuoteStatus;
  expiresAt: string;
  authorizedAt: string | null;
  realizedRateScaled: string | null;
  realizedPayoutMinor: string | null;
  rateVarianceBps: number | null;
  reconciledAt: string | null;
  remittanceId: string | null;
  createdBy: string | null;
  createdAt: string;
}

export interface CreateFxQuoteInput {
  corridorId?: string | null;
  corridorVersion?: number | null;
  sendCurrency: string;
  payoutCurrency: string;
  sendAmountMinor: bigint | string;
  quoteSource: string;
  quotedRateScaled: bigint | string;
  spreadBps?: number;
  ttlSeconds?: number;
  expiresAt?: string | Date;
  now?: Date;
}

export interface ReconcileFxQuoteInput {
  realizedRateScaled: bigint | string;
  realizedPayoutMinor: bigint | string;
  now?: Date;
}

function parsePositiveBigInt(value: bigint | string, field: string): bigint {
  const str = typeof value === 'bigint' ? value.toString() : String(value).trim();
  if (!/^\d+$/.test(str)) {
    throw AppError.badRequest(`${field} must be a positive integer string`, undefined, field);
  }
  const parsed = BigInt(str);
  if (parsed <= 0n) {
    throw AppError.badRequest(`${field} must be greater than 0`, undefined, field);
  }
  return parsed;
}

function parseNonNegativeBigInt(value: bigint | string, field: string): bigint {
  const str = typeof value === 'bigint' ? value.toString() : String(value).trim();
  if (!/^\d+$/.test(str)) {
    throw AppError.badRequest(`${field} must be a non-negative integer string`, undefined, field);
  }
  return BigInt(str);
}

/**
 * Pure calculation of effective rate and quoted payout in exact integer minor units.
 */
export function calculateQuotedPayoutMinor(
  sendAmountMinor: bigint,
  quotedRateScaled: bigint,
  spreadBps: number,
  rateScale: bigint = RATE_SCALE,
): { effectiveRateScaled: bigint; quotedPayoutMinor: bigint } {
  if (!Number.isInteger(spreadBps) || spreadBps < 0 || spreadBps > 10_000) {
    throw AppError.badRequest('spreadBps must be an integer between 0 and 10000');
  }
  if (sendAmountMinor <= 0n || quotedRateScaled <= 0n || rateScale <= 0n) {
    throw AppError.badRequest('sendAmountMinor, quotedRateScaled, and rateScale must be positive');
  }

  const effectiveRateScaled =
    (quotedRateScaled * (BPS_DENOMINATOR - BigInt(spreadBps))) / BPS_DENOMINATOR;
  const quotedPayoutMinor = (sendAmountMinor * effectiveRateScaled) / rateScale;

  return { effectiveRateScaled, quotedPayoutMinor };
}

/**
 * Pure validation of an FX quote prior to authorization.
 * Rejects expired, cancelled, or already-used quotes before any financial side effects.
 */
export function validateQuoteForAuthorizationPure(
  quote: FxQuote,
  expected: {
    sendCurrency: string;
    payoutCurrency: string;
    sendAmountMinor: bigint;
    remittanceId?: string;
    now?: Date;
  },
): FxQuote {
  const now = expected.now ?? new Date();

  if (quote.status === 'cancelled') {
    throw new AppError(`FX quote ${quote.id} has been cancelled`, 409, true, undefined, 'fxQuoteId', {
      code: 'FX_QUOTE_CANCELLED',
      quoteId: quote.id,
    });
  }

  if (quote.status === 'settled') {
    throw new AppError(
      `FX quote ${quote.id} has already been settled`,
      409,
      true,
      undefined,
      'fxQuoteId',
      { code: 'FX_QUOTE_ALREADY_SETTLED', quoteId: quote.id },
    );
  }

  if (quote.status === 'expired' || now >= new Date(quote.expiresAt)) {
    throw new AppError(
      `FX quote ${quote.id} expired at ${quote.expiresAt}`,
      409,
      true,
      undefined,
      'fxQuoteId',
      {
        code: 'FX_QUOTE_EXPIRED',
        quoteId: quote.id,
        expiresAt: quote.expiresAt,
      },
    );
  }

  if (quote.status === 'authorized') {
    if (expected.remittanceId && quote.remittanceId === expected.remittanceId) {
      return quote;
    }
    throw new AppError(
      `FX quote ${quote.id} is already authorized for another remittance`,
      409,
      true,
      undefined,
      'fxQuoteId',
      { code: 'FX_QUOTE_ALREADY_AUTHORIZED', quoteId: quote.id },
    );
  }

  const sendCurrency = expected.sendCurrency.trim().toUpperCase();
  const payoutCurrency = expected.payoutCurrency.trim().toUpperCase();

  if (quote.sendCurrency !== sendCurrency || quote.payoutCurrency !== payoutCurrency) {
    throw AppError.badRequest(
      `FX quote ${quote.id} currency pair ${quote.sendCurrency}->${quote.payoutCurrency} does not match ${sendCurrency}->${payoutCurrency}`,
    );
  }

  if (BigInt(quote.sendAmountMinor) !== expected.sendAmountMinor) {
    throw AppError.badRequest(
      `FX quote ${quote.id} sendAmountMinor ${quote.sendAmountMinor} does not match requested ${expected.sendAmountMinor.toString()}`,
    );
  }

  return quote;
}

/**
 * Pure reconciliation of realized settlement rate against the quoted rate.
 */
export function reconcileRealizedRatePure(
  quote: FxQuote,
  realizedRateScaled: bigint,
  realizedPayoutMinor: bigint,
  now: Date = new Date(),
): {
  status: 'settled';
  realizedRateScaled: string;
  realizedPayoutMinor: string;
  rateVarianceBps: number;
  reconciledAt: string;
} {
  if (quote.status !== 'authorized' && quote.status !== 'settled') {
    throw new AppError(
      `FX quote ${quote.id} must be authorized before settlement reconciliation (current status: ${quote.status})`,
      409,
      true,
      undefined,
      'fxQuoteId',
      { code: 'FX_QUOTE_NOT_AUTHORIZED', quoteId: quote.id, status: quote.status },
    );
  }

  if (realizedRateScaled <= 0n) {
    throw AppError.badRequest('realizedRateScaled must be greater than 0');
  }
  if (realizedPayoutMinor < 0n) {
    throw AppError.badRequest('realizedPayoutMinor must be non-negative');
  }

  const quoted = BigInt(quote.quotedRateScaled);
  const diff = realizedRateScaled - quoted;
  const rateVarianceBps = Number((diff * BPS_DENOMINATOR) / quoted);

  return {
    status: 'settled',
    realizedRateScaled: realizedRateScaled.toString(),
    realizedPayoutMinor: realizedPayoutMinor.toString(),
    rateVarianceBps,
    reconciledAt: now.toISOString(),
  };
}

function mapRowToFxQuote(row: Record<string, unknown>): FxQuote {
  return {
    id: String(row.id),
    corridorId: row.corridor_id == null ? null : String(row.corridor_id),
    corridorVersion: row.corridor_version == null ? null : Number(row.corridor_version),
    sendCurrency: String(row.send_currency),
    payoutCurrency: String(row.payout_currency),
    sendAmountMinor: String(row.send_amount_minor),
    quoteSource: String(row.quote_source),
    quotedRateScaled: String(row.quoted_rate_scaled),
    rateScale: String(row.rate_scale ?? RATE_SCALE.toString()),
    spreadBps: Number(row.spread_bps),
    quotedPayoutMinor: String(row.quoted_payout_minor),
    status: String(row.status) as FxQuoteStatus,
    expiresAt:
      row.expires_at instanceof Date ? row.expires_at.toISOString() : String(row.expires_at),
    authorizedAt:
      row.authorized_at == null
        ? null
        : row.authorized_at instanceof Date
          ? row.authorized_at.toISOString()
          : String(row.authorized_at),
    realizedRateScaled:
      row.realized_rate_scaled == null ? null : String(row.realized_rate_scaled),
    realizedPayoutMinor:
      row.realized_payout_minor == null ? null : String(row.realized_payout_minor),
    rateVarianceBps: row.rate_variance_bps == null ? null : Number(row.rate_variance_bps),
    reconciledAt:
      row.reconciled_at == null
        ? null
        : row.reconciled_at instanceof Date
          ? row.reconciled_at.toISOString()
          : String(row.reconciled_at),
    remittanceId: row.remittance_id == null ? null : String(row.remittance_id),
    createdBy: row.created_by == null ? null : String(row.created_by),
    createdAt:
      row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

export const fxQuoteService = {
  async createQuote(input: CreateFxQuoteInput, actorId: string | null = null): Promise<FxQuote> {
    const now = input.now ?? new Date();
    const sendCurrency = input.sendCurrency.trim().toUpperCase();
    const payoutCurrency = input.payoutCurrency.trim().toUpperCase();
    const quoteSource = input.quoteSource.trim();

    if (!sendCurrency || !payoutCurrency) {
      throw AppError.badRequest('sendCurrency and payoutCurrency are required');
    }
    if (!quoteSource) {
      throw AppError.badRequest('quoteSource is required');
    }

    const sendAmountMinor = parsePositiveBigInt(input.sendAmountMinor, 'sendAmountMinor');
    const quotedRateScaled = parsePositiveBigInt(input.quotedRateScaled, 'quotedRateScaled');
    const spreadBps = input.spreadBps ?? 0;

    let expiresAt: Date;
    if (input.expiresAt !== undefined) {
      expiresAt = input.expiresAt instanceof Date ? input.expiresAt : new Date(input.expiresAt);
    } else {
      const ttlSeconds = input.ttlSeconds ?? 120;
      if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0 || ttlSeconds > 3600) {
        throw AppError.badRequest('ttlSeconds must be an integer between 1 and 3600');
      }
      expiresAt = new Date(now.getTime() + ttlSeconds * 1000);
    }

    if (Number.isNaN(expiresAt.getTime()) || expiresAt <= now) {
      throw AppError.badRequest('expiresAt must be a valid future timestamp');
    }

    const { quotedPayoutMinor } = calculateQuotedPayoutMinor(
      sendAmountMinor,
      quotedRateScaled,
      spreadBps,
    );

    const id = crypto.randomUUID();
    const result = await query(
      `INSERT INTO fx_quotes (
        id, corridor_id, corridor_version, send_currency, payout_currency,
        send_amount_minor, quote_source, quoted_rate_scaled, rate_scale,
        spread_bps, quoted_payout_minor, status, expires_at, created_by
      ) VALUES (
        $1, $2, $3, $4, $5,
        $6, $7, $8, $9,
        $10, $11, 'active', $12, $13
      ) RETURNING *`,
      [
        id,
        input.corridorId ? input.corridorId.trim().toUpperCase() : null,
        input.corridorVersion ?? null,
        sendCurrency,
        payoutCurrency,
        sendAmountMinor.toString(),
        quoteSource,
        quotedRateScaled.toString(),
        RATE_SCALE.toString(),
        spreadBps,
        quotedPayoutMinor.toString(),
        expiresAt.toISOString(),
        actorId,
      ],
    );

    return mapRowToFxQuote(result.rows[0] as Record<string, unknown>);
  },

  async getQuote(quoteId: string, now: Date = new Date()): Promise<FxQuote> {
    const result = await query(`SELECT * FROM fx_quotes WHERE id = $1 LIMIT 1`, [quoteId]);
    if (!result.rows[0]) {
      throw AppError.notFound(`FX quote not found: ${quoteId}`);
    }
    const quote = mapRowToFxQuote(result.rows[0] as Record<string, unknown>);
    if (quote.status === 'active' && now >= new Date(quote.expiresAt)) {
      return { ...quote, status: 'expired' };
    }
    return quote;
  },

  async authorizeQuote(
    quoteId: string,
    expected: {
      sendCurrency: string;
      payoutCurrency: string;
      sendAmountMinor: bigint | string;
      remittanceId: string;
      now?: Date;
    },
  ): Promise<FxQuote> {
    const now = expected.now ?? new Date();
    const sendAmountMinor = parsePositiveBigInt(expected.sendAmountMinor, 'sendAmountMinor');

    return withTransaction(async (client) => {
      const res = await client.query(`SELECT * FROM fx_quotes WHERE id = $1 FOR UPDATE`, [
        quoteId,
      ]);
      if (!res.rows[0]) {
        throw AppError.notFound(`FX quote not found: ${quoteId}`);
      }
      const quote = mapRowToFxQuote(res.rows[0] as Record<string, unknown>);

      if (quote.status === 'active' && now >= new Date(quote.expiresAt)) {
        await client.query(`UPDATE fx_quotes SET status = 'expired' WHERE id = $1`, [quoteId]);
      }

      const validated = validateQuoteForAuthorizationPure(quote, {
        sendCurrency: expected.sendCurrency,
        payoutCurrency: expected.payoutCurrency,
        sendAmountMinor,
        remittanceId: expected.remittanceId,
        now,
      });

      if (validated.status === 'authorized') {
        return validated;
      }

      const updated = await client.query(
        `UPDATE fx_quotes
         SET status = 'authorized', authorized_at = $1, remittance_id = $2
         WHERE id = $3
         RETURNING *`,
        [now.toISOString(), expected.remittanceId, quoteId],
      );

      return mapRowToFxQuote(updated.rows[0] as Record<string, unknown>);
    });
  },

  async reconcileSettlementRate(
    quoteId: string,
    input: ReconcileFxQuoteInput,
  ): Promise<FxQuote> {
    const now = input.now ?? new Date();
    const realizedRateScaled = parsePositiveBigInt(input.realizedRateScaled, 'realizedRateScaled');
    const realizedPayoutMinor = parseNonNegativeBigInt(
      input.realizedPayoutMinor,
      'realizedPayoutMinor',
    );

    return withTransaction(async (client) => {
      const res = await client.query(`SELECT * FROM fx_quotes WHERE id = $1 FOR UPDATE`, [
        quoteId,
      ]);
      if (!res.rows[0]) {
        throw AppError.notFound(`FX quote not found: ${quoteId}`);
      }
      const quote = mapRowToFxQuote(res.rows[0] as Record<string, unknown>);

      if (quote.status === 'settled') {
        if (
          quote.realizedRateScaled === realizedRateScaled.toString() &&
          quote.realizedPayoutMinor === realizedPayoutMinor.toString()
        ) {
          return quote;
        }
        throw new AppError(
          `FX quote ${quote.id} is already settled with a different realized rate`,
          409,
          true,
          undefined,
          'fxQuoteId',
          { code: 'FX_QUOTE_ALREADY_SETTLED', quoteId: quote.id },
        );
      }

      const reconciled = reconcileRealizedRatePure(
        quote,
        realizedRateScaled,
        realizedPayoutMinor,
        now,
      );

      const updated = await client.query(
        `UPDATE fx_quotes
         SET status = $1,
             realized_rate_scaled = $2,
             realized_payout_minor = $3,
             rate_variance_bps = $4,
             reconciled_at = $5
         WHERE id = $6
         RETURNING *`,
        [
          reconciled.status,
          reconciled.realizedRateScaled,
          reconciled.realizedPayoutMinor,
          reconciled.rateVarianceBps,
          reconciled.reconciledAt,
          quoteId,
        ],
      );

      if (quote.remittanceId) {
        await client.query(
          `UPDATE remittances
           SET realized_rate_scaled = $1, updated_at = $2
           WHERE id = $3`,
          [reconciled.realizedRateScaled, now.toISOString(), quote.remittanceId],
        );
      }

      return mapRowToFxQuote(updated.rows[0] as Record<string, unknown>);
    });
  },
};
