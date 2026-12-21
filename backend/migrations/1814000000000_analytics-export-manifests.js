/**
 * Lineage-aware export manifests for regulated analytics reports (#737).
 *
 * Additive-only table: analytics_export_manifests records one row per signed
 * export manifest. It stores the canonical report payload (aggregate or
 * pseudonymised data only — never a raw wallet address or subject reference),
 * the signed manifest text, the resolved filters, the requester hash, and the
 * signing key id. Financial tables are untouched; issuance has no monetary
 * side effects.
 *
 * @type {import('node-pg-migrate').ColumnDefinitions | undefined}
 */
export const shorthands = undefined;

/** @param pgm {import('node-pg-migrate').MigrationBuilder} */
export const up = (pgm) => {
  pgm.createTable('analytics_export_manifests', {
    id: 'id',
    manifest_id: { type: 'char(64)', notNull: true, unique: true },
    key_id: { type: 'varchar(128)', notNull: true },
    report_type: { type: 'varchar(32)', notNull: true },
    schema_version: { type: 'varchar(64)', notNull: true },
    format: { type: 'varchar(8)', notNull: true },
    filters_json: { type: 'text', notNull: true },
    requester_hash: { type: 'char(64)', notNull: true },
    row_count: { type: 'integer', notNull: true },
    payload_bytes: { type: 'integer', notNull: true },
    content_type: { type: 'varchar(64)', notNull: true },
    filename: { type: 'varchar(160)', notNull: true },
    export_payload: { type: 'text', notNull: true },
    manifest_json: { type: 'text', notNull: true },
    issued_at: { type: 'timestamptz', notNull: true },
    created_at: {
      type: 'timestamptz',
      notNull: true,
      default: pgm.func('CURRENT_TIMESTAMP'),
    },
  });

  pgm.addConstraint('analytics_export_manifests', 'analytics_export_manifests_report_check', {
    check:
      "report_type IN ('protocol_stats', 'settlement_exceptions', 'discrepancy_ledger')",
  });

  pgm.addConstraint('analytics_export_manifests', 'analytics_export_manifests_format_check', {
    check: "format IN ('csv', 'json')",
  });

  pgm.addConstraint('analytics_export_manifests', 'analytics_export_manifests_rows_check', {
    check: 'row_count >= 0 AND row_count <= 100000',
  });

  pgm.addConstraint('analytics_export_manifests', 'analytics_export_manifests_hash_check', {
    check: "manifest_id ~ '^[a-f0-9]{64}$' AND requester_hash ~ '^[a-f0-9]{64}$'",
  });

  pgm.createIndex('analytics_export_manifests', 'issued_at');
  pgm.createIndex('analytics_export_manifests', ['report_type', 'issued_at']);
  pgm.createIndex('analytics_export_manifests', ['key_id', 'issued_at']);
};

/** @param pgm {import('node-pg-migrate').MigrationBuilder} */
export const down = (pgm) => {
  pgm.dropTable('analytics_export_manifests');
};
