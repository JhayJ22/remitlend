/**
 * Remittance FX quotes (#663), versioned tariff fee disclosures (#667),
 * safe payout-provider failover (#665), and deterministic evidence
 * deduplication (#668).
 *
 * All financial amounts and scaled FX rates are stored as exact integer units
 * (numeric(38,0) with trunc() checks) to prevent floating-point rounding drift.
 *
 * @type {import('node-pg-migrate').ColumnDefinitions | undefined}
 */
export const shorthands = undefined;

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const up = (pgm) => {
  // ── 1. FX Quotes (#663) ────────────────────────────────────────────────────
  pgm.createTable('fx_quotes', {
    id: {
      type: 'uuid',
      primaryKey: true,
      default: pgm.func('gen_random_uuid()'),
    },
    corridor_id: {
      type: 'varchar(64)',
      allowNull: true,
    },
    corridor_version: {
      type: 'integer',
      allowNull: true,
    },
    send_currency: {
      type: 'varchar(16)',
      notNull: true,
    },
    payout_currency: {
      type: 'varchar(16)',
      notNull: true,
    },
    send_amount_minor: {
      type: 'numeric(38,0)',
      notNull: true,
      check: 'send_amount_minor = trunc(send_amount_minor) AND send_amount_minor > 0',
    },
    quote_source: {
      type: 'varchar(64)',
      notNull: true,
    },
    quoted_rate_scaled: {
      type: 'numeric(38,0)',
      notNull: true,
      check: 'quoted_rate_scaled = trunc(quoted_rate_scaled) AND quoted_rate_scaled > 0',
    },
    rate_scale: {
      type: 'numeric(38,0)',
      notNull: true,
      default: 10000000,
      check: 'rate_scale = trunc(rate_scale) AND rate_scale > 0',
    },
    spread_bps: {
      type: 'integer',
      notNull: true,
      default: 0,
      check: 'spread_bps >= 0 AND spread_bps <= 10000',
    },
    quoted_payout_minor: {
      type: 'numeric(38,0)',
      notNull: true,
      check: 'quoted_payout_minor = trunc(quoted_payout_minor) AND quoted_payout_minor >= 0',
    },
    status: {
      type: 'varchar(24)',
      notNull: true,
      default: 'active',
      check: "status IN ('active', 'authorized', 'settled', 'expired', 'cancelled')",
    },
    expires_at: {
      type: 'timestamp',
      notNull: true,
    },
    authorized_at: {
      type: 'timestamp',
      allowNull: true,
    },
    realized_rate_scaled: {
      type: 'numeric(38,0)',
      allowNull: true,
      check:
        'realized_rate_scaled IS NULL OR (realized_rate_scaled = trunc(realized_rate_scaled) AND realized_rate_scaled > 0)',
    },
    realized_payout_minor: {
      type: 'numeric(38,0)',
      allowNull: true,
      check:
        'realized_payout_minor IS NULL OR (realized_payout_minor = trunc(realized_payout_minor) AND realized_payout_minor >= 0)',
    },
    rate_variance_bps: {
      type: 'integer',
      allowNull: true,
    },
    reconciled_at: {
      type: 'timestamp',
      allowNull: true,
    },
    remittance_id: {
      type: 'uuid',
      allowNull: true,
    },
    created_by: {
      type: 'varchar(128)',
      allowNull: true,
    },
    created_at: {
      type: 'timestamp',
      notNull: true,
      default: pgm.func('current_timestamp'),
    },
  });

  pgm.createIndex('fx_quotes', ['status', 'expires_at']);
  pgm.createIndex('fx_quotes', ['remittance_id']);

  // ── 2. Versioned Corridor Tariffs (#667) ──────────────────────────────────
  pgm.createTable('corridor_tariffs', {
    id: {
      type: 'uuid',
      primaryKey: true,
      default: pgm.func('gen_random_uuid()'),
    },
    tariff_id: {
      type: 'varchar(64)',
      notNull: true,
    },
    corridor_id: {
      type: 'varchar(64)',
      notNull: true,
    },
    version: {
      type: 'integer',
      notNull: true,
      check: 'version >= 1',
    },
    status: {
      type: 'varchar(24)',
      notNull: true,
      default: 'active',
      check: "status IN ('active', 'deprecated', 'retired')",
    },
    currency: {
      type: 'varchar(16)',
      notNull: true,
    },
    platform_fee_fixed_minor: {
      type: 'numeric(38,0)',
      notNull: true,
      default: 0,
      check:
        'platform_fee_fixed_minor = trunc(platform_fee_fixed_minor) AND platform_fee_fixed_minor >= 0',
    },
    platform_fee_bps: {
      type: 'integer',
      notNull: true,
      default: 0,
      check: 'platform_fee_bps >= 0 AND platform_fee_bps <= 10000',
    },
    provider_fee_fixed_minor: {
      type: 'numeric(38,0)',
      notNull: true,
      default: 0,
      check:
        'provider_fee_fixed_minor = trunc(provider_fee_fixed_minor) AND provider_fee_fixed_minor >= 0',
    },
    provider_fee_bps: {
      type: 'integer',
      notNull: true,
      default: 0,
      check: 'provider_fee_bps >= 0 AND provider_fee_bps <= 10000',
    },
    network_fee_fixed_minor: {
      type: 'numeric(38,0)',
      notNull: true,
      default: 0,
      check:
        'network_fee_fixed_minor = trunc(network_fee_fixed_minor) AND network_fee_fixed_minor >= 0',
    },
    fx_markup_bps: {
      type: 'integer',
      notNull: true,
      default: 0,
      check: 'fx_markup_bps >= 0 AND fx_markup_bps <= 10000',
    },
    effective_from: {
      type: 'timestamp',
      notNull: true,
      default: pgm.func('current_timestamp'),
    },
    effective_until: {
      type: 'timestamp',
      allowNull: true,
    },
    created_by: {
      type: 'varchar(128)',
      allowNull: true,
    },
    created_at: {
      type: 'timestamp',
      notNull: true,
      default: pgm.func('current_timestamp'),
    },
  });

  pgm.addConstraint('corridor_tariffs', 'corridor_tariffs_unique_version', {
    unique: ['corridor_id', 'version'],
  });
  pgm.createIndex('corridor_tariffs', ['corridor_id', 'status']);

  // Seed v1 tariffs for baseline corridors (10_000_000 stroops = 1 unit).
  pgm.sql(`
    INSERT INTO corridor_tariffs (
      tariff_id, corridor_id, version, status, currency,
      platform_fee_fixed_minor, platform_fee_bps,
      provider_fee_fixed_minor, provider_fee_bps,
      network_fee_fixed_minor, fx_markup_bps, created_by
    ) VALUES
      ('TRF-US-PH-USDC-PHP', 'US-PH-USDC-PHP', 1, 'active', 'USDC', 1000000, 25, 2500000, 35, 100, 50, 'system-seed'),
      ('TRF-US-PH-USDC-USDC', 'US-PH-USDC-USDC', 1, 'active', 'USDC', 500000, 15, 0, 0, 100, 0, 'system-seed'),
      ('TRF-EU-PH-EURC-PHP', 'EU-PH-EURC-PHP', 1, 'active', 'EURC', 1000000, 25, 2500000, 40, 100, 55, 'system-seed'),
      ('TRF-EU-EU-EURC-EURC', 'EU-EU-EURC-EURC', 1, 'active', 'EURC', 500000, 15, 0, 0, 100, 0, 'system-seed')
    ON CONFLICT (corridor_id, version) DO NOTHING;
  `);

  // Add optional quote & tariff receipt columns on remittances.
  pgm.addColumns('remittances', {
    fx_quote_id: {
      type: 'uuid',
      allowNull: true,
    },
    quoted_rate_scaled: {
      type: 'numeric(38,0)',
      allowNull: true,
    },
    realized_rate_scaled: {
      type: 'numeric(38,0)',
      allowNull: true,
    },
    tariff_id: {
      type: 'varchar(64)',
      allowNull: true,
    },
    tariff_version: {
      type: 'integer',
      allowNull: true,
    },
    fee_disclosure: {
      type: 'jsonb',
      allowNull: true,
    },
    total_fee_minor: {
      type: 'numeric(38,0)',
      allowNull: true,
    },
  });

  pgm.createIndex('remittances', ['fx_quote_id']);

  // ── 3. Payout Provider Failover (#665) ────────────────────────────────────
  pgm.createTable('corridor_payout_providers', {
    id: {
      type: 'uuid',
      primaryKey: true,
      default: pgm.func('gen_random_uuid()'),
    },
    corridor_id: {
      type: 'varchar(64)',
      notNull: true,
    },
    provider_id: {
      type: 'varchar(64)',
      notNull: true,
    },
    priority: {
      type: 'integer',
      notNull: true,
      check: 'priority >= 1',
    },
    health_status: {
      type: 'varchar(24)',
      notNull: true,
      default: 'healthy',
      check: "health_status IN ('healthy', 'degraded', 'outage')",
    },
    supports_failover: {
      type: 'boolean',
      notNull: true,
      default: true,
    },
    updated_at: {
      type: 'timestamp',
      notNull: true,
      default: pgm.func('current_timestamp'),
    },
  });

  pgm.addConstraint('corridor_payout_providers', 'corridor_payout_providers_unique', {
    unique: ['corridor_id', 'provider_id'],
  });
  pgm.createIndex('corridor_payout_providers', ['corridor_id', 'priority']);

  pgm.sql(`
    INSERT INTO corridor_payout_providers (corridor_id, provider_id, priority, health_status, supports_failover)
    VALUES
      ('US-PH-USDC-PHP', 'stellar-anchor-ph', 1, 'healthy', true),
      ('US-PH-USDC-PHP', 'stellar-anchor-ph-backup', 2, 'healthy', true),
      ('US-PH-USDC-USDC', 'stellar-dex', 1, 'healthy', true),
      ('EU-PH-EURC-PHP', 'stellar-anchor-eu-ph', 1, 'healthy', true),
      ('EU-PH-EURC-PHP', 'stellar-anchor-ph-backup', 2, 'healthy', true),
      ('EU-EU-EURC-EURC', 'stellar-dex', 1, 'healthy', true)
    ON CONFLICT (corridor_id, provider_id) DO NOTHING;
  `);

  pgm.createTable('payout_attempts', {
    id: {
      type: 'uuid',
      primaryKey: true,
      default: pgm.func('gen_random_uuid()'),
    },
    remittance_id: {
      type: 'uuid',
      notNull: true,
    },
    corridor_id: {
      type: 'varchar(64)',
      notNull: true,
    },
    provider_id: {
      type: 'varchar(64)',
      notNull: true,
    },
    attempt_number: {
      type: 'integer',
      notNull: true,
      check: 'attempt_number >= 1',
    },
    idempotency_key: {
      type: 'varchar(128)',
      notNull: true,
    },
    state: {
      type: 'varchar(32)',
      notNull: true,
      default: 'pre_submission',
      check:
        "state IN ('pre_submission', 'submitted', 'ambiguous_in_flight', 'settled', 'failed_retryable', 'failed_terminal')",
    },
    failure_reason: {
      type: 'text',
      allowNull: true,
    },
    external_ref: {
      type: 'varchar(255)',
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
  });

  pgm.addConstraint('payout_attempts', 'payout_attempts_unique_attempt', {
    unique: ['remittance_id', 'attempt_number'],
  });
  pgm.addConstraint('payout_attempts', 'payout_attempts_unique_idempotency', {
    unique: ['remittance_id', 'idempotency_key'],
  });

  // Enforce at most one non-retryable active/settled attempt per remittance
  // so duplicate value movement is impossible even under concurrent failover.
  pgm.sql(`
    CREATE UNIQUE INDEX payout_attempts_single_active_idx
    ON payout_attempts (remittance_id)
    WHERE state IN ('pre_submission', 'submitted', 'ambiguous_in_flight', 'settled');
  `);

  // ── 4. Deterministic Evidence Deduplication (#668) ────────────────────────
  pgm.createTable('transfer_dedup_groups', {
    dedup_key: {
      type: 'varchar(64)',
      primaryKey: true,
    },
    remittance_id: {
      type: 'uuid',
      allowNull: true,
    },
    currency: {
      type: 'varchar(16)',
      notNull: true,
    },
    amount_minor: {
      type: 'numeric(38,0)',
      notNull: true,
      check: 'amount_minor = trunc(amount_minor) AND amount_minor >= 0',
    },
    winning_proof_id: {
      type: 'uuid',
      notNull: true,
    },
    winning_source_type: {
      type: 'varchar(32)',
      notNull: true,
    },
    credit_applied: {
      type: 'boolean',
      notNull: true,
      default: false,
    },
    credit_applied_at: {
      type: 'timestamp',
      allowNull: true,
    },
    credit_idempotency_key: {
      type: 'varchar(128)',
      allowNull: true,
    },
    policy_version: {
      type: 'varchar(32)',
      notNull: true,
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
  });

  pgm.createTable('transfer_dedup_provenance', {
    id: {
      type: 'uuid',
      primaryKey: true,
      default: pgm.func('gen_random_uuid()'),
    },
    dedup_key: {
      type: 'varchar(64)',
      notNull: true,
      references: 'transfer_dedup_groups(dedup_key)',
      onDelete: 'RESTRICT',
    },
    proof_id: {
      type: 'uuid',
      notNull: true,
    },
    source_type: {
      type: 'varchar(32)',
      notNull: true,
    },
    source_identity: {
      type: 'varchar(255)',
      notNull: true,
    },
    evidence_digest: {
      type: 'varchar(64)',
      notNull: true,
    },
    verification_status: {
      type: 'varchar(32)',
      notNull: true,
    },
    observed_at: {
      type: 'timestamp',
      notNull: true,
    },
    precedence_rank: {
      type: 'integer',
      notNull: true,
    },
    is_winner: {
      type: 'boolean',
      notNull: true,
      default: false,
    },
    created_at: {
      type: 'timestamp',
      notNull: true,
      default: pgm.func('current_timestamp'),
    },
  });

  pgm.addConstraint('transfer_dedup_provenance', 'transfer_dedup_provenance_unique_proof', {
    unique: ['dedup_key', 'proof_id'],
  });
  pgm.createIndex('transfer_dedup_provenance', ['dedup_key', 'precedence_rank']);
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const down = (pgm) => {
  pgm.dropTable('transfer_dedup_provenance', { ifExists: true });
  pgm.dropTable('transfer_dedup_groups', { ifExists: true });
  pgm.sql('DROP INDEX IF EXISTS payout_attempts_single_active_idx;');
  pgm.dropTable('payout_attempts', { ifExists: true });
  pgm.dropTable('corridor_payout_providers', { ifExists: true });
  pgm.dropColumns('remittances', [
    'fx_quote_id',
    'quoted_rate_scaled',
    'realized_rate_scaled',
    'tariff_id',
    'tariff_version',
    'fee_disclosure',
    'total_fee_minor',
  ]);
  pgm.dropTable('corridor_tariffs', { ifExists: true });
  pgm.dropTable('fx_quotes', { ifExists: true });
};
