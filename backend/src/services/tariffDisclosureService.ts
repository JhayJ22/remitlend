/**
 * Versioned corridor tariff & fee disclosure service (#667).
 *
 * Publishes explainable, exact integer minor-unit fee breakdowns (platform,
 * provider, network, and FX charges) from an immutable versioned tariff, and
 * ensures the displayed total reconciles 1:1 with the final settlement receipt.
 */

import crypto from 'node:crypto';
import { query } from '../db/connection.js';
import { withTransaction } from '../db/transaction.js';
import { AppError } from '../errors/AppError.js';

export const TARIFF_STATUSES = ['active', 'deprecated', 'retired'] as const;
export type TariffStatus = (typeof TARIFF_STATUSES)[number];

export const TARIFF_BPS_DENOMINATOR = 10_000n;

export interface CorridorTariff {
  id: string;
  tariffId: string;
  corridorId: string;
  version: number;
  status: TariffStatus;
  currency: string;
  platformFeeFixedMinor: string;
  platformFeeBps: number;
  providerFeeFixedMinor: string;
  providerFeeBps: number;
  networkFeeFixedMinor: string;
  fxMarkupBps: number;
  effectiveFrom: string;
  effectiveUntil: string | null;
  createdBy: string | null;
  createdAt: string;
}

export interface FeeLineItem {
  component: 'platform' | 'provider' | 'network' | 'fx';
  label: string;
  fixedMinor: string;
  rateBps: number;
  amountMinor: string;
}

export interface FeeDisclosure {
  tariffId: string;
  corridorId: string;
  tariffVersion: number;
  currency: string;
  sendAmountMinor: string;
  platformFeeMinor: string;
  providerFeeMinor: string;
  networkFeeMinor: string;
  fxFeeMinor: string;
  totalFeeMinor: string;
  totalPayableMinor: string;
  breakdown: FeeLineItem[];
  reconciles: boolean;
}

export interface PublishTariffVersionInput {
  tariffId?: string;
  corridorId: string;
  currency: string;
  platformFeeFixedMinor: string;
  platformFeeBps: number;
  providerFeeFixedMinor: string;
  providerFeeBps: number;
  networkFeeFixedMinor: string;
  fxMarkupBps: number;
  status?: TariffStatus;
  effectiveFrom?: string;
  effectiveUntil?: string | null;
}

function parseNonNegativeBigInt(value: bigint | string, field: string): bigint {
  const str = typeof value === 'bigint' ? value.toString() : String(value).trim();
  if (!/^\d+$/.test(str)) {
    throw AppError.badRequest(`${field} must be a non-negative integer string`, undefined, field);
  }
  return BigInt(str);
}

function assertValidBps(bps: number, field: string): void {
  if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) {
    throw AppError.badRequest(`${field} must be an integer between 0 and 10000`, undefined, field);
  }
}

/**
 * Pure fee disclosure calculation from a versioned tariff in exact integer minor units.
 */
