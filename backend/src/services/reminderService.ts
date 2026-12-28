import { query } from '../db/connection.js';
import logger from '../utils/logger.js';
import { notificationService, type NotificationPreferences } from './notificationService.js';

export type ReminderChannel = 'in_app' | 'email' | 'sms';
export type ReminderObligationType = 'loan_repayment';

export interface RepaymentObligation {
  obligationType: ReminderObligationType;
  obligationId: string; // stable per loan obligation (loanId)
  userId: string;
  loanId: number;
  /** Exact outstanding amount in integer stroops; never a floating-point number. */
  amount: string | null;
  dueAt: Date;
}

export interface ReminderDispatchResult {
  obligationId: string;
  userId: string;
  dueAt: string;
  evaluated: number;
  sent: number;
  deduped: number;
  skippedQuietHours: number;
  skippedNoConsent: number;
  failed: number;
}

const ALLOWED_LEAD_HOURS = new Set([1, 6, 12, 24, 48, 72, 168]);

export function normalizeLeadHours(input: unknown): number[] {
  const raw = Array.isArray(input) ? input : [];
  const cleaned = raw
    .map((v) => (typeof v === 'number' ? v : Number(v)))
    .filter((v) => Number.isInteger(v) && ALLOWED_LEAD_HOURS.has(v));
  const unique = Array.from(new Set(cleaned)).sort((a, b) => a - b);
  return unique.length ? unique : [24];
}

export function isWithinQuietHours(
  now: Date,
  prefs: Pick<
    NotificationPreferences,
    'quietHoursStartMinutes' | 'quietHoursEndMinutes' | 'quietHoursTimezone'
  >,
): boolean {
  const start = prefs.quietHoursStartMinutes;
  const end = prefs.quietHoursEndMinutes;
  if (start == null || end == null) return false;
  // Use the configured timezone; fall back to UTC on invalid tz.
  let minutesNow: number;
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: prefs.quietHoursTimezone || 'UTC',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(now);
    const h = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
    const m = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
    minutesNow = (h === 24 ? 0 : h) * 60 + m;
  } catch {
    minutesNow = now.getUTCHours() * 60 + now.getUTCMinutes();
  }

  if (start === end) return false;
  if (start < end) return minutesNow >= start && minutesNow < end;
  // window crosses midnight
  return minutesNow >= start || minutesNow < end;
}

/**
 * Parse a Postgres NUMERIC that must hold an exact integer stroop count.
 * Accepts an all-zero fractional part (e.g. "150.0") but rejects genuine
 * fractions instead of silently truncating them.
 */
function parseExactIntegerStroops(raw: string | null | undefined): bigint | null {
  if (raw == null || raw === '') return null;
  const [wholeRaw, fraction = ''] = String(raw).trim().split('.');
  if (fraction.length > 0 && /[1-9]/.test(fraction)) return null;
  if (!/^\d+$/.test(wholeRaw || '0')) return null;
  try {
    return BigInt(wholeRaw || '0');
  } catch {
    return null;
  }
}

function formatAmount(amount: string | null): string {
  if (amount == null) return 'the outstanding amount';
  return `${amount} stroops`; // exact integer minor units (1 XLM = 10,000,000 stroops)
}

class ReminderService {
  /**
   * Compute due date from an approved loan event row.
   * Mirrors the existing loan due-date calculation (term_ledgers * 5s).
   */
  computeDueDate(approvedAt: Date, termLedgers: number | null): Date {
    const LEDGER_CLOSE_SECONDS = 5;
    const DEFAULT_TERM_LEDGERS = 17280;
    const term = termLedgers && termLedgers > 0 ? termLedgers : DEFAULT_TERM_LEDGERS;
    return new Date(approvedAt.getTime() + term * LEDGER_CLOSE_SECONDS * 1000);
  }

