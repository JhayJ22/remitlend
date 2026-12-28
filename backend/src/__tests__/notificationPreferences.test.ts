import request from 'supertest';
import { jest } from '@jest/globals';
import { generateJwtToken } from '../services/authService.js';

type MockQueryResult = { rows: unknown[]; rowCount?: number };

process.env.JWT_SECRET = 'test-jwt-secret-min-32-chars-long!!';

const mockQuery: jest.MockedFunction<
  (text: string, params?: unknown[]) => Promise<MockQueryResult>
> = jest.fn();

jest.unstable_mockModule('../db/connection.js', () => {
  const pool = { totalCount: 0, idleCount: 0, waitingCount: 0, on: jest.fn(), end: jest.fn() };
  return {
    default: pool,
    pool,
    query: mockQuery,
    getClient: jest.fn(),
    closePool: jest.fn(),
    withTransaction: jest.fn(),
    PoolSaturatedError: class PoolSaturatedError extends Error {},
  };
});

jest.unstable_mockModule('../services/cacheService.js', () => ({
  cacheService: {
    get: jest.fn<() => Promise<null>>().mockResolvedValue(null),
    set: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    delete: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    ping: jest.fn<() => Promise<string>>().mockResolvedValue('ok'),
  },
}));

jest.unstable_mockModule('../services/sorobanService.js', () => ({
  sorobanService: {
    ping: jest.fn<() => Promise<string>>().mockResolvedValue('ok'),
  },
}));

await import('../db/connection.js');
const { default: app } = await import('../app.js');

const bearer = (publicKey: string) => ({
  Authorization: `Bearer ${generateJwtToken(publicKey)}`,
});

beforeEach(() => {
  mockQuery.mockReset();
  jest.clearAllMocks();
});

afterAll(() => {
  delete process.env.JWT_SECRET;
});

describe('notification preferences endpoints', () => {
  const defaultPrefs = {
    emailEnabled: false,
    smsEnabled: false,
    inAppEnabled: true,
    phone: null,
    perTypeOverrides: {},
    reminderLeadHours: [24],
    quietHoursStartMinutes: null,
    quietHoursEndMinutes: null,
    quietHoursTimezone: 'UTC',
    reminderConsent: false,
    reminderConsentAt: null,
  };

  it('returns empty defaults when no profile row exists', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const response = await request(app)
      .get('/api/notifications/preferences')
      .set(bearer('GTESTUSER1111111111111111111111111111111111111111111111111'));

    expect(response.status).toBe(200);
    expect(response.body).toEqual(defaultPrefs);
  });

  it('writes valid preferences and returns updated payload', async () => {
    mockQuery.mockImplementation((sql: string) => {
      if (sql.includes('FROM user_profiles p')) {
        return Promise.resolve({
          rows: [{
            email_enabled: true, sms_enabled: true, phone: '+14155552671',
            in_app_enabled: true, digest_frequency: 'off', reminder_lead_hours: [24, 72],
            quiet_hours_start: 1320, quiet_hours_end: 420, quiet_hours_timezone: 'Africa/Lagos',
            reminder_consent: true, reminder_consent_at: '2026-01-01T00:00:00.000Z',
          }],
        });
      }
      return Promise.resolve({ rows: [], rowCount: 1 });
    });

    const response = await request(app)
      .put('/api/notifications/preferences')
      .set(bearer('GTESTUSER2222222222222222222222222222222222222222222222222'))
      .set('Idempotency-Key', `idem-prefs-${Math.random()}`)
      .send({
        emailEnabled: true,
        smsEnabled: true,
        inAppEnabled: true,
        phone: '+14155552671',
        perTypeOverrides: { repayment_due: true },
        reminderLeadHours: [24, 72],
        quietHoursStartMinutes: 1320,
        quietHoursEndMinutes: 420,
        quietHoursTimezone: 'Africa/Lagos',
        reminderConsent: true,
      });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      emailEnabled: true,
      smsEnabled: true,
      inAppEnabled: true,
      phone: '+14155552671',
      perTypeOverrides: {},
      reminderLeadHours: [24, 72],
      quietHoursStartMinutes: 1320,
      quietHoursEndMinutes: 420,
      quietHoursTimezone: 'Africa/Lagos',
      reminderConsent: true,
      reminderConsentAt: '2026-01-01T00:00:00.000Z',
    });
  });

  it('returns 400 when phone format is invalid', async () => {
    const response = await request(app)
      .put('/api/notifications/preferences')
      .set(bearer('GTESTUSER3333333333333333333333333333333333333333333333333'))
      .set('Idempotency-Key', `idem-prefs-${Math.random()}`)
      .send({
        emailEnabled: true,
        smsEnabled: true,
        phone: 'invalid-phone',
        perTypeOverrides: {},
      });

    expect(response.status).toBe(400);
  });

  it('returns 400 when sms is enabled without a phone number', async () => {
    const response = await request(app)
      .put('/api/notifications/preferences')
      .set(bearer('GTESTUSER4444444444444444444444444444444444444444444444444'))
      .set('Idempotency-Key', `idem-prefs-${Math.random()}`)
      .send({
        emailEnabled: true,
        smsEnabled: true,
        phone: '',
        perTypeOverrides: {},
      });

    expect(response.status).toBe(400);
  });

  it('rejects invalid lead hours, asymmetric quiet hours, and invalid timezone', async () => {
    const bearerUser = bearer('GTESTUSER5555555555555555555555555555555555555555555555555');
    const responses = await Promise.all([
      request(app).put('/api/notifications/preferences').set(bearerUser).set('Idempotency-Key', `idem-invalid-${Math.random()}`).send({
        emailEnabled: false, smsEnabled: false, reminderLeadHours: [999],
      }),
      request(app).put('/api/notifications/preferences').set(bearerUser).set('Idempotency-Key', `idem-invalid-${Math.random()}`).send({
        emailEnabled: false, smsEnabled: false, quietHoursStartMinutes: 1320,
      }),
      request(app).put('/api/notifications/preferences').set(bearerUser).set('Idempotency-Key', `idem-invalid-${Math.random()}`).send({
        emailEnabled: false, smsEnabled: false, quietHoursTimezone: 'Not/A_Zone',
      }),
    ]);
    responses.forEach((r) => expect(r.status).toBe(400));
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('requires authentication', async () => {
    const response = await request(app)
      .put('/api/notifications/preferences')
      .set('Idempotency-Key', 'idem-prefs-unauth')
      .send({
        emailEnabled: false, smsEnabled: false,
      });
    expect(response.status).toBe(401);
  });
});