export function calculateFeeDisclosurePure(
  tariff: CorridorTariff,
  sendAmountMinorInput: bigint | string,
  now: Date = new Date(),
): FeeDisclosure {
  if (tariff.status !== 'active') {
    throw AppError.badRequest(
      `Tariff ${tariff.tariffId} v${tariff.version} is ${tariff.status} and cannot be used for new disclosures`,
    );
  }

  if (now < new Date(tariff.effectiveFrom)) {
    throw AppError.badRequest(
      `Tariff ${tariff.tariffId} v${tariff.version} is not effective until ${tariff.effectiveFrom}`,
    );
  }

  if (tariff.effectiveUntil && now >= new Date(tariff.effectiveUntil)) {
    throw new AppError(
      `Tariff ${tariff.tariffId} v${tariff.version} has expired`,
      409,
      true,
      undefined,
      'tariffVersion',
      { code: 'TARIFF_VERSION_EXPIRED', corridorId: tariff.corridorId, version: tariff.version },
    );
  }

  const sendAmountMinor = parseNonNegativeBigInt(sendAmountMinorInput, 'sendAmountMinor');
  if (sendAmountMinor <= 0n) {
    throw AppError.badRequest('sendAmountMinor must be greater than 0');
  }

  const platformFixed = BigInt(tariff.platformFeeFixedMinor);
  const providerFixed = BigInt(tariff.providerFeeFixedMinor);
  const networkFixed = BigInt(tariff.networkFeeFixedMinor);

  const platformFeeMinor =
    platformFixed + (sendAmountMinor * BigInt(tariff.platformFeeBps)) / TARIFF_BPS_DENOMINATOR;
  const providerFeeMinor =
    providerFixed + (sendAmountMinor * BigInt(tariff.providerFeeBps)) / TARIFF_BPS_DENOMINATOR;
  const networkFeeMinor = networkFixed;
  const fxFeeMinor = (sendAmountMinor * BigInt(tariff.fxMarkupBps)) / TARIFF_BPS_DENOMINATOR;

  const totalFeeMinor = platformFeeMinor + providerFeeMinor + networkFeeMinor + fxFeeMinor;
  const totalPayableMinor = sendAmountMinor + totalFeeMinor;

  const breakdown: FeeLineItem[] = [
    {
      component: 'platform',
      label: 'Platform service fee',
      fixedMinor: platformFixed.toString(),
      rateBps: tariff.platformFeeBps,
      amountMinor: platformFeeMinor.toString(),
    },
    {
      component: 'provider',
      label: 'Payout provider fee',
      fixedMinor: providerFixed.toString(),
      rateBps: tariff.providerFeeBps,
      amountMinor: providerFeeMinor.toString(),
    },
    {
      component: 'network',
      label: 'Stellar network fee',
      fixedMinor: networkFixed.toString(),
      rateBps: 0,
      amountMinor: networkFeeMinor.toString(),
    },
    {
      component: 'fx',
      label: 'FX conversion charge',
      fixedMinor: '0',
      rateBps: tariff.fxMarkupBps,
      amountMinor: fxFeeMinor.toString(),
    },
  ];

  const sumMinor = breakdown.reduce((acc, item) => acc + BigInt(item.amountMinor), 0n);

  return {
    tariffId: tariff.tariffId,
    corridorId: tariff.corridorId,
    tariffVersion: tariff.version,
    currency: tariff.currency,
    sendAmountMinor: sendAmountMinor.toString(),
    platformFeeMinor: platformFeeMinor.toString(),
    providerFeeMinor: providerFeeMinor.toString(),
    networkFeeMinor: networkFeeMinor.toString(),
    fxFeeMinor: fxFeeMinor.toString(),
    totalFeeMinor: totalFeeMinor.toString(),
    totalPayableMinor: totalPayableMinor.toString(),
    breakdown,
    reconciles: sumMinor === totalFeeMinor,
  };
}

/**
 * Pure check that a settlement receipt fee total reconciles exactly with the
 * disclosed tariff total.
 */
export function reconcileReceiptWithDisclosurePure(
  disclosure: FeeDisclosure,
  receiptTotalFeeMinor: bigint | string,
): { reconciled: boolean; discrepancyMinor: string } {
  const disclosed = BigInt(disclosure.totalFeeMinor);
  const receipt = parseNonNegativeBigInt(receiptTotalFeeMinor, 'receiptTotalFeeMinor');
  const discrepancy = receipt - disclosed;

  return {
    reconciled: discrepancy === 0n,
    discrepancyMinor: discrepancy.toString(),
  };
}

