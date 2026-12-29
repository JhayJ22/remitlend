/**
 * @type {import('node-pg-migrate').ColumnDefinitions | undefined}
 */
export const shorthands = undefined;

/**
 * Repayment reminder consent/settings + dedupe ledger.
 *
 * - Extends user_notification_preferences with channel/lead-time/quiet-hours
 *   settings and explicit reminder consent metadata.
 * - Adds reminder_dispatches to dedupe reminders per obligation/channel/lead
 *   time so retries/cron reruns do not spam users.
 *
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @returns {Promise<void> | void}
 */
export const up = (pgm) => {
  pgm.addColumns('user_notification_preferences', {
    in_app_enabled: { type: 'boolean', notNull: true, default: true },
    reminder_lead_hours: {
      type: 'integer[]',
      notNull: true,
      default: pgm.func("ARRAY[24]::integer[]"),
      comment: 'Hours before obligation due date to send reminders',
    },
    quiet_hours_start: {
      type: 'smallint',
      notNull: false,
      comment: 'Local quiet-hours start minute-of-day (0-1439)',
    },
    quiet_hours_end: {
      type: 'smallint',
      notNull: false,
      comment: 'Local quiet-hours end minute-of-day (0-1439)',
    },
    quiet_hours_timezone: {
      type: 'varchar(64)',
      notNull: true,
      default: 'UTC',
    },
    reminder_consent: { type: 'boolean', notNull: true, default: false },
    reminder_consent_at: { type: 'timestamptz', notNull: false },
  });

  pgm.addConstraint(
    'user_notification_preferences',
    'user_notification_preferences_lead_hours_check',
    {
      check:
        'cardinality(reminder_lead_hours) >= 1 AND ' +
        'reminder_lead_hours <@ ARRAY[1,6,12,24,48,72,168]::integer[]',
    },
  );

  pgm.addConstraint(
    'user_notification_preferences',
    'user_notification_preferences_quiet_hours_range_check',
    {
      check:
        '(quiet_hours_start IS NULL AND quiet_hours_end IS NULL) OR ' +
        '(quiet_hours_start IS NOT NULL AND quiet_hours_end IS NOT NULL AND quiet_hours_start >= 0 AND quiet_hours_start <= 1439 AND quiet_hours_end >= 0 AND quiet_hours_end <= 1439 AND quiet_hours_start <> quiet_hours_end)',
    },
  );

  // Preserve existing channel settings for profiles that predate preference
  // rows. Explicit reminder consent stays false until the borrower opts in.
  pgm.sql(
    `INSERT INTO user_notification_preferences (user_id, email_enabled, sms_enabled, phone)
     SELECT public_key, email_enabled, sms_enabled, phone FROM user_profiles
     ON CONFLICT (user_id) DO NOTHING`,
  );

  pgm.createTable('reminder_dispatches', {
    id: 'id',
    user_id: { type: 'varchar(255)', notNull: true },
    obligation_type: { type: 'varchar(50)', notNull: true },
    obligation_id: { type: 'varchar(128)', notNull: true },
    channel: { type: 'varchar(20)', notNull: true },
    lead_hours: { type: 'integer', notNull: true },
    due_at: { type: 'timestamptz', notNull: true },
    scheduled_for: { type: 'timestamptz', notNull: true },
    status: {
      type: 'varchar(20)',
      notNull: true,
      default: 'pending',
      comment: 'pending | sent | skipped_quiet_hours | skipped_no_consent | failed',
    },
    provider_message_id: { type: 'varchar(255)', notNull: false },
    error: { type: 'text', notNull: false },
    notification_id: {
      type: 'integer',
      notNull: false,
      references: '"notifications"',
      onDelete: 'SET NULL',
    },
    created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
    sent_at: { type: 'timestamptz', notNull: false },
  });

  pgm.addConstraint('reminder_dispatches', 'reminder_dispatches_status_check', {
    check:
      "status IN ('pending', 'sent', 'skipped_quiet_hours', 'skipped_no_consent', 'failed')",
  });
  pgm.addConstraint('reminder_dispatches', 'reminder_dispatches_channel_check', {
    check: "channel IN ('in_app', 'email', 'sms')",
  });

  // Dedupe key: one reminder per obligation + channel + lead time.
  pgm.addConstraint(
    'reminder_dispatches',
    'reminder_dispatches_obligation_channel_lead_unique',
    {
      unique: ['user_id', 'obligation_type', 'obligation_id', 'channel', 'lead_hours'],
    },
  );

  pgm.createIndex('reminder_dispatches', ['user_id', 'due_at']);
  pgm.createIndex('reminder_dispatches', ['status', 'scheduled_for']);
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @returns {Promise<void> | void}
 */
export const down = (pgm) => {
  pgm.dropTable('reminder_dispatches');
  pgm.dropConstraint(
    'user_notification_preferences',
    'user_notification_preferences_lead_hours_check',
  );
  pgm.dropConstraint(
    'user_notification_preferences',
    'user_notification_preferences_quiet_hours_range_check',
  );
  pgm.dropColumns('user_notification_preferences', [
    'in_app_enabled',
    'reminder_lead_hours',
    'quiet_hours_start',
    'quiet_hours_end',
    'quiet_hours_timezone',
    'reminder_consent',
    'reminder_consent_at',
  ]);
};
