import { describe, it, expect, jest, beforeEach } from '@jest/globals';

type QueryResult = { rows: Record<string, unknown>[]; rowCount: number };
const mockQuery = jest.fn<(sql: string, params?: unknown[]) => Promise<QueryResult>>();

const mockGetNotificationPreferences = jest.fn();
const mockCreateInAppNotification = jest.fn();
const mockSendEmailToUser = jest.fn();
const mockSendSmsToUser = jest.fn();

jest.unstable_mockModule('../../db/connection.js', () => ({
  query: mockQuery,
}));

jest.unstable_mockModule('../notificationService.js', () => ({
  notificationService: {
    getNotificationPreferences: mockGetNotificationPreferences,
    createInAppNotification: mockCreateInAppNotification,
    sendEmailToUser: mockSendEmailToUser,
    sendSmsToUser: mockSendSmsToUser,
  },
}));

const { reminderService, isWithinQuietHours, normalizeLeadHours } = await import('../reminderService.js');

describe('reminderService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('normalizes lead hours to allowed unique sorted values', () => {
    expect(normalizeLeadHours([24, 1, 24, 999, 6])).toEqual([1, 6, 24]);
    expect(normalizeLeadHours([])).toEqual([24]);
  });

  it('detects quiet hours including windows crossing midnight', () => {
    const prefs = {
      quietHoursStartMinutes: 22 * 60,
      quietHoursEndMinutes: 7 * 60,
      quietHoursTimezone: 'UTC',
    };
    expect(isWithinQuietHours(new Date('2026-01-01T23:30:00Z'), prefs)).toBe(true);
    expect(isWithinQuietHours(new Date('2026-01-01T06:30:00Z'), prefs)).toBe(true);
    expect(isWithinQuietHours(new Date('2026-01-01T12:00:00Z'), prefs)).toBe(false);
  });

  it('dedupes reminders per obligation/channel/lead (reserve insert conflict)', async () => {
    mockGetNotificationPreferences.mockResolvedValue({
      emailEnabled: true,
      smsEnabled: false,
      inAppEnabled: true,
      phone: null,
      perTypeOverrides: {},
      reminderLeadHours: [24],
      quietHoursStartMinutes: null,
      quietHoursEndMinutes: null,
      quietHoursTimezone: 'UTC',
      reminderConsent: true,
      reminderConsentAt: '2026-01-01T00:00:00Z',
    });

    // reserveDispatch returns no row => already reserved (deduped)
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 }); // in_app reserve
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 }); // email reserve

    const now = new Date('2026-01-01T00:00:00Z');
    const dueAt = new Date('2026-01-02T00:30:00Z'); // ~24.5h away? actually 24.5h, but dueLeadHours uses <=h so 24.5 not <=24
    // make it within 24h
    const dueSoon = new Date(now.getTime() + 23 * 60 * 60 * 1000);

    const result = await reminderService.dispatchForObligation(
      {
        obligationType: 'loan_repayment',
        obligationId: '42',
        userId: 'GUSER',
        loanId: 42,
        amount: '100000000',
        dueAt: dueSoon,
      },
      now,
    );

    expect(result.deduped).toBe(2); // in_app + email
    expect(result.sent).toBe(0);
    expect(mockCreateInAppNotification).not.toHaveBeenCalled();
    expect(mockSendEmailToUser).not.toHaveBeenCalled();
  });

  it('does not dispatch without consent and does not touch loan state', async () => {
    mockGetNotificationPreferences.mockResolvedValue({
      emailEnabled: true,
      smsEnabled: true,
      inAppEnabled: true,
      phone: '+15550001111',
      perTypeOverrides: {},
      reminderLeadHours: [24],
      quietHoursStartMinutes: null,
      quietHoursEndMinutes: null,
      quietHoursTimezone: 'UTC',
      reminderConsent: false,
      reminderConsentAt: null,
    });

    const now = new Date('2026-01-01T00:00:00Z');
    const result = await reminderService.dispatchForObligation(
      {
        obligationType: 'loan_repayment',
        obligationId: '7',
        userId: 'GUSER',
        loanId: 7,
        amount: '50000000',
        dueAt: new Date(now.getTime() + 2 * 60 * 60 * 1000),
      },
      now,
    );

    expect(result.skippedNoConsent).toBe(1);
    expect(mockQuery).not.toHaveBeenCalled();
    expect(mockCreateInAppNotification).not.toHaveBeenCalled();
  });

  it('records failure but does not throw when a channel send fails', async () => {
    mockGetNotificationPreferences.mockResolvedValue({
      emailEnabled: false,
      smsEnabled: false,
      inAppEnabled: true,
      phone: null,
      perTypeOverrides: {},
      reminderLeadHours: [24],
      quietHoursStartMinutes: null,
      quietHoursEndMinutes: null,
      quietHoursTimezone: 'UTC',
      reminderConsent: true,
      reminderConsentAt: '2026-01-01T00:00:00Z',
    });

    // reserve succeeds
    mockQuery.mockResolvedValueOnce({ rows: [{ id: 99 }], rowCount: 1 });
    // finalize failsafe update
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 1 });

    mockCreateInAppNotification.mockRejectedValueOnce(new Error('push down'));

    const now = new Date('2026-01-01T00:00:00Z');
    const result = await reminderService.dispatchForObligation(
      {
        obligationType: 'loan_repayment',
        obligationId: '9',
        userId: 'GUSER',
        loanId: 9,
        amount: '10000000',
        dueAt: new Date(now.getTime() + 2 * 60 * 60 * 1000),
      },
      now,
    );

    expect(result.failed).toBe(1);
    expect(result.sent).toBe(0);
    // finalizeDispatch called to record failure
    expect(mockQuery).toHaveBeenCalledTimes(2);
    const finalizeArgs = mockQuery.mock.calls[1][1] as unknown[];
    expect(finalizeArgs[1]).toBe('failed');
  });

  it('preserves exact integer stroop amounts beyond Number.MAX_SAFE_INTEGER', async () => {
    const exactStroops = '90071992547409930000000';
    mockQuery.mockResolvedValueOnce({
      rows: [{
        loan_id: '42',
        user_id: 'GUSER',
        approved_at: '2025-01-01T00:00:00.000Z',
        principal: exactStroops,
        term_ledgers: '17280',
        total_repaid: '0',
      }],
      rowCount: 1,
    });
    const obligations = await reminderService.listActiveRepaymentObligations();
    expect(obligations).toHaveLength(1);
    expect(obligations[0]?.amount).toBe(exactStroops);

    mockGetNotificationPreferences.mockResolvedValue({
      emailEnabled: false,
      smsEnabled: false,
      inAppEnabled: true,
      phone: null,
      perTypeOverrides: {},
      reminderLeadHours: [24],
      quietHoursStartMinutes: null,
      quietHoursEndMinutes: null,
      quietHoursTimezone: 'UTC',
      reminderConsent: true,
      reminderConsentAt: '2026-01-01T00:00:00Z',
    });
    mockQuery.mockResolvedValueOnce({ rows: [{ id: 100 }], rowCount: 1 }); // reserve
    mockCreateInAppNotification.mockResolvedValueOnce({ id: 55 });
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 1 }); // finalize

    const now = new Date('2026-01-01T00:00:00Z');
    const result = await reminderService.dispatchForObligation(
      { ...obligations[0]!, dueAt: new Date(now.getTime() + 2 * 60 * 60 * 1000) },
      now,
    );
    expect(result.sent).toBe(1);
    expect(mockCreateInAppNotification).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining(`${exactStroops} stroops`) }),
    );
  });

  it('isolates dispatch reservation dependency failure without aborting other channels', async () => {
    mockGetNotificationPreferences.mockResolvedValue({
      emailEnabled: true,
      smsEnabled: false,
      inAppEnabled: true,
      phone: null,
      perTypeOverrides: {},
      reminderLeadHours: [24],
      quietHoursStartMinutes: null,
      quietHoursEndMinutes: null,
      quietHoursTimezone: 'UTC',
      reminderConsent: true,
      reminderConsentAt: '2026-01-01T00:00:00Z',
    });

    mockQuery
      .mockRejectedValueOnce(new Error('ledger DB unavailable')) // in_app reserve
      .mockResolvedValueOnce({ rows: [{ id: 101 }], rowCount: 1 }) // email reserve
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }); // email finalize
    mockSendEmailToUser.mockResolvedValueOnce(undefined);

    const now = new Date('2026-01-01T00:00:00Z');
    const result = await reminderService.dispatchForObligation(
      {
        obligationType: 'loan_repayment',
        obligationId: '12',
        userId: 'GUSER',
        loanId: 12,
        amount: '25000000',
        dueAt: new Date(now.getTime() + 2 * 60 * 60 * 1000),
      },
      now,
    );

    expect(result.failed).toBe(1);
    expect(result.sent).toBe(1);
    expect(mockSendEmailToUser).toHaveBeenCalledTimes(1);
  });
});