function mapRowToTariff(row: Record<string, unknown>): CorridorTariff {
  return {
    id: String(row.id),
    tariffId: String(row.tariff_id),
    corridorId: String(row.corridor_id),
    version: Number(row.version),
    status: String(row.status) as TariffStatus,
    currency: String(row.currency),
    platformFeeFixedMinor: String(row.platform_fee_fixed_minor),
    platformFeeBps: Number(row.platform_fee_bps),
    providerFeeFixedMinor: String(row.provider_fee_fixed_minor),
    providerFeeBps: Number(row.provider_fee_bps),
    networkFeeFixedMinor: String(row.network_fee_fixed_minor),
    fxMarkupBps: Number(row.fx_markup_bps),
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

export const tariffDisclosureService = {
  async getTariff(corridorId: string, version?: number): Promise<CorridorTariff | null> {
    const normalizedId = corridorId.trim().toUpperCase();
    if (version !== undefined) {
      const result = await query(
        `SELECT * FROM corridor_tariffs WHERE corridor_id = $1 AND version = $2 LIMIT 1`,
        [normalizedId, version],
      );
      return result.rows[0] ? mapRowToTariff(result.rows[0] as Record<string, unknown>) : null;
    }

    const result = await query(
      `SELECT * FROM corridor_tariffs
       WHERE corridor_id = $1
       ORDER BY (status = 'active') DESC, version DESC
       LIMIT 1`,
      [normalizedId],
    );
    return result.rows[0] ? mapRowToTariff(result.rows[0] as Record<string, unknown>) : null;
  },

  async calculateDisclosure(input: {
    corridorId: string;
    tariffVersion?: number;
    sendAmountMinor: bigint | string;
    now?: Date;
  }): Promise<FeeDisclosure> {
    const normalizedId = input.corridorId.trim().toUpperCase();
    const latest = await this.getTariff(normalizedId);
    if (!latest) {
      throw AppError.notFound(`No tariff found for corridor ${normalizedId}`);
    }

    if (input.tariffVersion !== undefined && input.tariffVersion !== latest.version) {
      throw new AppError(
        `Tariff version ${input.tariffVersion} for corridor ${normalizedId} is stale; latest active version is ${latest.version}`,
        409,
        true,
        undefined,
        'tariffVersion',
        {
          code: 'TARIFF_VERSION_STALE',
          corridorId: normalizedId,
          requestedVersion: input.tariffVersion,
          latestVersion: latest.version,
        },
      );
    }

    return calculateFeeDisclosurePure(latest, input.sendAmountMinor, input.now);
  },

  async publishTariffVersion(
    input: PublishTariffVersionInput,
    actorId: string,
  ): Promise<CorridorTariff> {
    const normalizedCorridorId = input.corridorId.trim().toUpperCase();
    const currency = input.currency.trim().toUpperCase();
    const platformFixed = parseNonNegativeBigInt(
      input.platformFeeFixedMinor,
      'platformFeeFixedMinor',
    );
    const providerFixed = parseNonNegativeBigInt(
      input.providerFeeFixedMinor,
      'providerFeeFixedMinor',
    );
    const networkFixed = parseNonNegativeBigInt(
      input.networkFeeFixedMinor,
      'networkFeeFixedMinor',
    );
    assertValidBps(input.platformFeeBps, 'platformFeeBps');
    assertValidBps(input.providerFeeBps, 'providerFeeBps');
    assertValidBps(input.fxMarkupBps, 'fxMarkupBps');

    const tariffId = input.tariffId?.trim() || `TRF-${normalizedCorridorId}`;

    return withTransaction(async (client) => {
      const maxRes = await client.query(
        `SELECT COALESCE(MAX(version), 0) AS max_version FROM corridor_tariffs WHERE corridor_id = $1`,
        [normalizedCorridorId],
      );
      const nextVersion = Number(maxRes.rows[0]?.max_version ?? 0) + 1;

      if (nextVersion > 1 && (input.status ?? 'active') === 'active') {
        await client.query(
          `UPDATE corridor_tariffs
           SET status = 'deprecated'
           WHERE corridor_id = $1 AND status = 'active'`,
          [normalizedCorridorId],
        );
      }

      const id = crypto.randomUUID();
      const insertRes = await client.query(
        `INSERT INTO corridor_tariffs (
          id, tariff_id, corridor_id, version, status, currency,
          platform_fee_fixed_minor, platform_fee_bps,
          provider_fee_fixed_minor, provider_fee_bps,
          network_fee_fixed_minor, fx_markup_bps,
          effective_from, effective_until, created_by
        ) VALUES (
          $1, $2, $3, $4, $5, $6,
          $7, $8,
          $9, $10,
          $11, $12,
          COALESCE($13::timestamp, current_timestamp), $14::timestamp, $15
        ) RETURNING *`,
        [
          id,
          tariffId,
          normalizedCorridorId,
          nextVersion,
          input.status ?? 'active',
          currency,
          platformFixed.toString(),
          input.platformFeeBps,
          providerFixed.toString(),
          input.providerFeeBps,
          networkFixed.toString(),
          input.fxMarkupBps,
          input.effectiveFrom ?? null,
          input.effectiveUntil ?? null,
          actorId,
        ],
      );

      return mapRowToTariff(insertRes.rows[0] as Record<string, unknown>);
    });
  },
};
