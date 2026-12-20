/**
 * Loan period statements (#677).
 *
 * loan_statements – one row per issued statement. Stores the statement JSON
 *   as the authoritative source-of-truth; the content hash is computed by the
 *   application before insert so the row is immutable after creation.
 *
 * loan_statement_line_items – the reconciled line-item rows projected from the
 *   statement JSON for fast query without re-parsing. Each row carries a
 *   source_event_id that references the loan_state_events row (or contract_events
 *   row) it was derived from, so every entry is traceable to its authoritative
 *   event.
 *
 * @type {import('node-pg-migrate').ColumnDefinitions | undefined}
 */
export const shorthands = undefined;

export const up = (pgm) => {
  pgm.createTable('loan_statements', {
    id: 'id',
    loan_id: { type: 'integer', notNull: true },
    borrower_id: { type: 'varchar(64)', notNull: true },
    period_start: { type: 'timestamptz', notNull: true },
    period_end: { type: 'timestamptz', notNull: true },
    currency: { type: 'varchar(16)', notNull: true },
    opening_balance: { type: 'numeric(20,7)', notNull: true },
    closing_balance: { type: 'numeric(20,7)', notNull: true },
    total_principal: { type: 'numeric(20,7)', notNull: true, default: 0 },
    total_interest: { type: 'numeric(20,7)', notNull: true, default: 0 },
    total_fees: { type: 'numeric(20,7)', notNull: true, default: 0 },
    total_payments: { type: 'numeric(20,7)', notNull: true, default: 0 },
    // SHA-256 of canonical statement JSON — guards against silent tampering.
    content_hash: { type: 'char(64)', notNull: true },
    // The full serialised statement for download; not nullable after creation.
    statement_json: { type: 'text', notNull: true },
    generated_at: {
      type: 'timestamptz',
      notNull: true,
      default: pgm.func('CURRENT_TIMESTAMP'),
    },
    created_at: {
      type: 'timestamptz',
      notNull: true,
      default: pgm.func('CURRENT_TIMESTAMP'),
    },
  });

  pgm.addConstraint('loan_statements', 'loan_statements_period_check', {
    check: 'period_end > period_start',
  });
  pgm.addConstraint('loan_statements', 'loan_statements_hash_format', {
    check: "content_hash ~ '^[a-f0-9]{64}$'",
  });

  pgm.createIndex('loan_statements', ['loan_id', 'period_start'], {
    name: 'idx_loan_statements_loan_period',
  });
  pgm.createIndex('loan_statements', ['borrower_id', 'period_start'], {
    name: 'idx_loan_statements_borrower_period',
  });

  // ── line items ────────────────────────────────────────────────────────────
  pgm.createTable('loan_statement_line_items', {
    id: 'id',
    statement_id: {
      type: 'integer',
      notNull: true,
      references: '"loan_statements"',
      onDelete: 'CASCADE',
    },
    entry_date: { type: 'timestamptz', notNull: true },
    entry_type: { type: 'varchar(32)', notNull: true },
    description: { type: 'varchar(255)', notNull: true },
    principal_amount: { type: 'numeric(20,7)', notNull: true, default: 0 },
    interest_amount: { type: 'numeric(20,7)', notNull: true, default: 0 },
    fee_amount: { type: 'numeric(20,7)', notNull: true, default: 0 },
    payment_amount: { type: 'numeric(20,7)', notNull: true, default: 0 },
    running_balance: { type: 'numeric(20,7)', notNull: true },
    // References the authoritative event that produced this line.
    source_event_type: { type: 'varchar(64)', notNull: false },
    source_event_id: { type: 'varchar(128)', notNull: false },
    source_tx_hash: { type: 'varchar(128)', notNull: false },
    created_at: {
      type: 'timestamptz',
      notNull: true,
      default: pgm.func('CURRENT_TIMESTAMP'),
    },
  });

  pgm.addConstraint('loan_statement_line_items', 'loan_statement_line_items_type_check', {
    check: "entry_type IN ('opening_balance','principal','interest','fee','payment','closing_balance','adjustment')",
  });

  pgm.createIndex('loan_statement_line_items', ['statement_id', 'entry_date'], {
    name: 'idx_loan_statement_line_items_stmt',
  });
};

export const down = (pgm) => {
  pgm.dropTable('loan_statement_line_items');
  pgm.dropTable('loan_statements');
};
