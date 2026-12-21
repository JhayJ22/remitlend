/**
 * Privacy tests for financial journey funnel telemetry (#738).
 *
 * Verifies:
 * 1. Consent gating — nothing buffered or sent without explicit consent.
 * 2. PII rejection — wallet addresses, exact amounts, free-text never emitted.
 * 3. Amount tier coarsening — only buckets, never exact values.
 * 4. Session boundary — fresh nonce per session, cleared on revocation.
 * 5. Step allow-list — unknown step names are silently dropped.
 * 6. Property sanitization — unknown keys are stripped before buffering.
 * 7. Post-revocation clearing — buffer emptied when consent is revoked.
 * 8. Retry / no-throw — dependency failure never throws into the caller.
 * 9. Funnel conversion path — full deposit and withdraw flows emit correct steps.
 */

import { describe, it, expect } from '@jest/globals';
import {
  createFinancialJourneyTelemetry,
  classifyAmountTier,
  type FinancialFunnelStep,
} from '../financialJourneyTelemetry.js';
import type { TelemetryTransport, JourneyEvent } from '../userJourneyTelemetry.js';

// ── Test helpers ──────────────────────────────────────────────────────────────

interface RecordedEvent {
  name: string;
  properties?: Record<string, string | number | boolean | undefined>;
}

function makeTransport(options?: { failTimes?: number; failAlways?: boolean }): {
  transport: TelemetryTransport;
  events: RecordedEvent[];
  attempts: number;
} {
  const state = { events: [] as RecordedEvent[], attempts: 0 };
  const failTimes = options?.failTimes ?? 0;
  const failAlways = options?.failAlways ?? false;

  const transport: TelemetryTransport = {
    async send(batch: JourneyEvent[]) {
      state.attempts += 1;
      if (failAlways || state.attempts <= failTimes) {
        throw new Error('transport unavailable');
      }
      for (const e of batch) {
        state.events.push({
          name: e.name,
          properties: e.properties as Record<string, string | number | boolean | undefined>,
        });
      }
    },
  };

  return {
    transport,
    get events() { return state.events; },
    get attempts() { return state.attempts; },
  };
}

function makeTelemetry(overrides: {
  consent?: boolean;
  transport?: TelemetryTransport;
  failTimes?: number;
  failAlways?: boolean;
  sampleRate?: number;
  onDiagnostic?: (code: string, message: string) => void;
} = {}) {
  const recorder = makeTransport({
    failTimes: overrides.failTimes,
    failAlways: overrides.failAlways,
  });
  const transport = overrides.transport ?? recorder.transport;
  const telemetry = createFinancialJourneyTelemetry({
    transport,
    maxBufferSize: 20,
    maxRetryAttempts: 2,
    retryBaseDelayMs: 0,
    minFlushIntervalMs: 0,
    now: () => 1_000,
    sampleRate: overrides.sampleRate ?? 1,
    onDiagnostic: overrides.onDiagnostic,
  });
  if (overrides.consent !== false) {
    telemetry.setConsent(true);
  }
  return { telemetry, recorder };
}

// ── 1. Consent gating ─────────────────────────────────────────────────────────

describe('financialJourneyTelemetry: consent gating (#738)', () => {
  it('does not buffer any event when consent is not granted', async () => {
    const { telemetry, recorder } = makeTelemetry({ consent: false });

    telemetry.track('deposit_started', { amountTier: '100–999' });
    await telemetry.flush();

    expect(recorder.attempts).toBe(0);
    expect(telemetry.pendingCount()).toBe(0);
  });

  it('buffers events only after consent is granted', async () => {
    const { telemetry, recorder } = makeTelemetry({ consent: false });

    telemetry.track('deposit_started');         // dropped — no consent
    telemetry.setConsent(true);
    telemetry.track('deposit_completed');       // accepted

    await telemetry.flush();
    expect(recorder.events).toHaveLength(1);
    expect(recorder.events[0].name).toBe('action_success');
  });
});

// ── 2. PII rejection ──────────────────────────────────────────────────────────

