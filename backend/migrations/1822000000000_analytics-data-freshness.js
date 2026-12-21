/**
 * Financial data freshness tracking (#736)
 *
 * Creates:
 *   data_freshness_objectives     — persisted SLO definitions per data class.
 *   data_freshness_measurements   — append-only time-series of freshness
 *                                   measurements; used for trending, alerting,
 *                                   and dashboard history.
 *
 * Design notes
 * ────────────
 * - `status` is constrained to the four typed values from the service:
 *   fresh | stale | unavailable | error.
 * - `source_to_projection_seconds` and `projection_to_api_seconds` are
 *   DOUBLE PRECISION (not text) because they represent time durations, not
 *   financial amounts. NULL is used (not 0) when the table had no rows, so
 *   the DB preserves the UNAVAILABLE semantics.
 * - An immutability trigger blocks UPDATE and DELETE on
 *   `data_freshness_measurements` so the audit trail is tamper-evident.
 * - `data_freshness_objectives` is a configuration table seeded from the
 *   in-process FRESHNESS_OBJECTIVES registry at startup. It is NOT immutable
 *   because SLOs may be revised — changes are recorded with updated_at.
 */

exports.shorthands = undefined;

exports.up = (pgm) => {
  // ── data_freshness_objectives ─────────────────────────────────────────────
  pgm.createTable('data_freshness_objectives', {
    data_class: {
      type: 'text',
      primaryKey: true,
      notNull: true,
    },
    source_to_proj_max_seconds: {
      type: 'integer',
      notNull: true,
      check: 'source_to_proj_max_seconds > 0',
    },
    proj_to_api_max_seconds: {
      type: 'integer',
      notNull: true,
      check: 'proj_to_api_max_seconds > 0',
    },
    rationale: {
      type: 'text',
      notNull: true,
    },
    version: {
      type: 'text',
      notNull: true,
    },
    updated_at: {
      type: 'timestamptz',
      notNull: true,
      default: pgm.func('CURRENT_TIMESTAMP'),
    },
  });

  pgm.addConstraint(
    'data_freshness_objectives',
    'data_class_valid',
    "CHECK (data_class IN ('loans','payments','pool_positions','remittances','scores','ledger_checkpoints'))",
  );

  // ── data_freshness_measurements ───────────────────────────────────────────
  pgm.createTable('data_freshness_measurements', {
    id: {
      type: 'uuid',
      primaryKey: true,
      default: pgm.func('gen_random_uuid()'),
    },
    data_class: {
      type: 'text',
      notNull: true,
    },
    status: {
      type: 'text',
      notNull: true,
    },
    // NULL (not zero) when the source table has no rows — preserves UNAVAILABLE semantics
    source_to_projection_seconds: {
      type: 'double precision',
      comment: 'NULL means the source table had no qualifying rows at measurement time',
    },
    projection_to_api_seconds: {
      type: 'double precision',
      comment: 'NULL means no active/live rows existed at measurement time',
    },
    // Objective values captured at measurement time (SLOs may change over time)
    objective_source_max_seconds: {
      type: 'integer',
      notNull: true,
    },
    objective_api_max_seconds: {
      type: 'integer',
      notNull: true,
    },
    status_reason: {
      type: 'text',
      notNull: true,
    },
    tracked_at: {
      type: 'timestamptz',
      notNull: true,
    },
    version: {
      type: 'text',
      notNull: true,
    },
  });

  pgm.addConstraint(
    'data_freshness_measurements',
    'status_valid',
    "CHECK (status IN ('fresh','stale','unavailable','error'))",
  );

  pgm.addConstraint(
    'data_freshness_measurements',
    'data_class_valid',
    "CHECK (data_class IN ('loans','payments','pool_positions','remittances','scores','ledger_checkpoints'))",
  );

  pgm.addConstraint(
    'data_freshness_measurements',
    'lags_non_negative',
    'CHECK (source_to_projection_seconds IS NULL OR source_to_projection_seconds >= 0)',
  );

  pgm.createIndex('data_freshness_measurements', ['data_class', 'tracked_at']);
  pgm.createIndex('data_freshness_measurements', ['status', 'tracked_at']);
  pgm.createIndex('data_freshness_measurements', ['tracked_at']);

  // Immutability trigger — prevents mutation of historical records.
  pgm.createFunction(
    'trg_data_freshness_measurements_immutable',
    [],
    { returns: 'trigger', language: 'plpgsql' },
    `BEGIN
       RAISE EXCEPTION 'data_freshness_measurements rows are immutable (operation: %)', TG_OP;
       RETURN NULL;
     END;`,
  );

  pgm.createTrigger(
    'data_freshness_measurements',
    'data_freshness_measurements_immutable_tg',
    {
      when: 'BEFORE',
      operation: ['UPDATE', 'DELETE'],
      level: 'ROW',
      function: 'trg_data_freshness_measurements_immutable',
    },
  );
};

exports.down = (pgm) => {
  pgm.dropTrigger('data_freshness_measurements', 'data_freshness_measurements_immutable_tg', {
    ifExists: true,
  });
  pgm.dropFunction('trg_data_freshness_measurements_immutable', [], { ifExists: true });
  pgm.dropTable('data_freshness_measurements');
  pgm.dropTable('data_freshness_objectives');
};
