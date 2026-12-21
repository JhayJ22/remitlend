/**
 * Data quality contracts for critical financial tables (#739).
 *
 * Two additive tables — no financial table is altered.
 *   data_quality_contracts      — static registry of contract definitions.
 *   data_quality_contract_runs  — append-only audit trail of every evaluation.
 *
 * @type {import('node-pg-migrate').ColumnDefinitions | undefined}
 */
export const shorthands = undefined;

/** @param pgm {import('node-pg-migrate').MigrationBuilder} */
export const up = (pgm) => {
  // ── Contract registry ─────────────────────────────────────────────────────
  pgm.createTable('data_quality_contracts', {
    id: 'id',
    contract_name: { type: 'varchar(128)', notNull: true, unique: true },
    table_name:    { type: 'varchar(64)',  notNull: true },
    check_type:    { type: 'varchar(32)',  notNull: true },
    severity:      { type: 'varchar(16)',  notNull: true },
    config:        { type: 'jsonb', notNull: true, default: '{}' },
    enabled:       { type: 'boolean', notNull: true, default: true },
    created_at:    { type: 'timestamptz', notNull: true, default: pgm.func('CURRENT_TIMESTAMP') },
  });

  pgm.addConstraint('data_quality_contracts', 'dqc_check_type_check', {
    check: "check_type IN ('nullability','uniqueness','referential_integrity','range','freshness')",
  });
  pgm.addConstraint('data_quality_contracts', 'dqc_severity_check', {
    check: "severity IN ('info','warning','critical')",
  });
  pgm.createIndex('data_quality_contracts', 'table_name');
  pgm.createIndex('data_quality_contracts', 'check_type');

  // ── Append-only run results ───────────────────────────────────────────────
  pgm.createTable('data_quality_contract_runs', {
    id: 'id',
    contract_name: {
      type: 'varchar(128)', notNull: true,
      references: 'data_quality_contracts(contract_name)', onDelete: 'RESTRICT',
    },
    run_id:          { type: 'uuid',    notNull: true },
    passed:          { type: 'boolean', notNull: true },
    violation_count: { type: 'integer', notNull: true, default: 0 },
    detail:          { type: 'text',    notNull: true },
    checked_at:      { type: 'timestamptz', notNull: true, default: pgm.func('CURRENT_TIMESTAMP') },
  });

  pgm.addConstraint('data_quality_contract_runs', 'dqcr_violation_check', {
    check: 'violation_count >= 0',
  });
  pgm.createIndex('data_quality_contract_runs', ['contract_name', 'checked_at']);
  pgm.createIndex('data_quality_contract_runs', 'run_id');

  // Guard: run results are immutable evidence.
  pgm.sql(`
    CREATE OR REPLACE FUNCTION data_quality_run_guard() RETURNS trigger AS $$
    BEGIN
      IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'data_quality_contract_runs rows are immutable';
      END IF;
      IF TG_OP = 'UPDATE' THEN
        RAISE EXCEPTION 'data_quality_contract_runs rows are append-only';
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;

    CREATE TRIGGER data_quality_contract_runs_guard
      BEFORE UPDATE OR DELETE ON data_quality_contract_runs
      FOR EACH ROW EXECUTE FUNCTION data_quality_run_guard();
  `);
};

/** @param pgm {import('node-pg-migrate').MigrationBuilder} */
export const down = (pgm) => {
  pgm.sql('DROP TRIGGER IF EXISTS data_quality_contract_runs_guard ON data_quality_contract_runs;');
  pgm.sql('DROP FUNCTION IF EXISTS data_quality_run_guard();');
  pgm.dropTable('data_quality_contract_runs');
  pgm.dropTable('data_quality_contracts');
};