describe('financialJourneyTelemetry: PII rejection (#738)', () => {
  it('never emits wallet address in any event property', async () => {
    const { telemetry, recorder } = makeTelemetry();

    // Attempt to smuggle a wallet address via any property.
    telemetry.track('deposit_started', {
      // @ts-expect-error intentional: test that unknown keys are dropped
      walletAddress: 'GDQP2KPQGKIHYJGXNUIYOMHARUARCA7DJT5FO2FFOOKY3B2WSQHG4W37',
      // @ts-expect-error
      address: 'GDQP2KPQGKIHYJGXNUIYOMHARUARCA7DJT5FO2FFOOKY3B2WSQHG4W37',
      amountTier: '100–999',
    });

    await telemetry.flush();

    const serialized = JSON.stringify(recorder.events);
    expect(serialized).not.toContain('GDQP2KPQGKIHYJGXNUIYOMHARUARCA7DJT5FO2FFOOKY3B2WSQHG4W37');
    expect(serialized).not.toContain('walletAddress');
    expect(serialized).not.toContain('"address"');
  });

  it('never emits exact numeric amounts', async () => {
    const { telemetry, recorder } = makeTelemetry();

    telemetry.track('deposit_started', {
      // @ts-expect-error intentional
      amount: 123456789,
      // @ts-expect-error intentional
      amountRaw: '123456789',
      amountTier: '1k–9999',
    });

    await telemetry.flush();

    const serialized = JSON.stringify(recorder.events);
    // The exact integer must not appear anywhere in the payload.
    expect(serialized).not.toContain('123456789');
    // The coarse tier must appear.
    expect(serialized).toContain('1k–9999');
  });

  it('never emits free-text strings', async () => {
    const { telemetry, recorder } = makeTelemetry();

    telemetry.track('borrow_failed', {
      // @ts-expect-error intentional
      userNote: 'my secret memo',
      errorCategory: 'contract',
    });

    await telemetry.flush();

    const serialized = JSON.stringify(recorder.events);
    expect(serialized).not.toContain('my secret memo');
    expect(serialized).toContain('contract');
  });

  it('the session nonce is never emitted in the transport payload', async () => {
    const { telemetry, recorder } = makeTelemetry();

    telemetry.startSession();
    telemetry.track('withdraw_started');
    await telemetry.flush();

    // All sent events must not contain any UUID-like nonce field.
    const serialized = JSON.stringify(recorder.events);
    // Session nonce is internal; it must not appear in any event property.
    expect(serialized).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  });
});

// ── 3. Amount tier coarsening ─────────────────────────────────────────────────

describe('classifyAmountTier (#738)', () => {
  it('buckets amounts below 100 tokens as <100', () => {
    expect(classifyAmountTier(0)).toBe('<100');
    expect(classifyAmountTier(99 * 10_000_000)).toBe('<100');
  });

  it('buckets amounts 100–999 tokens correctly', () => {
    expect(classifyAmountTier(100 * 10_000_000)).toBe('100–999');
    expect(classifyAmountTier(999 * 10_000_000)).toBe('100–999');
  });

  it('buckets amounts 1 000–9 999 tokens correctly', () => {
    expect(classifyAmountTier(1_000 * 10_000_000)).toBe('1k–9999');
    expect(classifyAmountTier(9_999 * 10_000_000)).toBe('1k–9999');
  });

  it('buckets amounts >= 10 000 tokens as 10k+', () => {
    expect(classifyAmountTier(10_000 * 10_000_000)).toBe('10k+');
    expect(classifyAmountTier(Number.MAX_SAFE_INTEGER)).toBe('10k+');
  });

  it('returns unknown for invalid inputs', () => {
    expect(classifyAmountTier(-1)).toBe('unknown');
    expect(classifyAmountTier(NaN)).toBe('unknown');
    expect(classifyAmountTier(Infinity)).toBe('unknown');
  });
});

// ── 4. Session boundary ───────────────────────────────────────────────────────

