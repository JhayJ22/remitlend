/**
 * Analytics metric dictionary (#732)
 *
 * Creates the `analytics_metric_definitions` table that persists the
 * in-process METRIC_REGISTRY to the database for external tooling,
 * auditability, and drift detection.
 *
 * Design notes
 * ────────────
 * - `metric_id` is the stable primary key, matching the in-process registry.
 * - `unit` and `aggregation` are constrained enums so the DB rejects any
 *   values not known to the registry.
 * - `is_financial` is a generated boolean backed by a CHECK constraint that
 *   enforces the same rule as `validateMetricDefinition`: financial units
 *   (stroops, xlm) must have is_financial=true.
 * - All financial amounts that ever pass through this table stay as TEXT
 *   (representing exact integer stroop values) — no NUMERIC/FLOAT columns
 *   for monetary data.
 * - `metric_id_format` CHECK enforces the `<category>.<name>` format at the
 *   database level as a defence-in-depth constraint.
 */

exports.shorthands = undefined;

exports.up = (pgm) => {
  // ── Enum types ────────────────────────────────────────────────────────────
  pgm.createType('metric_unit', [
    'stroops',
    'xlm',
    'count',
    'bps',
    'ratio',
    'percent',
    'seconds',
    'milliseconds',
    'bytes',
    'boolean',
  ]);

  pgm.createType('metric_time_basis', [
    'snapshot',
    'period_total',
    'period_rate',
    'moving_window',
  ]);

  pgm.createType('metric_aggregation', [
    'sum',
    'count',
    'avg',
    'min',
    'max',
    'latest',
    'rate',
  ]);

  pgm.createType('metric_category', [
    'loans',
    'payments',
    'pool_positions',
    'remittances',
    'scoring',
    'operations',
    'platform',
  ]);

  // ── Core table ────────────────────────────────────────────────────────────
  pgm.createTable('analytics_metric_definitions', {
    metric_id: {
      type: 'text',
      primaryKey: true,
      notNull: true,
    },
    display_name: {
      type: 'text',
      notNull: true,
    },
    description: {
      type: 'text',
      notNull: true,
    },
    owner: {
      type: 'text',
      notNull: true,
    },
    freshness_target: {
      type: 'text',
      notNull: true,
      comment: 'ISO-8601 duration string, e.g. PT5M',
    },
    unit: {
      type: 'metric_unit',
      notNull: true,
    },
    time_basis: {
      type: 'metric_time_basis',
      notNull: true,
    },
    aggregation: {
      type: 'metric_aggregation',
      notNull: true,
    },
    category: {
      type: 'metric_category',
      notNull: true,
    },
    source_tables: {
      type: 'text[]',
      notNull: true,
    },
    formula: {
      type: 'text',
      notNull: true,
    },
    is_financial: {
      type: 'boolean',
      notNull: true,
      default: false,
    },
    registry_version: {
      type: 'text',
      notNull: true,
    },
    synced_at: {
      type: 'timestamptz',
      notNull: true,
      default: pgm.func('CURRENT_TIMESTAMP'),
    },
  });

  // ── Constraints ───────────────────────────────────────────────────────────
  pgm.addConstraint(
    'analytics_metric_definitions',
    'metric_id_format',
    "CHECK (metric_id ~ '^[a-z_]+\\.[a-z_]+$')",
  );

  pgm.addConstraint(
    'analytics_metric_definitions',
    'owner_non_empty',
    "CHECK (owner <> '')",
  );

  pgm.addConstraint(
    'analytics_metric_definitions',
    'freshness_target_iso8601',
    "CHECK (freshness_target ~ '^P')",
  );

  pgm.addConstraint(
    'analytics_metric_definitions',
    'financial_unit_requires_is_financial',
    "CHECK (unit NOT IN ('stroops','xlm') OR is_financial = TRUE)",
  );

  pgm.addConstraint(
    'analytics_metric_definitions',
    'is_financial_requires_financial_unit',
    "CHECK (is_financial = FALSE OR unit IN ('stroops','xlm'))",
  );

  pgm.addConstraint(
    'analytics_metric_definitions',
    'financial_no_avg',
    "CHECK (is_financial = FALSE OR aggregation <> 'avg')",
  );

  pgm.addConstraint(
    'analytics_metric_definitions',
    'source_tables_non_empty',
    'CHECK (array_length(source_tables, 1) > 0)',
  );

  // ── Indexes ───────────────────────────────────────────────────────────────
  pgm.createIndex('analytics_metric_definitions', ['category']);
  pgm.createIndex('analytics_metric_definitions', ['owner']);
  pgm.createIndex('analytics_metric_definitions', ['unit']);
  pgm.createIndex('analytics_metric_definitions', ['is_financial']);

  // ── Run history table ─────────────────────────────────────────────────────
  // Stores the result of each registry sync so operators can detect drift
  // between the in-process registry and the database copy.
  pgm.createTable('analytics_metric_registry_syncs', {
    id: {
      type: 'uuid',
      primaryKey: true,
      default: pgm.func('gen_random_uuid()'),
    },
    registry_version: {
      type: 'text',
      notNull: true,
    },
    synced_at: {
      type: 'timestamptz',
      notNull: true,
      default: pgm.func('CURRENT_TIMESTAMP'),
    },
    metric_count: {
      type: 'integer',
      notNull: true,
    },
    financial_metric_count: {
      type: 'integer',
      notNull: true,
    },
    registry_digest: {
      type: 'text',
      notNull: true,
      comment: 'SHA-256 of the canonical sorted metric_id list',
    },
  });

  pgm.createIndex('analytics_metric_registry_syncs', ['synced_at']);
  pgm.createIndex('analytics_metric_registry_syncs', ['registry_version']);
};

exports.down = (pgm) => {
  pgm.dropTable('analytics_metric_registry_syncs');
  pgm.dropTable('analytics_metric_definitions');
  pgm.dropType('metric_category');
  pgm.dropType('metric_aggregation');
  pgm.dropType('metric_time_basis');
  pgm.dropType('metric_unit');
};
