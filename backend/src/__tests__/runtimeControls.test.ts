import { describe, it, expect } from '@jest/globals';
import { evaluateRuntimeControls } from '../services/runtimeControlsService.js';

const COMPLETE = {
  JWT_SECRET: '0123456789abcdef0123456789abcdef',
  INTERNAL_API_KEY: 'internal-key',
  DATABASE_URL: 'postgres://localhost/remitlend',
  REDIS_URL: 'redis://localhost:6379',
  AUDIT_LOG_KEY: '0123456789abcdef0123456789abcdef',
  PII_KEK_KEY: '11'.repeat(32),
  BACKUP_S3_BUCKET: 'remitlend-backups',
  BACKUP_RETENTION_DAYS: '30',
  WEBHOOK_MAX_PAYLOAD_BYTES: '65536',
};

describe('runtime controls checklist', () => {
  it('returns an actionable result for every required control', () => {
    const report = evaluateRuntimeControls(COMPLETE);
    expect(report.overall).toBe('pass');
    expect(report.requirements.map((item) => item.id)).toEqual([
      'authentication',
      'idempotency',
      'rate_limits',
      'webhook_verification',
      'privacy',
      'recovery',
    ]);
    for (const item of report.requirements) {
      expect(item.status).toBe('pass');
      expect(item.evidence.length).toBeGreaterThan(0);
      expect(item.action).toContain('No action required');
    }
  });

  it('returns failing status with remediation text when dependencies are missing', () => {
    const report = evaluateRuntimeControls({});
    expect(report.overall).toBe('fail');
    expect(report.requirements.every((item) => item.status === 'fail')).toBe(true);
    for (const item of report.requirements) {
      expect(item.evidence.some((line) => line.startsWith('missing:'))).toBe(true);
      expect(item.action.length).toBeGreaterThan(10);
      expect(JSON.stringify(item)).not.toMatch(/password\s*[:=]|secret\s*[:=]/i);
    }
  });

  it('flags disabled rate-limit bypass and unsafe webhook/backup limits', () => {
    const report = evaluateRuntimeControls({
      ...COMPLETE,
      RATE_LIMIT_BYPASS: 'true',
      WEBHOOK_MAX_PAYLOAD_BYTES: '2097152',
      BACKUP_RETENTION_DAYS: '2',
    });
    const byId = Object.fromEntries(report.requirements.map((item) => [item.id, item]));
    expect(byId.rate_limits!.status).toBe('fail');
    expect(byId.webhook_verification!.status).toBe('fail');
    expect(byId.recovery!.status).toBe('fail');
  });
});