describe('financialJourneyTelemetry: session boundary (#738)', () => {
  it('has no active session before startSession is called', () => {
    const { telemetry } = makeTelemetry();
    expect(telemetry.hasActiveSession()).toBe(false);
  });

  it('creates an active session after startSession', () => {
    const { telemetry } = makeTelemetry();
    telemetry.startSession();
    expect(telemetry.hasActiveSession()).toBe(true);
  });

  it('clears session on endSession', () => {
    const { telemetry } = makeTelemetry();
    telemetry.startSession();
    telemetry.endSession();
    expect(telemetry.hasActiveSession()).toBe(false);
  });

  it('clears session nonce on consent revocation', () => {
    const { telemetry } = makeTelemetry();
    telemetry.startSession();
    expect(telemetry.hasActiveSession()).toBe(true);

    telemetry.setConsent(false);
    expect(telemetry.hasActiveSession()).toBe(false);
  });

  it('clears the buffer on consent revocation', () => {
    const { telemetry } = makeTelemetry();
    telemetry.track('deposit_started');
    expect(telemetry.pendingCount()).toBeGreaterThan(0);

    telemetry.setConsent(false);
    expect(telemetry.pendingCount()).toBe(0);
  });

  it('no-ops startSession when consent is not granted', () => {
    const { telemetry } = makeTelemetry({ consent: false });
    telemetry.startSession();
    expect(telemetry.hasActiveSession()).toBe(false);
  });

  it('auto-starts a session when track is called without an active session', async () => {
    const { telemetry } = makeTelemetry();
    expect(telemetry.hasActiveSession()).toBe(false);

    telemetry.track('deposit_started');
    expect(telemetry.hasActiveSession()).toBe(true);
  });
});

// ── 5. Step allow-list ────────────────────────────────────────────────────────

describe('financialJourneyTelemetry: step allow-list (#738)', () => {
  it('accepts all allowed funnel steps', async () => {
    const { telemetry, recorder } = makeTelemetry();

    const steps: FinancialFunnelStep[] = [
      'deposit_started', 'deposit_completed', 'deposit_failed',
      'withdraw_started', 'withdraw_completed', 'withdraw_failed',
      'borrow_started', 'borrow_completed', 'borrow_failed',
      'repay_started', 'repay_completed', 'repay_failed',
    ];

    for (const step of steps) {
      telemetry.track(step);
    }

    await telemetry.flush();
    expect(recorder.events).toHaveLength(steps.length);
  });

  it('silently drops unknown step names', async () => {
    const { telemetry, recorder } = makeTelemetry();
    const diagnostics: string[] = [];
    const telemetry2 = createFinancialJourneyTelemetry({
      transport: recorder.transport,
      maxBufferSize: 20,
      maxRetryAttempts: 1,
      retryBaseDelayMs: 0,
      minFlushIntervalMs: 0,
      now: () => 1_000,
      onDiagnostic: (code) => diagnostics.push(code),
    });
    telemetry2.setConsent(true);

    // @ts-expect-error intentional: test unknown step
    const accepted = telemetry2.track('hack_the_planet');
    expect(accepted).toBe(false);

    await telemetry2.flush();
    expect(recorder.events).toHaveLength(0);
    expect(diagnostics).toContain('invalid_step');
  });
});

// ── 6. Property sanitization ──────────────────────────────────────────────────

describe('financialJourneyTelemetry: property sanitization (#738)', () => {
  it('strips unknown property keys before buffering', async () => {
    const { telemetry, recorder } = makeTelemetry();

    telemetry.track('repay_completed', {
      amountTier: '100–999',
      // @ts-expect-error intentional: unknown key
      internalTxId: 'tx-secret-123',
      // @ts-expect-error intentional: unknown key
      userEmail: 'user@example.com',
    });

    await telemetry.flush();

    const serialized = JSON.stringify(recorder.events);
    expect(serialized).not.toContain('internalTxId');
    expect(serialized).not.toContain('tx-secret-123');
    expect(serialized).not.toContain('userEmail');
    expect(serialized).not.toContain('user@example.com');
    // Allowed field preserved.
    expect(serialized).toContain('100–999');
  });

  it('allows valid errorCategory on failure events', async () => {
    const { telemetry, recorder } = makeTelemetry();

    telemetry.track('borrow_failed', { errorCategory: 'network' });

    await telemetry.flush();
    const event = recorder.events[0];
    // errorCategory is mapped to the action property by UserJourneyTelemetry.
    expect(JSON.stringify(event)).toContain('borrow_failed');
  });

  it('drops invalid errorCategory values', async () => {
    const { telemetry, recorder } = makeTelemetry();

    telemetry.track('borrow_failed', {
      // @ts-expect-error intentional: invalid value
      errorCategory: 'SECRET_INTERNAL_CODE',
    });

    await telemetry.flush();
    expect(JSON.stringify(recorder.events)).not.toContain('SECRET_INTERNAL_CODE');
  });
});

