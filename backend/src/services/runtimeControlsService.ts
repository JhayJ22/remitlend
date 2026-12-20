export type RuntimeControlStatus = 'pass' | 'warn' | 'fail';

export interface RuntimeControlResult {
  id: string;
  title: string;
  status: RuntimeControlStatus;
  evidence: string[];
  action: string;
}

export interface RuntimeControlsReport {
  generatedAt: string;
  overall: RuntimeControlStatus;
  requirements: RuntimeControlResult[];
}

type Env = Record<string, string | undefined>;

const present = (env: Env, key: string): boolean =>
  typeof env[key] === 'string' && env[key]!.trim().length > 0;

const longEnough = (env: Env, key: string, length: number): boolean =>
  present(env, key) && (env[key] ?? '').trim().length >= length;

function result(
  id: string,
  title: string,
  conditions: Array<{ ok: boolean; evidence: string }>,
  passAction: string,
  failAction: string,
): RuntimeControlResult {
  const failed = conditions.filter((condition) => !condition.ok);
  const status = failed.length === 0 ? 'pass' : 'fail';
  return {
    id,
    title,
    status,
    evidence: conditions.map((condition) =>
      condition.ok ? `ok: ${condition.evidence}` : `missing: ${condition.evidence}`,
    ),
    action: status === 'pass' ? passAction : failAction,
  };
}

export function evaluateRuntimeControls(env: Env = process.env): RuntimeControlsReport {
  const requirements: RuntimeControlResult[] = [
    result(
      'authentication',
      'Authentication and audience-bound credentials',
      [
        {
          ok: longEnough(env, 'JWT_SECRET', 16),
          evidence: 'JWT_SECRET configured with at least 16 characters',
        },
        { ok: present(env, 'INTERNAL_API_KEY'), evidence: 'INTERNAL_API_KEY configured' },
        { ok: present(env, 'DATABASE_URL'), evidence: 'credential state database configured' },
      ],
      'No action required.',
      'Configure JWT_SECRET (>=16 chars), INTERNAL_API_KEY, and DATABASE_URL before serving traffic.',
    ),
    result(
      'idempotency',
      'Idempotency for mutating requests',
      [
        { ok: present(env, 'REDIS_URL'), evidence: 'REDIS_URL configured for idempotency cache' },
        {
          ok: present(env, 'DATABASE_URL'),
          evidence: 'authoritative state database configured for replay safety',
        },
      ],
      'No action required.',
      'Configure REDIS_URL so duplicate Idempotency-Key values are detected before side effects.',
    ),
    result(
      'rate_limits',
      'Distributed rate limits',
      [
        { ok: present(env, 'REDIS_URL'), evidence: 'REDIS_URL configured for distributed counters' },
        {
          ok: !present(env, 'RATE_LIMIT_BYPASS') || env.RATE_LIMIT_BYPASS === 'false',
          evidence: 'rate limit bypass is disabled',
        },
      ],
      'No action required.',
      'Configure REDIS_URL and remove RATE_LIMIT_BYPASS=true before serving traffic.',
    ),
    result(
      'webhook_verification',
      'Webhook signature verification',
      [
        { ok: present(env, 'DATABASE_URL'), evidence: 'active webhook secrets are database-backed' },
        {
          ok:
            !present(env, 'WEBHOOK_MAX_PAYLOAD_BYTES') ||
            Number(env.WEBHOOK_MAX_PAYLOAD_BYTES) <= 1024 * 1024,
          evidence: 'webhook payload limit is at most 1 MiB',
        },
      ],
      'No action required.',
      'Configure DATABASE_URL and keep WEBHOOK_MAX_PAYLOAD_BYTES <= 1048576.',
    ),
    result(
      'privacy',
      'Privacy and redaction controls',
      [
        {
          ok: longEnough(env, 'AUDIT_LOG_KEY', 32),
          evidence: 'AUDIT_LOG_KEY configured for tamper-evident audit chain',
        },
        {
          ok: present(env, 'PII_KEK_KEY') || present(env, 'CREDENTIAL_KEK_KEY'),
          evidence: 'PII or credential encryption key configured',
        },
      ],
      'No action required.',
      'Configure AUDIT_LOG_KEY (>=32 chars) and a non-default PII_KEK_KEY/CREDENTIAL_KEK_KEY.',
    ),
    result(
      'recovery',
      'Recovery and backup readiness',
      [
        { ok: present(env, 'DATABASE_URL'), evidence: 'primary database configured for recovery' },
        { ok: present(env, 'BACKUP_S3_BUCKET'), evidence: 'BACKUP_S3_BUCKET configured' },
        {
          ok:
            !present(env, 'BACKUP_RETENTION_DAYS') ||
            Number(env.BACKUP_RETENTION_DAYS) >= 7,
          evidence: 'backup retention is at least 7 days',
        },
      ],
      'No action required.',
      'Configure BACKUP_S3_BUCKET and BACKUP_RETENTION_DAYS>=7.',
    ),
  ];

  const overall = requirements.every((item) => item.status === 'pass')
    ? 'pass'
    : requirements.some((item) => item.status === 'fail')
      ? 'fail'
      : 'warn';

  return { generatedAt: new Date().toISOString(), overall, requirements };
}
