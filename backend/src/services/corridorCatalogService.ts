/**
 * Versioned cross-border corridor catalog service (#660).
 *
 * Maintains an immutable, versioned registry of supported remittance corridors
 * (origin/destination countries, send/payout currencies, exact integer minor-unit
 * amount bounds, KYC tier requirements, settlement windows, and provider
 * availability). Rejects stale or unsupported selections before any financial
 * side effects occur.
 */

import crypto from 'node:crypto';
import { query } from '../db/connection.js';
import { withTransaction } from '../db/transaction.js';
import { AppError } from '../errors/AppError.js';

export const CORRIDOR_STATUSES = ['active', 'deprecated', 'retired'] as const;
export type CorridorStatus = (typeof CORRIDOR_STATUSES)[number];

export const PROVIDER_AVAILABILITY_STATUSES = ['available', 'degraded', 'unavailable'] as const;
export type ProviderAvailabilityStatus = (typeof PROVIDER_AVAILABILITY_STATUSES)[number];

export const KYC_TIERS = ['basic', 'standard', 'enhanced'] as const;
export type KycTier = (typeof KYC_TIERS)[number];

const KYC_TIER_RANK: Record<KycTier, number> = {
  basic: 1,
  standard: 2,
  enhanced: 3,
};

export interface CorridorCatalogEntry {
  id: string;
  corridorId: string;
  version: number;
  originCountry: string;
  destinationCountry: string;
  sendCurrency: string;
  payoutCurrency: string;
  /** Exact integer minor units (stroops, 10^7 = 1 unit), serialized as string. */
  minAmountMinor: string;
  /** Exact integer minor units (stroops, 10^7 = 1 unit), serialized as string. */
  maxAmountMinor: string;
  kycTierRequired: KycTier;
  settlementMinSeconds: number;
  settlementMaxSeconds: number;
  settlementWindowLabel: string;
  providerId: string;
  providerStatus: ProviderAvailabilityStatus;
  status: CorridorStatus;
  effectiveFrom: string;
  effectiveUntil: string | null;
  createdBy: string | null;
  createdAt: string;
}

export interface ListCorridorsFilters {
  originCountry?: string;
  destinationCountry?: string;
  sendCurrency?: string;
  payoutCurrency?: string;
  includeInactive?: boolean;
}

export interface ValidateCorridorInput {
  corridorId: string;
  corridorVersion: number;
  fromCurrency: string;
  toCurrency: string;
  /** Exact integer minor units (stroops) as bigint or integer string. */
  amountMinor: bigint | string;
  kycTier?: KycTier;
  now?: Date;
}

export interface PublishCorridorVersionInput {
  corridorId: string;
  originCountry: string;
  destinationCountry: string;
  sendCurrency: string;
  payoutCurrency: string;
  minAmountMinor: string;
  maxAmountMinor: string;
  kycTierRequired: KycTier;
  settlementMinSeconds: number;
  settlementMaxSeconds: number;
  settlementWindowLabel: string;
  providerId: string;
  providerStatus: ProviderAvailabilityStatus;
  status?: CorridorStatus;
  effectiveFrom?: string;
  effectiveUntil?: string | null;
}

/**
 * Convert a decimal amount string or number into exact integer minor units (stroops, 7 decimals)
 * without floating-point rounding drift.
 */
export function decimalToMinorUnits(amount: string | number, decimals = 7): bigint {
  const raw = typeof amount === 'number' ? amount.toString() : amount.trim();
  if (!/^\d+(\.\d+)?$/.test(raw)) {
    throw AppError.badRequest(`Invalid financial amount format: ${raw}`);
  }
  const [whole, frac = ''] = raw.split('.');
  if (frac.length > decimals) {
    throw AppError.badRequest(`Amount precision exceeds ${decimals} decimal places`);
  }
  const paddedFrac = frac.padEnd(decimals, '0');
  return BigInt(`${whole}${paddedFrac}`);
}