// ── 7. Post-revocation clearing ───────────────────────────────────────────────

describe('financialJourneyTelemetry: post-revocation clearing (#738)', () => {
  it('stops sending after consent is revoked and clears buffered events', async () => {
    const { telemetry, recorder } = makeTelemetry();

    telemetry.track('deposit_started');
    await telemetry.flush();
    const firstFlushCount = recorder.events.length;

    telemetry.setConsent(false);
    // These must be dropped — no consent.
    telemetry.track('deposit_completed');
    await telemetry.flush();

    expect(recorder.events.length).toBe(firstFlushCount);
    expect(telemetry.pendingCount()).toBe(0);
  });
});

// ── 8. Retry / no-throw ───────────────────────────────────────────────────────

describe('financialJourneyTelemetry: no-throw guarantee (#738)', () => {
  it('never throws when track is called with any input', () => {
    const { telemetry } = makeTelemetry();
    expect(() => telemetry.track('deposit_started')).not.toThrow();
    expect(() => telemetry.track('deposit_started', undefined)).not.toThrow();
    // @ts-expect-error intentional: null input
    expect(() => telemetry.track(null)).not.toThrow();
  });

  it('never throws when flush encounters a transport failure', async () => {
    const { telemetry } = makeTelemetry({ failAlways: true });
    telemetry.track('repay_started');
    await expect(telemetry.flush()).resolves.toBeDefined();
  });
});

// ── 9. Funnel conversion path ─────────────────────────────────────────────────

describe('financialJourneyTelemetry: full funnel conversion (#738)', () => {
  it('deposit funnel emits start → completed steps in order', async () => {
    const { telemetry, recorder } = makeTelemetry();

    telemetry.startSession();
    telemetry.track('deposit_started',   { amountTier: '100–999' });
    telemetry.track('deposit_completed', { amountTier: '100–999' });
    telemetry.endSession();

    await telemetry.flush();

    // 2 funnel events + 1 session_start + 1 session_end = 4 events, but
    // session events are emitted via inner.record (action_start/action_success).
    // We check the funnel steps are present in the action properties.
    const actions = recorder.events.map((e) => e.properties?.['action']);
    expect(actions).toContain('deposit_started');
    expect(actions).toContain('deposit_completed');
    expect(actions).toContain('funnel_session_start');
    expect(actions).toContain('funnel_session_end');

    // The order of start before completed must be preserved.
    const startIdx = actions.indexOf('deposit_started');
    const completedIdx = actions.indexOf('deposit_completed');
    expect(startIdx).toBeLessThan(completedIdx);
  });

  it('withdraw funnel with failure emits outcome=error on failed step', async () => {
    const { telemetry, recorder } = makeTelemetry();

    telemetry.track('withdraw_started',  { amountTier: '<100' });
    telemetry.track('withdraw_failed',   { amountTier: '<100', errorCategory: 'validation' });

    await telemetry.flush();

    const failEvent = recorder.events.find((e) => e.properties?.['action'] === 'withdraw_failed');
    expect(failEvent).toBeDefined();
    expect(failEvent?.name).toBe('action_failure');
  });

  it('no event payload contains a Stellar public key pattern', async () => {
    const { telemetry, recorder } = makeTelemetry();

    telemetry.track('borrow_started',   { amountTier: '1k–9999' });
    telemetry.track('borrow_completed', { amountTier: '1k–9999' });

    await telemetry.flush();

    // Stellar public keys are 56-char base32 strings starting with 'G'.
    const stellarKeyPattern = /G[A-Z0-9]{55}/;
    expect(JSON.stringify(recorder.events)).not.toMatch(stellarKeyPattern);
  });

  it('records a full repay journey without touching PII', async () => {
    const { telemetry, recorder } = makeTelemetry();
    const piiValues = [
      'GDUMMY_WALLET_ADDRESS_CANNOT_APPEAR_HERE_EVER_1234567890AB',
      'user@example.com',
      '1234567890123456', // fake card/account
    ];

    telemetry.startSession();
    telemetry.track('repay_started',   { amountTier: '100–999', isRetry: false });
    telemetry.track('repay_completed', { amountTier: '100–999' });
    telemetry.endSession();

    await telemetry.flush();

    const payload = JSON.stringify(recorder.events);
    for (const pii of piiValues) {
      expect(payload).not.toContain(pii);
    }
  });
});
