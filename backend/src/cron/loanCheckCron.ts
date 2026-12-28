import cron, { type ScheduledTask } from 'node-cron';
import { jobMetricsService } from '../services/jobMetricsService.js';
import { reminderService } from '../services/reminderService.js';
import logger from '../utils/logger.js';

let scheduledTask: ScheduledTask | null = null;
let inFlight = false;

/**
 * Checks for repayment obligations due soon and dispatches configured reminders.
 * Runs every hour at the top of the hour.
 *
 * IMPORTANT: This job is notification-only. It never mutates loan/payment state.
 * Dispatch failures are recorded per reminder and do not affect other reminders.
 */
export function startLoanDueCheckCron() {
  if (scheduledTask) return;

  scheduledTask = cron.schedule('0 * * * *', async () => {
    if (inFlight) {
      logger
        .withContext()
        .warn('Loan due check cron skipped because a previous run is still in flight');
      return;
    }

    const startTime = Date.now();
    const jobName = 'loanDueCheckCron';
    inFlight = true;

    try {
      logger.withContext().info('Running loan due check cron...');

      const { obligations, results } = await reminderService.runDueReminderPass(new Date());
      const totals = results.reduce(
        (acc, r) => {
          acc.sent += r.sent;
          acc.deduped += r.deduped;
          acc.skippedQuietHours += r.skippedQuietHours;
          acc.skippedNoConsent += r.skippedNoConsent;
          acc.failed += r.failed;
          return acc;
        },
        { sent: 0, deduped: 0, skippedQuietHours: 0, skippedNoConsent: 0, failed: 0 },
      );

      const durationMs = Date.now() - startTime;
      jobMetricsService.recordSuccess(jobName, durationMs);
      logger.withContext().info('Loan due check completed.', {
        obligations,
        ...totals,
        durationMs,
      });
    } catch (error) {
      const durationMs = Date.now() - startTime;
      jobMetricsService.recordFailure(jobName, error as Error | string, durationMs);
      logger.withContext().error('Error in loan due check cron', { error });
      // Do not rethrow: notification failure must never affect loan/payment state.
    } finally {
      inFlight = false;
    }
  });
}

export function stopLoanDueCheckCron(): void {
  if (scheduledTask) {
    scheduledTask.stop();
    scheduledTask = null;
    logger.withContext().info('Loan due check cron stopped');
  }
}
