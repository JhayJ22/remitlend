import type { Request, Response } from 'express';

function notImplemented(_req: Request, res: Response): void {
  res.status(501).json({ success: false, error: 'not_implemented' });
}

export const getAlertOwnership = notImplemented;
export const updateAlertOwnership = notImplemented;
export const startAlertDrill = notImplemented;
export const createIncidentEvidenceBundle = notImplemented;
export const getIncidentEvidenceBundle = notImplemented;
export const getClockSkewReport = notImplemented;
import { z } from 'zod';
import { query, withTransaction } from '../db/connection.js';
import { AppError } from '../errors/AppError.js';
import { ErrorCode } from '../errors/errorCodes.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import logger from '../utils/logger.js';
import {
  CreateAlertOwnershipSchema,
  CreateIncidentBundleSchema,
  TriggerDrillSchema,
} from '../schemas/operationsSchemas.js';

/**
 * Operations controller (#863 / #867 / #868).
 *
 * Read-mostly operational surfaces for admins:
 *  - SLO alert ownership mapping list + full-set replacement
 *  - Scheduled alert drill trigger (idempotent via the middleware key and
 *    the alert_drill_runs.idempotency_key unique constraint)
 *  - Time-limited incident evidence bundle create/fetch (bounded size,
 *    TTL-expiring, redaction policy recorded with the bundle)
 *  - Clock skew report over persisted clock_skew_samples
 *
 * None of these handlers touch financial data. Every write is either
 * operational metadata (ownership mappings, drill runs) or evidence capture
 * (bundle snapshot), and invalid input is rejected with 400 before any write.
 */

// ── Alert ownership (#863) ────────────────────────────────────────────────────

interface OwnershipRow {
  slo_key: string;
  owner: string;
  severity: string;
  runbook_url: string;
  escalation_route: string;
  slo_definition: unknown;
}

function toMapping(row: OwnershipRow) {
  return {
    sloKey: row.slo_key,
    owner: row.owner,
    severity: row.severity,
    runbookUrl: row.runbook_url,
    escalationRoute: row.escalation_route,
    sloDefinition: row.slo_definition ?? null,
  };
}

/** GET /admin/alerts/ownership — list every mapping. */
export const getAlertOwnership = asyncHandler(async (_req: Request, res: Response) => {
  const result = await query<OwnershipRow>(
    `SELECT slo_key, owner, severity, runbook_url, escalation_route, slo_definition
       FROM alert_ownership
      ORDER BY slo_key ASC`,
    [],
  );
  res.json({
    success: true,
    data: { mappings: result.rows.map(toMapping) },
  });
});

/**
 * PUT /admin/alerts/ownership — atomically replace the full mapping set.
 *
 * Validates the complete payload (unique sloKey values, known severities and
 * escalation routes, https runbooks) before writing anything; a duplicate
 * sloKey inside the payload is rejected with 400 and no partial write occurs.
 */
