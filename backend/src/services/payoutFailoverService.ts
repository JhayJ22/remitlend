/**
 * Safe payout-provider failover service (#665).
 *
 * Implements corridor-scoped provider selection and failover rules that
 * distinguish safe pre-submission retries from ambiguous in-flight transfers,
 * preventing duplicate value movement.
 */

import crypto from 'node:crypto';
import { query } from '../db/connection.js';
import { withTransaction } from '../db/transaction.js';
import { AppError } from '../errors/AppError.js';

export const PROVIDER_HEALTH_STATUSES = ['healthy', 'degraded', 'outage'] as const;
export type ProviderHealthStatus = (typeof PROVIDER_HEALTH_STATUSES)[number];

export const PAYOUT_ATTEMPT_STATES = [
  'pre_submission',
  'submitted',
  'ambiguous_in_flight',
  'settled',
  'failed_retryable',
  'failed_terminal',
] as const;

export type PayoutAttemptState = (typeof PAYOUT_ATTEMPT_STATES)[number];

const ALLOWED_TRANSITIONS: Record<PayoutAttemptState, readonly PayoutAttemptState[]> = {
  pre_submission: ['submitted', 'ambiguous_in_flight', 'failed_retryable', 'failed_terminal'],
  submitted: ['settled', 'ambiguous_in_flight', 'failed_terminal'],
  ambiguous_in_flight: ['settled', 'failed_retryable', 'failed_terminal'],
  settled: [],
  failed_retryable: [],
  failed_terminal: [],
};

export interface CorridorPayoutProvider {
  id: string;
  corridorId: string;
  providerId: string;
  priority: number;
  healthStatus: ProviderHealthStatus;
  supportsFailover: boolean;
  updatedAt: string;
}

