import { query } from '../db/connection.js';
import logger from '../utils/logger.js';

/**
 * Scheduled SLO alert drill runner (#863).
 *
 * Periodically picks the oldest pending drill run per SLO and marks it
 * notified, recording when the synthetic alert was surfaced. Guarded by
 * ALERT_DRILL_ENABLED (default "false") so it is inert unless explicitly
 * turned on; it also refuses to start under NODE_ENV=test.
 *
 * The drill never touches financial data — it only advances drill-run state
 * and records acknowledgement/recovery timestamps for measuring alert
 * acknowledgement and recovery times.
 */

const DEFAULT_DRILL_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

let drillTimer: NodeJS.Timeout | null = null;

function drillIntervalMs(): number {
  const raw = Number(process.env.ALERT_DRILL_INTERVAL_MS ?? DEFAULT_DRILL_INTERVAL_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_DRILL_INTERVAL_MS;
}

async function runPendingDrills(): Promise<void> {
  try {
    const result = await query(
      `UPDATE alert_drill_runs
          SET status = 'notified',
              notification_sent_at = COALESCE(notification_sent_at, NOW())
        WHERE id IN (
          SELECT id FROM alert_drill_runs
           WHERE status = 'pending'
           ORDER BY created_at ASC
           LIMIT 5
        )
        RETURNING id, slo_key`,
      [],
    );
    if (result.rows.length > 0) {
      logger.info('SLO alert drill notifications recorded', {
        count: result.rows.length,
        sloKeys: result.rows.map((r) => (r as { slo_key: string }).slo_key),
      });
    }
  } catch (error) {
    logger.warn('Alert drill scheduler pass failed', { error });
  }
}

export function startAlertDrillScheduler(): void {
  if (drillTimer) return;
  if (process.env.ALERT_DRILL_ENABLED !== 'true') {
    logger.info('SLO alert drill scheduler disabled (ALERT_DRILL_ENABLED != "true")');
    return;
  }
  if (process.env.NODE_ENV === 'test') return;
  drillTimer = setInterval(() => {
    void runPendingDrills();
  }, drillIntervalMs());
  drillTimer.unref();
  logger.info('SLO alert drill scheduler started', { intervalMs: drillIntervalMs() });
}

export function stopAlertDrillScheduler(): void {
  if (drillTimer) {
    clearInterval(drillTimer);
    drillTimer = null;
    logger.info('SLO alert drill scheduler stopped');
  }
}
