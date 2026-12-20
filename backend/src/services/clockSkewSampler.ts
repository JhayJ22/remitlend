import { query } from '../db/connection.js';
import { DEFAULT_CLOCK_SKEW_THRESHOLDS } from './clockSkewService.js';
import logger from '../utils/logger.js';

/**
 * Periodic service/provider clock-skew sampler (#868).
 *
 * Measures drift between the local service clock and the authoritative
 * database clock (server-side NOW()), persists a sample row into
 * clock_skew_samples, and raises alerts when drift crosses the configured
 * warn/alert thresholds from CLOCK_SKEW_WARN_MS / CLOCK_SKEW_ALERT_MS.
 *
 * Never modifies financial data. Refuses to start under NODE_ENV=test.
 */

const DEFAULT_SAMPLE_INTERVAL_MS = 60 * 1000;

let samplerTimer: NodeJS.Timeout | null = null;

function sampleIntervalMs(): number {
  const raw = Number(process.env.CLOCK_SKEW_SAMPLE_INTERVAL_MS ?? DEFAULT_SAMPLE_INTERVAL_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_SAMPLE_INTERVAL_MS;
}

async function takeSample(): Promise<void> {
  try {
    const result = await query<{ now: Date }>('SELECT NOW() AS now', []);
    const authoritativeAt = new Date(result.rows[0]?.now ?? Date.now());
    const observedAt = new Date();
    const driftMs = observedAt.getTime() - authoritativeAt.getTime();

    await query(
      `INSERT INTO clock_skew_samples (source, observed_at, authoritative_at, drift_ms)
       VALUES ($1, $2, $3, $4)`,
      ['backend-api', observedAt, authoritativeAt, driftMs],
    );

    const absDrift = Math.abs(driftMs);
    if (absDrift > DEFAULT_CLOCK_SKEW_THRESHOLDS.alertMs) {
      logger.error('CLOCK_SKEW_ALERT', {
        alert: 'clock_skew_exceeded',
        driftMs,
        thresholdMs: DEFAULT_CLOCK_SKEW_THRESHOLDS.alertMs,
      });
    } else if (absDrift > DEFAULT_CLOCK_SKEW_THRESHOLDS.warnMs) {
      logger.warn('Clock skew above warning threshold', { driftMs });
    }
  } catch (error) {
    logger.warn('Clock skew sampling pass failed', { error });
  }
}

export function startClockSkewSampler(): void {
  if (samplerTimer) return;
  if (process.env.NODE_ENV === 'test') return;
  samplerTimer = setInterval(() => {
    void takeSample();
  }, sampleIntervalMs());
  samplerTimer.unref();
  logger.info('Clock skew sampler started', { intervalMs: sampleIntervalMs() });
}

export function stopClockSkewSampler(): void {
  if (samplerTimer) {
    clearInterval(samplerTimer);
    samplerTimer = null;
    logger.info('Clock skew sampler stopped');
  }
}