export interface PayoutAttempt {
  id: string;
  remittanceId: string;
  corridorId: string;
  providerId: string;
  attemptNumber: number;
  idempotencyKey: string;
  state: PayoutAttemptState;
  failureReason: string | null;
  externalRef: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Pure corridor-scoped provider selection.
 * Prefers `healthy` over `degraded` and orders by ascending `priority`,
 * skipping `outage` providers and any excluded providers from prior failed attempts.
 */
export function selectProviderPure(
  providers: CorridorPayoutProvider[],
  excludedProviderIds: string[] = [],
): CorridorPayoutProvider {
  const excluded = new Set(excludedProviderIds);
  const eligible = providers
    .filter((p) => p.healthStatus !== 'outage' && !excluded.has(p.providerId))
    .sort((a, b) => {
      if (a.healthStatus !== b.healthStatus) {
        return a.healthStatus === 'healthy' ? -1 : 1;
      }
      return a.priority - b.priority;
    });

  if (eligible.length === 0) {
    throw new AppError(
      'No healthy or degraded payout providers available for corridor',
      503,
      true,
      undefined,
      'corridorId',
      { code: 'CORRIDOR_ALL_PROVIDERS_UNAVAILABLE', excludedProviderIds },
    );
  }

  return eligible[0];
}

/**
 * Pure failover safety gate.
 * Distinguishes safe pre-submission retries (`failed_retryable`) from ambiguous
 * in-flight (`submitted`, `ambiguous_in_flight`) and `settled` transfers so
 * duplicate value movement is strictly prevented.
 */
export function evaluateFailoverEligibilityPure(existingAttempts: PayoutAttempt[]): {
  canFailover: boolean;
  excludedProviderIds: string[];
  nextAttemptNumber: number;
} {
  for (const attempt of existingAttempts) {
    if (attempt.state === 'settled') {
      throw new AppError(
        `Remittance ${attempt.remittanceId} is already settled on provider ${attempt.providerId}`,
        409,
        true,
        undefined,
        'remittanceId',
        { code: 'PAYOUT_ALREADY_SETTLED', attemptId: attempt.id, providerId: attempt.providerId },
      );
    }

    if (attempt.state === 'submitted' || attempt.state === 'ambiguous_in_flight') {
      throw new AppError(
        `Cannot failover remittance ${attempt.remittanceId}: attempt ${attempt.id} on ${attempt.providerId} is ${attempt.state} and must be reconciled first to prevent duplicate value movement`,
        409,
        true,
        undefined,
        'remittanceId',
        {
          code: 'PAYOUT_AMBIGUOUS_IN_FLIGHT',
          attemptId: attempt.id,
          providerId: attempt.providerId,
          state: attempt.state,
        },
      );
    }

    if (attempt.state === 'pre_submission') {
      throw new AppError(
        `Remittance ${attempt.remittanceId} already has an active pre_submission attempt ${attempt.id}`,
        409,
        true,
        undefined,
        'remittanceId',
        { code: 'PAYOUT_ATTEMPT_IN_PROGRESS', attemptId: attempt.id },
      );
    }

    if (attempt.state === 'failed_terminal') {
      throw new AppError(
        `Remittance ${attempt.remittanceId} has a terminal failure on ${attempt.providerId} and cannot be retried`,
        409,
        true,
        undefined,
        'remittanceId',
        { code: 'PAYOUT_TERMINAL_FAILURE', attemptId: attempt.id, providerId: attempt.providerId },
      );
    }
  }

  const excludedProviderIds = existingAttempts.map((a) => a.providerId);
  const maxAttempt = existingAttempts.reduce((max, a) => Math.max(max, a.attemptNumber), 0);

  return {
    canFailover: true,
    excludedProviderIds,
    nextAttemptNumber: maxAttempt + 1,
  };
}

export function assertValidAttemptTransition(
  currentState: PayoutAttemptState,
  nextState: PayoutAttemptState,
): void {
  if (!ALLOWED_TRANSITIONS[currentState].includes(nextState)) {
    throw new AppError(
      `Invalid payout attempt transition from '${currentState}' to '${nextState}'`,
      409,
      true,
      undefined,
      'state',
      { code: 'INVALID_PAYOUT_STATE_TRANSITION', currentState, nextState },
    );
  }
}

function mapRowToProvider(row: Record<string, unknown>): CorridorPayoutProvider {
  return {
    id: String(row.id),
    corridorId: String(row.corridor_id),
    providerId: String(row.provider_id),
    priority: Number(row.priority),
    healthStatus: String(row.health_status) as ProviderHealthStatus,
    supportsFailover: Boolean(row.supports_failover),
    updatedAt:
      row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  };
}

function mapRowToAttempt(row: Record<string, unknown>): PayoutAttempt {
  return {
    id: String(row.id),
    remittanceId: String(row.remittance_id),
    corridorId: String(row.corridor_id),
    providerId: String(row.provider_id),
    attemptNumber: Number(row.attempt_number),
    idempotencyKey: String(row.idempotency_key),
    state: String(row.state) as PayoutAttemptState,
    failureReason: row.failure_reason == null ? null : String(row.failure_reason),
    externalRef: row.external_ref == null ? null : String(row.external_ref),
    createdAt:
      row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updatedAt:
      row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  };
}

export const payoutFailoverService = {
  async listCorridorProviders(corridorId: string): Promise<CorridorPayoutProvider[]> {
    const normalized = corridorId.trim().toUpperCase();
    const res = await query(
      `SELECT * FROM corridor_payout_providers WHERE corridor_id = $1 ORDER BY priority ASC`,
      [normalized],
    );
    return res.rows.map((r) => mapRowToProvider(r as Record<string, unknown>));
  },

  async updateProviderHealth(
    corridorId: string,
    providerId: string,
    healthStatus: ProviderHealthStatus,
  ): Promise<CorridorPayoutProvider> {
    if (!PROVIDER_HEALTH_STATUSES.includes(healthStatus)) {
      throw AppError.badRequest(`Invalid healthStatus: ${healthStatus}`);
    }
    const res = await query(
      `UPDATE corridor_payout_providers
       SET health_status = $1, updated_at = $2
       WHERE corridor_id = $3 AND provider_id = $4
       RETURNING *`,
      [healthStatus, new Date().toISOString(), corridorId.trim().toUpperCase(), providerId.trim()],
    );
    if (!res.rows[0]) {
      throw AppError.notFound(`Provider ${providerId} not found for corridor ${corridorId}`);
    }
    return mapRowToProvider(res.rows[0] as Record<string, unknown>);
  },

  async initiateOrFailoverPayout(input: {
    remittanceId: string;
    corridorId: string;
    idempotencyKey: string;
  }): Promise<{ attempt: PayoutAttempt; idempotentReplay: boolean }> {
    const normalizedCorridorId = input.corridorId.trim().toUpperCase();
    if (!input.idempotencyKey || !input.idempotencyKey.trim()) {
      throw AppError.badRequest('idempotencyKey is required');
    }
    const idempotencyKey = input.idempotencyKey.trim();

    return withTransaction(async (client) => {
      const existingRes = await client.query(
        `SELECT * FROM payout_attempts WHERE remittance_id = $1 ORDER BY attempt_number ASC FOR UPDATE`,
        [input.remittanceId],
      );
      const existingAttempts = existingRes.rows.map((r) =>
        mapRowToAttempt(r as Record<string, unknown>),
      );

      const replay = existingAttempts.find((a) => a.idempotencyKey === idempotencyKey);
      if (replay) {
        return { attempt: replay, idempotentReplay: true };
      }

      const { excludedProviderIds, nextAttemptNumber } =
        evaluateFailoverEligibilityPure(existingAttempts);

      const providersRes = await client.query(
        `SELECT * FROM corridor_payout_providers WHERE corridor_id = $1 ORDER BY priority ASC`,
        [normalizedCorridorId],
      );
      const providers = providersRes.rows.map((r) => mapRowToProvider(r as Record<string, unknown>));

      const selected = selectProviderPure(providers, excludedProviderIds);
      const id = crypto.randomUUID();
      const now = new Date().toISOString();

      const insertRes = await client.query(
        `INSERT INTO payout_attempts (
          id, remittance_id, corridor_id, provider_id, attempt_number,
          idempotency_key, state, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, 'pre_submission', $7, $7)
        RETURNING *`,
        [
          id,
          input.remittanceId,
          normalizedCorridorId,
          selected.providerId,
          nextAttemptNumber,
          idempotencyKey,
          now,
        ],
      );

      return {
        attempt: mapRowToAttempt(insertRes.rows[0] as Record<string, unknown>),
        idempotentReplay: false,
      };
    });
  },

  async transitionAttemptState(
    attemptId: string,
    nextState: PayoutAttemptState,
    details: { externalRef?: string; failureReason?: string } = {},
  ): Promise<PayoutAttempt> {
    if (!PAYOUT_ATTEMPT_STATES.includes(nextState)) {
      throw AppError.badRequest(`Invalid payout attempt state: ${nextState}`);
    }

    return withTransaction(async (client) => {
      const res = await client.query(`SELECT * FROM payout_attempts WHERE id = $1 FOR UPDATE`, [
        attemptId,
      ]);
      if (!res.rows[0]) {
        throw AppError.notFound(`Payout attempt not found: ${attemptId}`);
      }

      const current = mapRowToAttempt(res.rows[0] as Record<string, unknown>);
      assertValidAttemptTransition(current.state, nextState);

      const updated = await client.query(
        `UPDATE payout_attempts
         SET state = $1,
             external_ref = COALESCE($2, external_ref),
             failure_reason = COALESCE($3, failure_reason),
             updated_at = $4
         WHERE id = $5
         RETURNING *`,
        [
          nextState,
          details.externalRef ?? null,
          details.failureReason ?? null,
          new Date().toISOString(),
          attemptId,
        ],
      );

      return mapRowToAttempt(updated.rows[0] as Record<string, unknown>);
    });
  },
};