  /**
   * List active repayment obligations (approved, not fully repaid, not defaulted).
   * Uses on-chain/indexed contract_events as the authoritative source; read-only.
   */
  async listActiveRepaymentObligations(): Promise<RepaymentObligation[]> {
    const result = await query(
      `WITH loan_summaries AS (
         SELECT
           loan_id,
           address AS user_id,
           MAX(CASE WHEN event_type = 'LoanApproved' THEN ledger_closed_at END) AS approved_at,
           MAX(CASE WHEN event_type = 'LoanApproved' THEN amount END)::numeric AS principal,
           MAX(CASE WHEN event_type = 'LoanApproved' THEN term_ledgers END) AS term_ledgers,
           SUM(CASE WHEN event_type = 'LoanRepaid' THEN amount::numeric ELSE 0 END) AS total_repaid,
           MAX(CASE WHEN event_type = 'LoanDefaulted' THEN 1 ELSE 0 END) AS is_defaulted
         FROM contract_events
         WHERE loan_id IS NOT NULL
           AND event_type IN ('LoanApproved', 'LoanRepaid', 'LoanDefaulted')
         GROUP BY loan_id, address
       )
       SELECT loan_id, user_id, approved_at, principal, term_ledgers, total_repaid
       FROM loan_summaries
       WHERE approved_at IS NOT NULL
         AND is_defaulted = 0
         AND COALESCE(principal, 0) > total_repaid`,
    );

    return result.rows
      .map((row) => {
        const loanId = Number(row.loan_id);
        const approvedAt = row.approved_at ? new Date(row.approved_at as string) : null;
        if (!approvedAt || !Number.isFinite(loanId)) return null;
        const dueAt = this.computeDueDate(
          approvedAt,
          row.term_ledgers == null ? null : Number(row.term_ledgers),
        );
        const principal = parseExactIntegerStroops(row.principal as string | null);
        const totalRepaid = parseExactIntegerStroops(row.total_repaid as string | null) ?? 0n;
        const outstanding =
          principal == null ? null : principal > totalRepaid ? principal - totalRepaid : 0n;
        return {
          obligationType: 'loan_repayment' as const,
          obligationId: String(loanId),
          userId: String(row.user_id),
          loanId,
          amount: outstanding === null ? null : outstanding.toString(),
          dueAt,
        } satisfies RepaymentObligation;
      })
      .filter((v): v is RepaymentObligation => v !== null);
  }

  /**
   * Determine which lead times are due for a reminder "now".
   * A lead time is due when now is within [dueAt - leadHours, dueAt) and the
   * obligation is not yet past due.
   */
  dueLeadHours(obligation: RepaymentObligation, prefs: NotificationPreferences, now: Date): number[] {
    const msUntilDue = obligation.dueAt.getTime() - now.getTime();
    if (msUntilDue <= 0) return [];
    const hoursUntilDue = msUntilDue / (60 * 60 * 1000);
    // Fire when the obligation is within the configured lead window.
    // Dedupe (obligation+channel+lead) ensures each lead fires once; this also
    // allows delivery after quiet-hours or a missed cron run (catch-up) without
    // double-sending.
    return prefs.reminderLeadHours.filter((h) => hoursUntilDue <= h);
  }

  private async reserveDispatch(args: {
    userId: string;
    obligationType: ReminderObligationType;
    obligationId: string;
    channel: ReminderChannel;
    leadHours: number;
    dueAt: Date;
    scheduledFor: Date;
  }): Promise<{ reserved: boolean; dispatchId?: number }> {
    const result = await query(
      `INSERT INTO reminder_dispatches
         (user_id, obligation_type, obligation_id, channel, lead_hours, due_at, scheduled_for, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending')
       ON CONFLICT (user_id, obligation_type, obligation_id, channel, lead_hours) DO NOTHING
       RETURNING id`,
      [
        args.userId,
        args.obligationType,
        args.obligationId,
        args.channel,
        args.leadHours,
        args.dueAt.toISOString(),
        args.scheduledFor.toISOString(),
      ],
    );
    if (result.rows.length === 0) return { reserved: false };
    return { reserved: true, dispatchId: Number(result.rows[0].id) };
  }

  private async finalizeDispatch(
    dispatchId: number,
    patch: { status: string; error?: string | null; notificationId?: number | null },
  ): Promise<void> {
    await query(
      `UPDATE reminder_dispatches
       SET status = $2,
           error = $3,
           notification_id = $4,
           sent_at = CASE WHEN $2 = 'sent' THEN NOW() ELSE sent_at END
       WHERE id = $1`,
      [dispatchId, patch.status, patch.error ?? null, patch.notificationId ?? null],
    );
  }

