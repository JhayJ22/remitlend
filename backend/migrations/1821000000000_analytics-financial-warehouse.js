/**
 * Reconciled financial warehouse models (#733)
 *
 * Creates:
 *   warehouse_reconciliation_checkpoints  — authoritative balance snapshots
 *                                           per data class used to verify
 *                                           warehouse aggregates.
 *   warehouse_fact_snapshots              — append-only audit log of every
 *                                           warehouse snapshot generated, with
 *                                           the reconciliation result embedded.
 *
 * Design notes
 * ────────────
 * - Amount columns are `numeric(40,7)` — exact stroops. Integer-stroop data
 *   classes (contract_events, loan_history sums) store trailing zeros; the
 *   scale-7 remittance totals keep every fractional stroop. No floats.
 * - `warehouse_reconciliation_checkpoints` is written by the ledger-checkpoint
 *   job (or the cross-contract reconciler) and is never modified in-place;
 *   new rows replace the authority for a data class rather than UPDATEs.
 * - `warehouse_fact_snapshots` is append-only; a DB trigger blocks UPDATE and
 *   DELETE so the audit trail is immutable.
 * - `model_version` records the schema version at snapshot time, enabling
 *   safe evolution of the fact model without breaking historical records.
 */

exports.shorthands = undefined;

exports.up = (pgm) => {
  // ── warehouse_reconciliation_checkpoints ──────────────────────────────────
  // Authoritative balance snapshots used to verify warehouse aggregates.
  // Written by the cross-contract reconciler or ledger-checkpoint job.
  pgm.createTable('warehouse_reconciliation_checkpoints', {
    id: {
      type: 'uuid',
      primaryKey: true,
      default: pgm.func('gen_random_uuid()'),
    },
    data_class: {
      type: 'text',
      notNull: true,
      comment: 'e.g. loans.originated, payments.total, pool_positions.deposited, remittances.volume',
    },
    // Exact stroop balance — scale 7 accommodates NUMERIC(20,7) remittance
    // totals without truncating fractional stroops; integer-stroop classes
    // simply store trailing zeros.
    aggregate_total_stroops: {
      type: 'numeric(40,7)',
      notNull: true,
      check: 'aggregate_total_stroops >= 0',
    },
    source_ledger: {
      type: 'bigint',
      notNull: true,
      comment: 'Authoritative ledger sequence number this snapshot was derived from',
    },
    recorded_at: {
      type: 'timestamptz',
      notNull: true,
      default: pgm.func('CURRENT_TIMESTAMP'),
    },
    recorded_by: {
      type: 'text',
      notNull: true,
      comment: 'Service or job that recorded this checkpoint',
    },
  });

  pgm.addConstraint(
    'warehouse_reconciliation_checkpoints',
    'data_class_non_empty',
    "CHECK (data_class <> '')",
  );

  pgm.createIndex('warehouse_reconciliation_checkpoints', ['data_class', 'recorded_at']);
  pgm.createIndex('warehouse_reconciliation_checkpoints', ['recorded_at']);

  // ── warehouse_fact_snapshots ──────────────────────────────────────────────
  // Append-only audit log of every warehouse snapshot, including the
  // embedded reconciliation result.
  pgm.createTable('warehouse_fact_snapshots', {
    id: {
      type: 'uuid',
      primaryKey: true,
      default: pgm.func('gen_random_uuid()'),
    },
    data_class: {
      type: 'text',
      notNull: true,
      comment: 'loans | payments | pool_positions | remittances',
    },
    model_version: {
      type: 'text',
      notNull: true,
    },
    // Window (null for point-in-time snapshots such as pool_positions)
    window_from: {
      type: 'timestamptz',
    },
    window_to: {
      type: 'timestamptz',
    },
    // Totals — exact stroop amounts (scale 7 for remittance-class snapshots)
    total_amount_stroops: {
      type: 'numeric(40,7)',
      notNull: true,
      check: 'total_amount_stroops >= 0',
    },
    row_count: {
      type: 'integer',
      notNull: true,
      check: 'row_count >= 0',
    },
    // Reconciliation result
    checkpoint_total_stroops: {
      type: 'numeric(40,7)',
      comment: 'NULL when no checkpoint was available',
    },
    drift_stroops: {
      type: 'numeric(40,7)',
      comment: 'NULL when no checkpoint was available',
    },
    reconciled: {
      type: 'boolean',
      notNull: true,
    },
    // Lineage
    latest_verified_ledger: {
      type: 'text',
      notNull: true,
    },
    checkpoint_status: {
      type: 'text',
      notNull: true,
      check: "checkpoint_status IN ('verified','suspect')",
    },
    snapshot_at: {
      type: 'timestamptz',
      notNull: true,
      default: pgm.func('CURRENT_TIMESTAMP'),
    },
  });

  pgm.addConstraint(
    'warehouse_fact_snapshots',
    'data_class_valid',
    "CHECK (data_class IN ('loans','payments','pool_positions','remittances'))",
  );

  pgm.createIndex('warehouse_fact_snapshots', ['data_class', 'snapshot_at']);
  pgm.createIndex('warehouse_fact_snapshots', ['snapshot_at']);
  pgm.createIndex('warehouse_fact_snapshots', ['reconciled']);

  // Immutability trigger — prevents UPDATE and DELETE on the audit log.
  pgm.createFunction(
    'trg_warehouse_fact_snapshots_immutable',
    [],
    {
      returns: 'trigger',
      language: 'plpgsql',
    },
    `BEGIN
       RAISE EXCEPTION 'warehouse_fact_snapshots rows are immutable (operation: %)', TG_OP;
       RETURN NULL;
     END;`,
  );

  pgm.createTrigger('warehouse_fact_snapshots', 'warehouse_fact_snapshots_immutable_tg', {
    when: 'BEFORE',
    operation: ['UPDATE', 'DELETE'],
    level: 'ROW',
    function: 'trg_warehouse_fact_snapshots_immutable',
  });
};

exports.down = (pgm) => {
  pgm.dropTrigger('warehouse_fact_snapshots', 'warehouse_fact_snapshots_immutable_tg', {
    ifExists: true,
  });
  pgm.dropFunction('trg_warehouse_fact_snapshots_immutable', [], { ifExists: true });
  pgm.dropTable('warehouse_fact_snapshots');
  pgm.dropTable('warehouse_reconciliation_checkpoints');
};
