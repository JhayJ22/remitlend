/**
 * Canonical proof records (#661) and source-type freshness enforcement (#664).
 *
 * Design principles:
 * - Provider-neutral schema with source identity, original reference, observed time,
 *   exact integer minor-unit amount/currency, verification status, provenance HMAC,
 *   and effective freshness policy evaluation.
 * - Append-only: UPDATE and DELETE are blocked by trigger so verified history
 *   cannot be silently overwritten.
 *
 * @type {import('node-pg-migrate').ColumnDefinitions | undefined}
 */
export const shorthands = undefined;

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const up = (pgm) => {
  pgm.createTable('canonical_proof_records', {
    id: {
      type: 'uuid',
      primaryKey: true,
      default: pgm.func('gen_random_uuid()'),
    },
    source_type: {
      type: 'varchar(32)',
      notNull: true,
      check: `source_type IN (
        'stellar_horizon',
        'soroban_rpc',
        'anchor_sep24',
        'bank_rail',
        'mobile_money',
        'webhook_provider'
      )`,
    },
    source_identity: {
      type: 'varchar(255)',
      notNull: true,
    },
    original_reference: {
      type: 'varchar(255)',
      notNull: true,
    },
    remittance_id: {
      type: 'uuid',
      allowNull: true,
    },
    borrower_id: {
      type: 'varchar(56)',
      allowNull: true,
    },
    observed_at: {
      type: 'timestamp',
      notNull: true,
    },
    ingested_at: {
      type: 'timestamp',
      notNull: true,
      default: pgm.func('current_timestamp'),
    },
    amount_minor: {
      type: 'numeric(38,0)',
      notNull: true,
      check: 'amount_minor = trunc(amount_minor) AND amount_minor >= 0',
    },
    currency: {
      type: 'varchar(16)',
      notNull: true,
    },
    verification_status: {
      type: 'varchar(32)',
      notNull: true,
      check: `verification_status IN ('verified', 'provisional', 'unverified', 'rejected', 'conflicted')`,
    },
    evidence_digest: {
      type: 'varchar(64)',
      notNull: true,
    },
    digest_algorithm: {
      type: 'varchar(16)',
      notNull: true,
      default: 'sha256',
    },
    normalizer_version: {
      type: 'varchar(32)',
      notNull: true,
    },
    signing_key_id: {
      type: 'varchar(128)',
      notNull: true,
    },
    row_hmac: {
      type: 'varchar(64)',
      notNull: true,
    },
    freshness_policy_version: {
      type: 'varchar(32)',
      notNull: true,
    },
    freshness_status: {
      type: 'varchar(32)',
      notNull: true,
      check: "freshness_status IN ('fresh', 'stale', 'invalid_future_timestamp')",
    },
    freshness_outcome: {
      type: 'varchar(32)',
      notNull: true,
      check: "freshness_outcome IN ('accept', 'downgrade_to_provisional', 'require_review', 'reject')",
    },
    metadata: {
      type: 'jsonb',
      notNull: true,
      default: "'{}'::jsonb",
    },
  });

  pgm.addConstraint('canonical_proof_records', 'canonical_proof_unique_digest', {
    unique: ['source_identity', 'original_reference', 'evidence_digest'],
  });

  pgm.createIndex('canonical_proof_records', ['remittance_id', 'ingested_at']);
  pgm.createIndex('canonical_proof_records', ['borrower_id', 'verification_status', 'freshness_status']);
  pgm.createIndex('canonical_proof_records', ['source_identity', 'original_reference']);

  pgm.sql(`
    CREATE OR REPLACE FUNCTION canonical_proof_records_immutable() RETURNS trigger AS $$
    BEGIN
      IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'canonical_proof_records rows are immutable';
      END IF;
      RAISE EXCEPTION 'canonical_proof_records rows are append-only — insert a new row instead of updating';
    END;
    $$ LANGUAGE plpgsql;
  `);

  pgm.sql(`
    CREATE TRIGGER canonical_proof_records_guard
      BEFORE UPDATE OR DELETE ON canonical_proof_records
      FOR EACH ROW EXECUTE FUNCTION canonical_proof_records_immutable();
  `);
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const down = (pgm) => {
  pgm.sql('DROP TRIGGER IF EXISTS canonical_proof_records_guard ON canonical_proof_records;');
  pgm.sql('DROP FUNCTION IF EXISTS canonical_proof_records_immutable();');
  pgm.dropTable('canonical_proof_records');
};