  /**
   * Dispatch reminders for a single obligation. Never throws per-channel; failures
   * are recorded on the dispatch row so loan/payment state is unaffected.
   */
  async dispatchForObligation(
    obligation: RepaymentObligation,
    now: Date = new Date(),
  ): Promise<ReminderDispatchResult> {
    const summary: ReminderDispatchResult = {
      obligationId: obligation.obligationId,
      userId: obligation.userId,
      dueAt: obligation.dueAt.toISOString(),
      evaluated: 0,
      sent: 0,
      deduped: 0,
      skippedQuietHours: 0,
      skippedNoConsent: 0,
      failed: 0,
    };

    let prefs: NotificationPreferences;
    try {
      prefs = await notificationService.getNotificationPreferences(obligation.userId);
    } catch (err) {
      logger.withContext().error('reminder: failed to load preferences', {
        userId: obligation.userId,
        loanId: obligation.loanId,
        error: err instanceof Error ? err.message : String(err),
      });
      summary.failed += 1;
      return summary;
    }

    if (!prefs.reminderConsent) {
      summary.skippedNoConsent += 1;
      return summary;
    }

    const leadHoursList = this.dueLeadHours(obligation, prefs, now);
    if (leadHoursList.length === 0) return summary;

    // Quiet hours: do NOT reserve dispatch slots so the next run after quiet hours can deliver.
    if (isWithinQuietHours(now, prefs)) {
      summary.skippedQuietHours += 1;
      return summary;
    }

    const channels: ReminderChannel[] = [];
    if (prefs.inAppEnabled) channels.push('in_app');
    if (prefs.emailEnabled) channels.push('email');
    if (prefs.smsEnabled && prefs.phone) channels.push('sms');

    if (channels.length === 0) return summary;

    const dueText = obligation.dueAt.toISOString();
    const amountText = formatAmount(obligation.amount);

    for (const leadHours of leadHoursList) {
      for (const channel of channels) {
        summary.evaluated += 1;

        let reservation: { reserved: boolean; dispatchId?: number };
        try {
          reservation = await this.reserveDispatch({
            userId: obligation.userId,
            obligationType: obligation.obligationType,
            obligationId: obligation.obligationId,
            channel,
            leadHours,
            dueAt: obligation.dueAt,
            scheduledFor: now,
          });
        } catch (err) {
          summary.failed += 1;
          logger.withContext().error('reminder: failed to reserve dispatch (loan state untouched)', {
            userId: obligation.userId,
            loanId: obligation.loanId,
            channel,
            leadHours,
            error: err instanceof Error ? err.message : String(err),
          });
          continue;
        }

        if (!reservation.reserved || !reservation.dispatchId) {
          summary.deduped += 1;
          continue;
        }

        try {
          let notificationId: number | null = null;
          const message = `Your repayment for loan #${obligation.loanId} (${amountText}) is due at ${dueText} (in ~${leadHours}h).`;

          if (channel === 'in_app') {
            const n = await notificationService.createInAppNotification({
              userId: obligation.userId,
              type: 'repayment_due',
              title: 'Repayment Due Soon',
              message,
              loanId: obligation.loanId,
            });
            notificationId = n.id;
          } else if (channel === 'email') {
            await notificationService.sendEmailToUser(obligation.userId, message, 'repayment_due');
          } else if (channel === 'sms') {
            await notificationService.sendSmsToUser(obligation.userId, message, 'repayment_due');
          }

          await this.finalizeDispatch(reservation.dispatchId, {
            status: 'sent',
            notificationId,
          });
          summary.sent += 1;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          logger.withContext().error('reminder: dispatch failed (loan state untouched)', {
            userId: obligation.userId,
            loanId: obligation.loanId,
            channel,
            leadHours,
            error: msg,
          });
          await this.finalizeDispatch(reservation.dispatchId, {
            status: 'failed',
            error: msg.slice(0, 500),
          }).catch(() => undefined);
          summary.failed += 1;
        }
      }
    }

    return summary;
  }

  /**
   * Run a reminder pass. Safe to re-run (deduped). Never mutates loan/payment state.
   */
  async runDueReminderPass(now: Date = new Date()): Promise<{
    obligations: number;
    results: ReminderDispatchResult[];
  }> {
    const obligations = await this.listActiveRepaymentObligations();
    const results: ReminderDispatchResult[] = [];
    for (const obligation of obligations) {
      try {
        results.push(await this.dispatchForObligation(obligation, now));
      } catch (err) {
        // Isolate unexpected failure to this obligation; cron continues and
        // loan/payment state remains untouched.
        logger.withContext().error('reminder: obligation pass failed (loan state untouched)', {
          userId: obligation.userId,
          loanId: obligation.loanId,
          error: err instanceof Error ? err.message : String(err),
        });
        results.push({
          obligationId: obligation.obligationId,
          userId: obligation.userId,
          dueAt: obligation.dueAt.toISOString(),
          evaluated: 0,
          sent: 0,
          deduped: 0,
          skippedQuietHours: 0,
          skippedNoConsent: 0,
          failed: 1,
        });
      }
    }
    return { obligations: obligations.length, results };
  }
}

export const reminderService = new ReminderService();