function mapRowToCorridor(row: Record<string, unknown>): CorridorCatalogEntry {
  return {
    id: String(row.id),
    corridorId: String(row.corridor_id),
    version: Number(row.version),
    originCountry: String(row.origin_country),
    destinationCountry: String(row.destination_country),
    sendCurrency: String(row.send_currency),
    payoutCurrency: String(row.payout_currency),
    minAmountMinor: String(row.min_amount_minor),
    maxAmountMinor: String(row.max_amount_minor),
    kycTierRequired: String(row.kyc_tier_required) as KycTier,
    settlementMinSeconds: Number(row.settlement_min_seconds),
    settlementMaxSeconds: Number(row.settlement_max_seconds),
    settlementWindowLabel: String(row.settlement_window_label),
    providerId: String(row.provider_id),
    providerStatus: String(row.provider_status) as ProviderAvailabilityStatus,
    status: String(row.status) as CorridorStatus,
    effectiveFrom:
      row.effective_from instanceof Date
        ? row.effective_from.toISOString()
        : String(row.effective_from),
    effectiveUntil:
      row.effective_until == null
        ? null
        : row.effective_until instanceof Date
          ? row.effective_until.toISOString()
          : String(row.effective_until),
    createdBy: row.created_by == null ? null : String(row.created_by),
    createdAt:
      row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

/**
 * Pure validation of a corridor selection against the latest active entry and
 * any requested version entry. Keeps business rules deterministic and testable.
 */
export function validateCorridorSelectionPure(
  latestEntry: CorridorCatalogEntry | null,
  requestedEntry: CorridorCatalogEntry | null,
  input: ValidateCorridorInput,
): CorridorCatalogEntry {
  if (!latestEntry) {
    throw AppError.badRequest(`Unsupported remittance corridor: ${input.corridorId}`);
  }

  const now = input.now ?? new Date();

  if (!Number.isInteger(input.corridorVersion) || input.corridorVersion < 1) {
    throw AppError.badRequest('corridorVersion must be a positive integer');
  }

  if (input.corridorVersion !== latestEntry.version) {
    throw new AppError(
      `Corridor ${input.corridorId} version ${input.corridorVersion} is stale; latest active version is ${latestEntry.version}`,
      409,
      true,
      undefined,
      'corridorVersion',
      {
        code: 'CORRIDOR_VERSION_STALE',
        corridorId: input.corridorId,
        requestedVersion: input.corridorVersion,
        latestVersion: latestEntry.version,
      },
    );
  }

  const target = requestedEntry ?? latestEntry;

  if (target.status !== 'active') {
    throw AppError.badRequest(
      `Corridor ${input.corridorId} v${target.version} is ${target.status} and cannot accept new remittances`,
    );
  }

  const effectiveFrom = new Date(target.effectiveFrom);
  if (now < effectiveFrom) {
    throw AppError.badRequest(
      `Corridor ${input.corridorId} v${target.version} is not effective until ${target.effectiveFrom}`,
    );
  }

  if (target.effectiveUntil) {
    const effectiveUntil = new Date(target.effectiveUntil);
    if (now >= effectiveUntil) {
      throw new AppError(
        `Corridor ${input.corridorId} v${target.version} has expired`,
        409,
        true,
        undefined,
        'corridorVersion',
        { code: 'CORRIDOR_VERSION_EXPIRED', corridorId: input.corridorId },
      );
    }
  }

  if (target.providerStatus === 'unavailable') {
    throw new AppError(
      `Provider ${target.providerId} for corridor ${input.corridorId} is currently unavailable`,
      503,
      true,
      undefined,
      'corridorId',
      { code: 'CORRIDOR_PROVIDER_UNAVAILABLE', providerId: target.providerId },
    );
  }

  const sendCurrency = input.fromCurrency.trim().toUpperCase();
  const payoutCurrency = input.toCurrency.trim().toUpperCase();

  if (sendCurrency !== target.sendCurrency || payoutCurrency !== target.payoutCurrency) {
    throw AppError.badRequest(
      `Currency pair ${sendCurrency}->${payoutCurrency} is not supported on corridor ${input.corridorId} (expected ${target.sendCurrency}->${target.payoutCurrency})`,
    );
  }

  const amountMinor =
    typeof input.amountMinor === 'bigint' ? input.amountMinor : BigInt(input.amountMinor);
  const minMinor = BigInt(target.minAmountMinor);
  const maxMinor = BigInt(target.maxAmountMinor);

  if (amountMinor < minMinor || amountMinor > maxMinor) {
    throw AppError.badRequest(
      `Amount ${amountMinor.toString()} minor units is outside corridor ${input.corridorId} bounds [${minMinor.toString()}, ${maxMinor.toString()}]`,
    );
  }

  const callerTier = input.kycTier ?? 'basic';
  if (KYC_TIER_RANK[callerTier] < KYC_TIER_RANK[target.kycTierRequired]) {
    throw AppError.forbidden(
      `Corridor ${input.corridorId} requires KYC tier '${target.kycTierRequired}' (caller has '${callerTier}')`,
    );
  }

  return target;
}

export const corridorCatalogService = {
  async listCorridors(filters: ListCorridorsFilters = {}): Promise<CorridorCatalogEntry[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (!filters.includeInactive) {
      conditions.push(`status = 'active'`);
    }
    if (filters.originCountry) {
      params.push(filters.originCountry.trim().toUpperCase());
      conditions.push(`origin_country = $${params.length}`);
    }
    if (filters.destinationCountry) {
      params.push(filters.destinationCountry.trim().toUpperCase());
      conditions.push(`destination_country = $${params.length}`);
    }
    if (filters.sendCurrency) {
      params.push(filters.sendCurrency.trim().toUpperCase());
      conditions.push(`send_currency = $${params.length}`);
    }
    if (filters.payoutCurrency) {
      params.push(filters.payoutCurrency.trim().toUpperCase());
      conditions.push(`payout_currency = $${params.length}`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const sql = `
      SELECT DISTINCT ON (corridor_id) *
      FROM corridor_catalog_entries
      ${whereClause}
      ORDER BY corridor_id ASC, version DESC
    `;

    const result = await query(sql, params);
    return result.rows.map((row) => mapRowToCorridor(row as Record<string, unknown>));
  },

  async getCorridor(corridorId: string, version?: number): Promise<CorridorCatalogEntry | null> {
    const normalizedId = corridorId.trim().toUpperCase();
    if (version !== undefined) {
      const result = await query(
        `SELECT * FROM corridor_catalog_entries WHERE corridor_id = $1 AND version = $2 LIMIT 1`,
        [normalizedId, version],
      );
      return result.rows[0] ? mapRowToCorridor(result.rows[0] as Record<string, unknown>) : null;
    }

    const result = await query(
      `SELECT * FROM corridor_catalog_entries
       WHERE corridor_id = $1
       ORDER BY (status = 'active') DESC, version DESC
       LIMIT 1`,
      [normalizedId],
    );
    return result.rows[0] ? mapRowToCorridor(result.rows[0] as Record<string, unknown>) : null;
  },

  async validateSelection(input: ValidateCorridorInput): Promise<CorridorCatalogEntry> {
    const normalizedId = input.corridorId.trim().toUpperCase();
    const latest = await this.getCorridor(normalizedId);
    const requested =
      latest && latest.version === input.corridorVersion
        ? latest
        : await this.getCorridor(normalizedId, input.corridorVersion);

    return validateCorridorSelectionPure(latest, requested, {
      ...input,
      corridorId: normalizedId,
    });
  },

  async publishCorridorVersion(
    input: PublishCorridorVersionInput,
    actorId: string,
  ): Promise<CorridorCatalogEntry> {
    const normalizedId = input.corridorId.trim().toUpperCase();
    const minMinor = BigInt(input.minAmountMinor);
    const maxMinor = BigInt(input.maxAmountMinor);
    if (minMinor <= 0n || maxMinor < minMinor) {
      throw AppError.badRequest('Invalid corridor amount bounds');
    }
    if (input.settlementMinSeconds < 0 || input.settlementMaxSeconds < input.settlementMinSeconds) {
      throw AppError.badRequest('Invalid settlement window seconds');
    }

    return withTransaction(async (client) => {
      const maxRes = await client.query(
        `SELECT COALESCE(MAX(version), 0) AS max_version FROM corridor_catalog_entries WHERE corridor_id = $1`,
        [normalizedId],
      );
      const nextVersion = Number(maxRes.rows[0]?.max_version ?? 0) + 1;

      if (nextVersion > 1 && (input.status ?? 'active') === 'active') {
        await client.query(
          `UPDATE corridor_catalog_entries
           SET status = 'deprecated'
           WHERE corridor_id = $1 AND status = 'active'`,
          [normalizedId],
        );
      }

      const id = crypto.randomUUID();
      const insertRes = await client.query(
        `INSERT INTO corridor_catalog_entries (
          id, corridor_id, version, origin_country, destination_country,
          send_currency, payout_currency, min_amount_minor, max_amount_minor,
          kyc_tier_required, settlement_min_seconds, settlement_max_seconds,
          settlement_window_label, provider_id, provider_status, status,
          effective_from, effective_until, created_by
        ) VALUES (
          $1, $2, $3, $4, $5,
          $6, $7, $8, $9,
          $10, $11, $12,
          $13, $14, $15, $16,
          COALESCE($17::timestamp, current_timestamp), $18::timestamp, $19
        ) RETURNING *`,
        [
          id,
          normalizedId,
          nextVersion,
          input.originCountry.trim().toUpperCase(),
          input.destinationCountry.trim().toUpperCase(),
          input.sendCurrency.trim().toUpperCase(),
          input.payoutCurrency.trim().toUpperCase(),
          minMinor.toString(),
          maxMinor.toString(),
          input.kycTierRequired,
          input.settlementMinSeconds,
          input.settlementMaxSeconds,
          input.settlementWindowLabel.trim(),
          input.providerId.trim(),
          input.providerStatus,
          input.status ?? 'active',
          input.effectiveFrom ?? null,
          input.effectiveUntil ?? null,
          actorId,
        ],
      );

      return mapRowToCorridor(insertRes.rows[0] as Record<string, unknown>);
    });
  },
};
