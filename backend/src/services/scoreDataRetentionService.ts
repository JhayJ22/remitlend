export type ScoreDataCategory =
  | 'raw_evidence'
  | 'derived_features'
  | 'decision_snapshots'
  | 'minimal_audit_records';

export type RetentionPurpose =
  | 'underwriting_intake'
  | 'active_credit_scoring'
  | 'dispute_and_explanation'
  | 'regulatory_audit';

export type ExpiryAction = 'delete' | 'anonymize' | 'preserve_minimal_audit';

export interface RetentionRule {
  category: ScoreDataCategory;
  purpose: RetentionPurpose;
  retentionDays: number;
  actionOnExpiry: ExpiryAction;
}

export interface RetainedScoreRecord {
  recordId: string;
  borrowerId: string;
  category: ScoreDataCategory;
  purpose: RetentionPurpose;
  createdAtMs: number;
  legalHold?: boolean;
}

export interface RetentionSweepDecision {
  recordId: string;
  category: ScoreDataCategory;
  action: 'keep' | ExpiryAction;
  reason: string;
}

export interface RetentionSweepSummary {
  evaluatedAtMs: number;
  keptCount: number;
  deletedIds: string[];
  anonymizedIds: string[];
  preservedAuditIds: string[];
  decisions: RetentionSweepDecision[];
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export const SCORE_DATA_RETENTION_POLICY: ReadonlyArray<RetentionRule> = [
  {
    category: 'raw_evidence',
    purpose: 'underwriting_intake',
    retentionDays: 90,
    actionOnExpiry: 'delete',
  },
  {
    category: 'derived_features',
    purpose: 'active_credit_scoring',
    retentionDays: 365,
    actionOnExpiry: 'anonymize',
  },
  {
    category: 'decision_snapshots',
    purpose: 'dispute_and_explanation',
    retentionDays: 730,
    actionOnExpiry: 'anonymize',
  },
  {
    category: 'minimal_audit_records',
    purpose: 'regulatory_audit',
    retentionDays: 2555, // 7 years minimal statutory audit floor
    actionOnExpiry: 'preserve_minimal_audit',
  },
];

export function getRetentionRule(
  category: ScoreDataCategory,
  purpose: RetentionPurpose,
): RetentionRule {
  const match = SCORE_DATA_RETENTION_POLICY.find(
    (r) => r.category === category && r.purpose === purpose,
  );
  if (!match) {
    throw new Error(`NO_RETENTION_RULE_FOR:${category}:${purpose}`);
  }
  return match;
}

export function evaluateRetentionSweep(
  records: ReadonlyArray<RetainedScoreRecord>,
  nowMs: number,
): RetentionSweepSummary {
  const deletedIds: string[] = [];
  const anonymizedIds: string[] = [];
  const preservedAuditIds: string[] = [];
  const decisions: RetentionSweepDecision[] = [];
  let keptCount = 0;

  for (const record of records) {
    const rule = getRetentionRule(record.category, record.purpose);
    const expiresAtMs = record.createdAtMs + rule.retentionDays * MS_PER_DAY;

    if (record.legalHold) {
      keptCount += 1;
      preservedAuditIds.push(record.recordId);
      decisions.push({
        recordId: record.recordId,
        category: record.category,
        action: 'preserve_minimal_audit',
        reason: 'ACTIVE_LEGAL_HOLD',
      });
      continue;
    }

    if (nowMs < expiresAtMs) {
      keptCount += 1;
      decisions.push({
        recordId: record.recordId,
        category: record.category,
        action: 'keep',
        reason: 'WITHIN_RETENTION_WINDOW',
      });
      continue;
    }

    if (rule.actionOnExpiry === 'delete') {
      deletedIds.push(record.recordId);
    } else if (rule.actionOnExpiry === 'anonymize') {
      anonymizedIds.push(record.recordId);
    } else {
      preservedAuditIds.push(record.recordId);
    }

    decisions.push({
      recordId: record.recordId,
      category: record.category,
      action: rule.actionOnExpiry,
      reason: `EXPIRED_AFTER_${rule.retentionDays}_DAYS`,
    });
  }

  return {
    evaluatedAtMs: nowMs,
    keptCount,
    deletedIds,
    anonymizedIds,
    preservedAuditIds,
    decisions,
  };
}
