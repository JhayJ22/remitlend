/**
 * Add `lender_mandates` table for configurable lender investment mandates (#683).
 * Tracks policy versions, pending_approval -> active/rejected/superseded lifecycle,
 * and explicit approval metadata.
 *
 * @type {import('node-pg-migrate').ColumnDefinitions | undefined}
 */
export const shorthands = undefined;

/** @param pgm {import('node-pg-migrate').MigrationBuilder} */
export const up = (pgm) => {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS lender_mandates (
      id BIGSERIAL PRIMARY KEY,
      lender_address TEXT NOT NULL,
      version INTEGER NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending_approval', 'active', 'superseded', 'rejected')),
      policy_json JSONB NOT NULL,
      approval_digest TEXT NOT NULL,
      proposed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      approved_at TIMESTAMPTZ,
      approved_by TEXT,
      rejected_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (lender_address, version)
    );
    CREATE INDEX IF NOT EXISTS idx_lender_mandates_address_status
      ON lender_mandates (lender_address, status, version DESC);
  `);
};

/** @param pgm {import('node-pg-migrate').MigrationBuilder} */
export const down = (pgm) => {
  pgm.sql('DROP TABLE IF EXISTS lender_mandates;');
};
