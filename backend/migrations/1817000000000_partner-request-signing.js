/**
 * Migration: partner_signing_keys and partner_request_nonces tables (#731).
 *
 * partner_signing_keys — stores HMAC secrets for high-value partner integrations,
 *   with rotation support (old key kept during overlap window).
 *
 * partner_request_nonces — append-only nonce registry used for replay rejection.
 *   Each (partner_id, nonce) pair may appear at most once; inserting a duplicate
 *   violates the unique constraint and signals a replay attempt.
 *   Rows are retained for at least the timestamp_window_seconds of the partner
 *   key (minimum 5 minutes) and can be pruned by a maintenance job.
 */

/** @param {import('node-pg-migrate').MigrationBuilder} pgm */
export const up = (pgm) => {
  pgm.createTable('partner_signing_keys', {
    id: { type: 'uuid', primaryKey: true, default: pgm.func('gen_random_uuid()') },
    partner_id: { type: 'text', notNull: true },
    key_version: { type: 'integer', notNull: true, default: 1 },
    secret_hash: {
      type: 'text',
      notNull: true,
      comment: 'SHA-256(secret) stored for audit; raw secret never persisted',
    },
    is_active: { type: 'boolean', notNull: true, default: true },
    is_overlap: {
      type: 'boolean',
      notNull: true,
      default: false,
      comment: 'True during key rotation overlap window — both current and overlap keys are accepted',
    },
    timestamp_window_seconds: { type: 'integer', notNull: true, default: 300 },
    created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
    rotated_at: { type: 'timestamptz' },
    revoked_at: { type: 'timestamptz' },
    created_by: { type: 'text', notNull: true },
  });

  pgm.createIndex('partner_signing_keys', ['partner_id', 'is_active'], {
    name: 'idx_partner_signing_keys_active',
  });

  pgm.createIndex('partner_signing_keys', ['partner_id', 'key_version'], {
    name: 'idx_partner_signing_keys_version',
    unique: true,
  });

  pgm.createTable('partner_request_nonces', {
    id: { type: 'bigserial', primaryKey: true },
    partner_id: { type: 'text', notNull: true },
    nonce: { type: 'text', notNull: true },
    request_timestamp: { type: 'timestamptz', notNull: true },
    seen_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
    request_method: { type: 'text', notNull: true },
    request_path: { type: 'text', notNull: true },
  });

  pgm.createIndex('partner_request_nonces', ['partner_id', 'nonce'], {
    name: 'idx_partner_request_nonces_unique',
    unique: true,
  });

  pgm.createIndex('partner_request_nonces', 'request_timestamp', {
    name: 'idx_partner_request_nonces_ts',
  });

  // Audit log for partner key lifecycle events.
  pgm.createTable('partner_key_audit_log', {
    id: { type: 'bigserial', primaryKey: true },
    partner_id: { type: 'text', notNull: true },
    key_id: { type: 'uuid', notNull: true },
    event: {
      type: 'text',
      notNull: true,
      comment: 'CREATED | ROTATION_STARTED | OVERLAP_CLEARED | REVOKED',
    },
    actor: { type: 'text', notNull: true },
    metadata: { type: 'jsonb', notNull: true, default: '{}' },
    created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
  });

  pgm.createIndex('partner_key_audit_log', ['partner_id', 'created_at'], {
    name: 'idx_partner_key_audit_log_partner_ts',
  });
};

/** @param {import('node-pg-migrate').MigrationBuilder} pgm */
export const down = (pgm) => {
  pgm.dropTable('partner_key_audit_log');
  pgm.dropTable('partner_request_nonces');
  pgm.dropTable('partner_signing_keys');
};
