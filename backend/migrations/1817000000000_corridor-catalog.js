/**
 * Versioned cross-border corridor catalog (#660).
 *
 * Stores immutable versioned corridor definitions (origin/destination, currencies,
 * exact integer minor-unit amount bounds, KYC tier, settlement window, and
 * provider availability) plus optional corridor reference columns on remittances.
 *
 * @type {import('node-pg-migrate').ColumnDefinitions | undefined}
 */
export const shorthands = undefined;

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const up = (pgm) => {
  pgm.createTable('corridor_catalog_entries', {
    id: {
      type: 'uuid',
      primaryKey: true,
      default: pgm.func('gen_random_uuid()'),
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
    origin_country: {
      type: 'varchar(2)',
      notNull: true,
    },
    destination_country: {
      type: 'varchar(2)',
      notNull: true,
    },
    send_currency: {
      type: 'varchar(16)',
      notNull: true,
    },
    payout_currency: {
      type: 'varchar(16)',
      notNull: true,
    },
    min_amount_minor: {
      type: 'numeric(38,0)',
      notNull: true,
      check: 'min_amount_minor = trunc(min_amount_minor) AND min_amount_minor > 0',
    },
    max_amount_minor: {
      type: 'numeric(38,0)',
      notNull: true,
      check: 'max_amount_minor = trunc(max_amount_minor) AND max_amount_minor >= min_amount_minor',
    },
    kyc_tier_required: {
      type: 'varchar(32)',
      notNull: true,
      default: 'basic',
      check: "kyc_tier_required IN ('basic', 'standard', 'enhanced')",
    },
    settlement_min_seconds: {
      type: 'integer',
      notNull: true,
      check: 'settlement_min_seconds >= 0',
    },
    settlement_max_seconds: {
      type: 'integer',
      notNull: true,
      check: 'settlement_max_seconds >= settlement_min_seconds',
    },
    settlement_window_label: {
      type: 'varchar(64)',
      notNull: true,
    },
    provider_id: {
      type: 'varchar(64)',
      notNull: true,
    },
    provider_status: {
      type: 'varchar(24)',
      notNull: true,
      default: 'available',
      check: "provider_status IN ('available', 'degraded', 'unavailable')",
    },
    status: {
      type: 'varchar(24)',
      notNull: true,
      default: 'active',
      check: "status IN ('active', 'deprecated', 'retired')",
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

  pgm.addConstraint('corridor_catalog_entries', 'corridor_catalog_unique_version', {
    unique: ['corridor_id', 'version'],
  });

  pgm.createIndex('corridor_catalog_entries', ['corridor_id', 'status']);
  pgm.createIndex('corridor_catalog_entries', ['origin_country', 'destination_country', 'status']);

  // Add optional corridor reference columns to remittances for backwards-compatible tracking.
  pgm.addColumns('remittances', {
    corridor_id: {
      type: 'varchar(64)',
      allowNull: true,
    },
    corridor_version: {
      type: 'integer',
      allowNull: true,
    },
  });

  pgm.createIndex('remittances', ['corridor_id', 'corridor_version']);

  // Seed baseline v1 corridors (stroops: 10_000_000 = 1 unit).
  pgm.sql(`
    INSERT INTO corridor_catalog_entries (
      corridor_id, version, origin_country, destination_country,
      send_currency, payout_currency, min_amount_minor, max_amount_minor,
      kyc_tier_required, settlement_min_seconds, settlement_max_seconds,
      settlement_window_label, provider_id, provider_status, status, created_by
    ) VALUES
      ('US-PH-USDC-PHP', 1, 'US', 'PH', 'USDC', 'PHP', 10000000, 1000000000000, 'basic', 5, 300, 'Instant - 5 mins', 'stellar-anchor-ph', 'available', 'active', 'system-seed'),
      ('US-PH-USDC-USDC', 1, 'US', 'PH', 'USDC', 'USDC', 10000000, 1000000000000, 'basic', 3, 15, '3 - 15 secs', 'stellar-dex', 'available', 'active', 'system-seed'),
      ('EU-PH-EURC-PHP', 1, 'EU', 'PH', 'EURC', 'PHP', 10000000, 1000000000000, 'standard', 5, 600, 'Instant - 10 mins', 'stellar-anchor-eu-ph', 'available', 'active', 'system-seed'),
      ('EU-EU-EURC-EURC', 1, 'EU', 'EU', 'EURC', 'EURC', 10000000, 1000000000000, 'basic', 3, 15, '3 - 15 secs', 'stellar-dex', 'available', 'active', 'system-seed')
    ON CONFLICT (corridor_id, version) DO NOTHING;
  `);
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const down = (pgm) => {
  pgm.dropIndex('remittances', ['corridor_id', 'corridor_version']);
  pgm.dropColumns('remittances', ['corridor_id', 'corridor_version']);
  pgm.dropTable('corridor_catalog_entries');
};
