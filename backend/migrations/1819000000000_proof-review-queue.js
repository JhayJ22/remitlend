/**
 * Operator review queue for conflicting or incomplete proof records (#662).
 *
 * Groups contradictory or incomplete canonical proof records into reviewable
 * cases, preserves all source records, and records append-only reviewer decisions.
 *
 * @type {import('node-pg-migrate').ColumnDefinitions | undefined}
 */
export const shorthands = undefined;

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const up = (pgm) => {
  pgm.createTable('proof_conflict_cases', {
    id: {
      type: 'uuid',
      primaryKey: true,
      default: pgm.func('gen_random_uuid()'),
    },
    conflict_key: {
      type: 'varchar(255)',
      notNull: true,
    },
    remittance_id: {
      type: 'uuid',
      allowNull: true,
    },
    conflict_type: {
      type: 'varchar(48)',
      notNull: true,
      check: `conflict_type IN (
        'amount_mismatch',
        'currency_mismatch',
        'status_contradiction',
        'incomplete_evidence',
        'stale_evidence_review',
        'duplicate_reference_divergence'
      )`,
    },
    status: {
      type: 'varchar(32)',
      notNull: true,
      default: 'open',
      check: `status IN ('open', 'in_review', 'resolved_accepted', 'resolved_rejected', 'escalated')`,
    },
    proof_record_ids: {
      type: 'jsonb',
      notNull: true,
      default: "'[]'::jsonb",
    },
    conflict_summary: {
      type: 'jsonb',
      notNull: true,
      default: "'{}'::jsonb",
    },
    freshness_snapshot: {
      type: 'jsonb',
      notNull: true,
      default: "'{}'::jsonb",
    },
    assigned_to: {
      type: 'varchar(128)',
      allowNull: true,
    },
    resolved_proof_id: {
      type: 'uuid',
      allowNull: true,
    },
    created_at: {
      type: 'timestamp',
      notNull: true,
      default: pgm.func('current_timestamp'),
    },
    updated_at: {
      type: 'timestamp',
      notNull: true,
      default: pgm.func('current_timestamp'),
    },
    resolved_at: {
      type: 'timestamp',
      allowNull: true,
    },
  });

  pgm.createIndex('proof_conflict_cases', ['status', 'created_at']);
  pgm.createIndex('proof_conflict_cases', ['conflict_key']);
  pgm.createIndex('proof_conflict_cases', ['remittance_id']);

  pgm.createTable('proof_review_decisions', {
    id: {
      type: 'uuid',
      primaryKey: true,
      default: pgm.func('gen_random_uuid()'),
    },
    case_id: {
      type: 'uuid',
      notNull: true,
      references: 'proof_conflict_cases(id)',
      onDelete: 'CASCADE',
    },
    reviewer_id: {
      type: 'varchar(128)',
      notNull: true,
    },
    reviewer_role: {
      type: 'varchar(64)',
      notNull: true,
    },
    decision: {
      type: 'varchar(32)',
      notNull: true,
      check: `decision IN ('accept_proof', 'reject_all', 'request_more_evidence', 'escalate')`,
    },
    selected_proof_id: {
      type: 'uuid',
      allowNull: true,
    },
    rationale: {
      type: 'text',
      notNull: true,
    },
    previous_status: {
      type: 'varchar(32)',
      notNull: true,
    },
    new_status: {
      type: 'varchar(32)',
      notNull: true,
    },
    idempotency_key: {
      type: 'varchar(128)',
      allowNull: true,
      unique: true,
    },
    created_at: {
      type: 'timestamp',
      notNull: true,
      default: pgm.func('current_timestamp'),
    },
  });

  pgm.createIndex('proof_review_decisions', ['case_id', 'created_at']);

  pgm.sql(`
    CREATE OR REPLACE FUNCTION proof_review_decisions_immutable() RETURNS trigger AS $$
    BEGIN
      IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'proof_review_decisions rows are immutable';
      END IF;
      RAISE EXCEPTION 'proof_review_decisions rows are append-only';
    END;
    $$ LANGUAGE plpgsql;
  `);

  pgm.sql(`
    CREATE TRIGGER proof_review_decisions_guard
      BEFORE UPDATE OR DELETE ON proof_review_decisions
      FOR EACH ROW EXECUTE FUNCTION proof_review_decisions_immutable();
  `);
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const down = (pgm) => {
  pgm.sql('DROP TRIGGER IF EXISTS proof_review_decisions_guard ON proof_review_decisions;');
  pgm.sql('DROP FUNCTION IF EXISTS proof_review_decisions_immutable();');
  pgm.dropTable('proof_review_decisions');
  pgm.dropTable('proof_conflict_cases');
};
