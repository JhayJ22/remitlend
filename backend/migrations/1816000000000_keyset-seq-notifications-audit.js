/**
 * Add `seq` bigserial columns to notifications and audit_logs for keyset
 * pagination (#744). Both tables previously relied on id-based offset
 * pagination; this migration adds the monotonic seq column so the shared
 * buildKeysetClause() / encodeCursor() / decodeCursor() utilities can be
 * applied uniformly.
 *
 * Also adds the composite seek index on each table so the (created_at, seq)
 * predicate is O(1) seek + O(limit) scan instead of a full-table scan.
 *
 * @type {import('node-pg-migrate').ColumnDefinitions | undefined}
 */
export const shorthands = undefined;

/** @param pgm {import('node-pg-migrate').MigrationBuilder} */
export const up = (pgm) => {
  // ── notifications ────────────────────────────────────────────────────────
  pgm.addColumn('notifications', {
    seq: {
      type: 'bigserial',
      notNull: true,
    },
  });

  // Backfill seq for existing rows in (created_at, id) order so that the new
  // column reflects insertion order and the seek predicate works correctly on
  // existing data.
  pgm.sql(`
    WITH ordered AS (
      SELECT id,
             ROW_NUMBER() OVER (ORDER BY created_at ASC, id ASC) AS rn
        FROM notifications
    )
    UPDATE notifications n
       SET seq = ordered.rn
      FROM ordered
     WHERE n.id = ordered.id
  `);

  // Composite seek index for (created_at DESC, seq DESC) keyset navigation.
  pgm.createIndex('notifications', ['created_at', 'seq'], {
    name: 'idx_notifications_seek',
    order: { created_at: 'DESC', seq: 'DESC' },
  });

  // ── audit_logs ───────────────────────────────────────────────────────────
  pgm.addColumn('audit_logs', {
    seq: {
      type: 'bigserial',
      notNull: true,
    },
  });

  pgm.sql(`
    WITH ordered AS (
      SELECT id,
             ROW_NUMBER() OVER (ORDER BY created_at ASC, id ASC) AS rn
        FROM audit_logs
    )
    UPDATE audit_logs al
       SET seq = ordered.rn
      FROM ordered
     WHERE al.id = ordered.id
  `);

  pgm.createIndex('audit_logs', ['created_at', 'seq'], {
    name: 'idx_audit_logs_seek',
    order: { created_at: 'DESC', seq: 'DESC' },
  });
};

/** @param pgm {import('node-pg-migrate').MigrationBuilder} */
export const down = (pgm) => {
  pgm.dropIndex('audit_logs', ['created_at', 'seq'], { name: 'idx_audit_logs_seek' });
  pgm.dropColumn('audit_logs', 'seq');

  pgm.dropIndex('notifications', ['created_at', 'seq'], { name: 'idx_notifications_seek' });
  pgm.dropColumn('notifications', 'seq');
};