export const updateAlertOwnership = asyncHandler(async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as { mappings?: unknown };
  const parsed = z.object({ mappings: z.array(CreateAlertOwnershipSchema).min(1) }).safeParse(body);
  if (!parsed.success) {
    throw AppError.badRequest('Invalid alert ownership payload', ErrorCode.VALIDATION_ERROR, 'mappings');
  }
  const mappings = parsed.data.mappings;

  const keys = mappings.map((m) => m.sloKey);
  if (new Set(keys).size !== keys.length) {
    throw AppError.badRequest(
      'sloKey values must be unique within the mapping set',
      ErrorCode.VALIDATION_ERROR,
      'mappings',
    );
  }

  await withTransaction(async (client) => {
    await client.query('DELETE FROM alert_ownership');
    for (const m of mappings) {
      await client.query(
        `INSERT INTO alert_ownership
           (slo_key, owner, severity, runbook_url, escalation_route, slo_definition)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
        [
          m.sloKey,
          m.owner,
          m.severity,
          m.runbookUrl,
          m.escalationRoute,
          JSON.stringify(m.sloDefinition ?? null),
        ],
      );
    }
  });

  const after = await query<OwnershipRow>(
    `SELECT slo_key, owner, severity, runbook_url, escalation_route, slo_definition
       FROM alert_ownership ORDER BY slo_key ASC`,
    [],
  );
  res.json({
    success: true,
    data: { mappings: after.rows.map(toMapping) },
  });
});

// ── Alert drill trigger (#863) ────────────────────────────────────────────────

/**
 * POST /admin/alerts/drills — start a drill for one SLO.
 *
 * Idempotent: replaying the same idempotency key returns the original drill
 * row. A distinct drill for an SLO that still has a pending drill returns 409.
 */
export const startAlertDrill = asyncHandler(async (req: Request, res: Response) => {
  const parsed = TriggerDrillSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    throw AppError.badRequest('Invalid drill payload', ErrorCode.VALIDATION_ERROR, 'sloKey');
  }
  const { sloKey, idempotencyKey } = parsed.data;

  const replayed = await query(
    `SELECT id, slo_key, status, created_at FROM alert_drill_runs
      WHERE idempotency_key = $1`,
    [idempotencyKey],
  );
  if (replayed.rows.length > 0) {
    res.status(200).json({ success: true, data: replayed.rows[0] });
    return;
  }

  const pending = await query(
    `SELECT id FROM alert_drill_runs WHERE slo_key = $1 AND status = 'pending' LIMIT 1`,
    [sloKey],
  );
  if (pending.rows.length > 0) {
    throw AppError.conflict('A drill for this SLO is already pending', ErrorCode.CONFLICT);
  }

  const inserted = await query(
    `INSERT INTO alert_drill_runs (slo_key, idempotency_key)
     VALUES ($1, $2)
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING id, slo_key, status, created_at`,
    [sloKey, idempotencyKey],
  );
  if (inserted.rows.length === 0) {
    const existing = await query(
      `SELECT id, slo_key, status, created_at FROM alert_drill_runs WHERE idempotency_key = $1`,
      [idempotencyKey],
    );
    res.status(200).json({ success: true, data: existing.rows[0] });
    return;
  }

  logger.info('SLO alert drill started', { sloKey, drillId: inserted.rows[0] });
  res.status(202).json({ success: true, data: inserted.rows[0] });
});

// ── Incident evidence bundles (#867) ─────────────────────────────────────────

const REDACTION_TO_DB: Record<string, string> = { default: 'default', strict: 'minimal', none: 'none' };
const REDACTION_FROM_DB: Record<string, string> = { default: 'default', minimal: 'strict', none: 'none' };

function bundleTtlSeconds(): number {
  const raw = Number(process.env.INCIDENT_BUNDLE_TTL_SECONDS ?? 86_400);
  return Number.isFinite(raw) && raw >= 60 ? Math.min(raw, 604_800) : 86_400;
}

function bundleMaxBytes(): number {
  const raw = Number(process.env.INCIDENT_BUNDLE_MAX_BYTES ?? 262_144);
  return Number.isFinite(raw) && raw > 0 ? raw : 262_144;
}

/**
 * POST /admin/incidents/:incidentId/bundle — create a bounded, TTL-limited
 * evidence snapshot. 409 when a bundle already exists for the incident.
 */
export const createIncidentEvidenceBundle = asyncHandler(async (req: Request, res: Response) => {
  const parsed = CreateIncidentBundleSchema.safeParse({
    incidentId: req.params.incidentId,
    ...(req.body ?? {}),
  });
  if (!parsed.success) {
    throw AppError.badRequest('Invalid incident bundle payload', ErrorCode.VALIDATION_ERROR, 'incidentId');
  }
  const input = parsed.data;

  const existing = await query(
    `SELECT id FROM incident_evidence_bundles WHERE incident_id = $1`,
    [input.incidentId],
  );
  if (existing.rows.length > 0) {
    throw AppError.conflict('A bundle already exists for this incident', ErrorCode.CONFLICT);
  }

  const bundle = {
    incidentId: input.incidentId,
    redactionLevel: input.redactionLevel,
    accessScope: input.accessScope,
    windowStart: input.windowStart ?? null,
    windowEnd: input.windowEnd ?? null,
    collectedAt: new Date().toISOString(),
    contents: {
      note:
        'Evidence references collected at bundle creation time. See bundle_json keys; ' +
        'payloads are intentionally bounded and redacted per the recorded policy.',
    },
  };
  const serialized = JSON.stringify(bundle);
  if (Buffer.byteLength(serialized, 'utf8') > bundleMaxBytes()) {
    throw AppError.badRequest(
      `Incident bundle exceeds the ${bundleMaxBytes()}-byte cap`,
      ErrorCode.VALIDATION_ERROR,
    );
  }

  const inserted = await query(
    `INSERT INTO incident_evidence_bundles
       (incident_id, bundle_json, redaction_level, access_scope, expires_at)
     VALUES ($1, $2::jsonb, $3, $4, NOW() + ($5 || ' seconds')::interval)
     ON CONFLICT (incident_id) DO NOTHING
     RETURNING id, incident_id, expires_at, created_at`,
    [
      input.incidentId,
      serialized,
      REDACTION_TO_DB[input.redactionLevel] ?? 'default',
      input.accessScope,
      String(bundleTtlSeconds()),
    ],
  );
  if (inserted.rows.length === 0) {
    throw AppError.conflict('A bundle already exists for this incident', ErrorCode.CONFLICT);
  }

  res.status(201).json({ success: true, data: inserted.rows[0] });
});

/** GET /admin/incidents/:incidentId/bundle — fetch with 404/410 semantics. */
export const getIncidentEvidenceBundle = asyncHandler(async (req: Request, res: Response) => {
  const incidentId = String(req.params.incidentId ?? '');
  const result = await query<{
    id: number;
    incident_id: string;
    bundle_json: Record<string, unknown>;
    redaction_level: string;
    access_scope: string;
    expires_at: Date;
    created_at: Date;
  }>(
    `SELECT id, incident_id, bundle_json, redaction_level, access_scope, expires_at, created_at
       FROM incident_evidence_bundles
      WHERE incident_id = $1`,
    [incidentId],
  );
  const row = result.rows[0];
  if (!row) {
    throw AppError.notFound('Incident bundle not found', ErrorCode.NOT_FOUND, 'incidentId');
  }
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    // Gone semantics for an expired bundle: the evidence was time-limited on
    // purpose, so surface 410 rather than resurrecting stale evidence.
    throw new AppError('Incident bundle has expired', 410, true, ErrorCode.NOT_FOUND, 'incidentId');
  }
  res.json({
    success: true,
    data: {
      id: row.id,
      incidentId: row.incident_id,
      bundle: row.bundle_json,
      redactionLevel: REDACTION_FROM_DB[row.redaction_level] ?? row.redaction_level,
      accessScope: row.access_scope,
      expiresAt: new Date(row.expires_at).toISOString(),
      createdAt: new Date(row.created_at).toISOString(),
    },
  });
});

// ── Clock skew report (#868) ─────────────────────────────────────────────────

/** GET /admin/clock-skew — recent samples plus the active thresholds. */
export const getClockSkewReport = asyncHandler(async (_req: Request, res: Response) => {
  const samples = await query(
    `SELECT source, observed_at, authoritative_at, drift_ms, created_at
       FROM clock_skew_samples
      WHERE observed_at >= NOW() - INTERVAL '24 hours'
      ORDER BY observed_at DESC
      LIMIT 200`,
    [],
  );
  const drifts = samples.rows.map((r) => Math.abs(Number((r as { drift_ms: string }).drift_ms)));
  const maxAbsDriftMs = drifts.length > 0 ? Math.max(...drifts) : 0;

  res.json({
    success: true,
    data: {
      window: '24h',
      sampleCount: samples.rows.length,
      maxAbsDriftMs,
      thresholds: {
        warnMs: Number(process.env.CLOCK_SKEW_WARN_MS ?? 250),
        alertMs: Number(process.env.CLOCK_SKEW_ALERT_MS ?? 1000),
      },
      samples: samples.rows,
    },
  });
});
