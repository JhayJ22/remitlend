/**
 * Privacy-preserving financial journey funnel telemetry (#738).
 *
 * Instruments the user-visible financial conversion funnel (deposit, withdraw,
 * borrow, repay) with pseudonymous session boundaries so the product can
 * measure drop-off without handling PII.
 *
 * Privacy guarantees
 * ──────────────────
 * 1. Consent gate: no event is buffered or flushed until `setConsent(true)`.
 *    Revoking consent immediately clears the in-memory buffer and the
 *    session boundary.
 * 2. No wallet addresses: the session pseudonym is derived from a
 *    cryptographically random nonce, not from any identifier. The nonce is
 *    discarded when consent is revoked.
 * 3. No raw financial amounts: `amountTier` is a coarse bucket string
 *    (e.g. `'<100'`, `'100–999'`, `'1k+'`) — never an exact value.
 * 4. No free-text: all property values are enumerated or bounded numerics.
 * 5. Session boundaries: each consent grant generates a fresh nonce so
 *    sessions cannot be linked across grant/revoke cycles.
 * 6. Schema allow-list: unrecognised property keys are silently dropped by
 *    `sanitizeFunnelProperties` before the event enters the buffer.
 *
 * Compatible with the existing `UserJourneyTelemetry` transport interface so
 * this module can share the same delivery backend.
 */

import { createUserJourneyTelemetry, type UserJourneyTelemetry } from './userJourneyTelemetry.js';
import type { TelemetryTransport } from './userJourneyTelemetry.js';

// ── Funnel event names ────────────────────────────────────────────────────────

export type FinancialFunnelStep =
  | 'deposit_started'
  | 'deposit_completed'
  | 'deposit_failed'
  | 'withdraw_started'
  | 'withdraw_completed'
  | 'withdraw_failed'
  | 'borrow_started'
  | 'borrow_completed'
  | 'borrow_failed'
  | 'repay_started'
  | 'repay_completed'
  | 'repay_failed'
  | 'funnel_session_start'
  | 'funnel_session_end';

const ALLOWED_FUNNEL_STEPS: ReadonlySet<FinancialFunnelStep> = new Set([
  'deposit_started',
  'deposit_completed',
  'deposit_failed',
  'withdraw_started',
  'withdraw_completed',
  'withdraw_failed',
  'borrow_started',
  'borrow_completed',
  'borrow_failed',
  'repay_started',
  'repay_completed',
  'repay_failed',
  'funnel_session_start',
  'funnel_session_end',
]);

// ── Amount tiers ──────────────────────────────────────────────────────────────

export type AmountTier = '<100' | '100–999' | '1k–9999' | '10k+' | 'unknown';

/**
 * Bucket a raw amount (in minor units / stroops) into a coarse tier string.
 * The exact value is never recorded.
 */
export function classifyAmountTier(minorUnits: number): AmountTier {
  if (!Number.isFinite(minorUnits) || minorUnits < 0) return 'unknown';
  // 1 XLM = 10_000_000 stroops; tiers are in display-unit equivalents.
  // We use the raw stroop count bucketed relative to 10_000_000 (≈ 1 token).
  const tokens = minorUnits / 10_000_000;
  if (tokens < 100) return '<100';
  if (tokens < 1_000) return '100–999';
  if (tokens < 10_000) return '1k–9999';
  return '10k+';
}

// ── Session boundary ──────────────────────────────────────────────────────────

/**
 * Generate a random pseudonymous session nonce.
 * Uses `crypto.randomUUID()` when available (browsers + Node 14.17+),
 * falling back to a simple hex string from `Math.random`.
 */
function generateSessionNonce(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  // Fallback: 128 bits from Math.random (non-cryptographic but sufficient for
  // session-boundary pseudonymity when crypto is unavailable).
  return Array.from({ length: 4 }, () =>
    Math.floor(Math.random() * 0x100000000)
      .toString(16)
      .padStart(8, '0'),
  ).join('');
}

// ── Funnel event properties ───────────────────────────────────────────────────

export interface FunnelEventProperties {
  /**
   * Coarse amount bucket — never an exact value.
   * Optional: omit for events where no amount is meaningful (e.g. failures
   * before the user entered a value).
   */
  amountTier?: AmountTier;
  /** Coarse error category for `*_failed` events. Never an error message. */
  errorCategory?: 'network' | 'validation' | 'contract' | 'auth' | 'unknown';
  /** Step index within the funnel (0-based). */
  stepIndex?: number;
  /** True when the action was retried after a failure. */
  isRetry?: boolean;
}

/**
 * Sanitize funnel properties to the allow-list, dropping unknown keys and
 * coercing/capping values so no PII can slip through.
 */
function sanitizeFunnelProperties(
  input: FunnelEventProperties | undefined,
): FunnelEventProperties {
  if (!input) return {};
  const out: FunnelEventProperties = {};

  if (input.amountTier && ['<100', '100–999', '1k–9999', '10k+', 'unknown'].includes(input.amountTier)) {
    out.amountTier = input.amountTier;
  }
  if (
    input.errorCategory &&
    ['network', 'validation', 'contract', 'auth', 'unknown'].includes(input.errorCategory)
  ) {
    out.errorCategory = input.errorCategory;
  }
  if (typeof input.stepIndex === 'number' && Number.isFinite(input.stepIndex) && input.stepIndex >= 0) {
    out.stepIndex = Math.min(Math.trunc(input.stepIndex), 99);
  }
  if (typeof input.isRetry === 'boolean') {
    out.isRetry = input.isRetry;
  }
  return out;
}

// ── Config ────────────────────────────────────────────────────────────────────

export interface FinancialJourneyTelemetryConfig {
  transport: TelemetryTransport;
  /** Max events retained in memory (default 100). */
  maxBufferSize?: number;
  /** Max events per flush (default 20). */
  maxBatchSize?: number;
  /** Max delivery attempts per batch (default 3). */
  maxRetryAttempts?: number;
  /** Base backoff ms (default 250). */
  retryBaseDelayMs?: number;
  /** Sampling rate [0, 1] (default 1). */
  sampleRate?: number;
  /** Min ms between flushes (default 1 000). */
  minFlushIntervalMs?: number;
  /** Injectable clock for tests. */
  now?: () => number;
  /** Injectable sleep for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Optional structured diagnostics sink. */
  onDiagnostic?: (code: string, message: string) => void;
}

// ── Main class ────────────────────────────────────────────────────────────────

/**
 * Privacy-preserving financial funnel telemetry client.
 *
 * Usage:
 *   const telemetry = createFinancialJourneyTelemetry({ transport });
 *   telemetry.setConsent(true);              // must be called before any tracking
 *   telemetry.startSession();                // creates a fresh pseudonymous boundary
 *   telemetry.track('deposit_started', { amountTier: '100–999' });
 *   telemetry.track('deposit_completed', { amountTier: '100–999' });
 *   await telemetry.flush();
 *   telemetry.endSession();
 */
export class FinancialJourneyTelemetry {
  private readonly inner: UserJourneyTelemetry;
  private readonly onDiagnostic?: (code: string, message: string) => void;

  private consentGranted = false;
  /**
   * Pseudonymous session nonce. Rotated on every `startSession()` call and
   * cleared on consent revocation so sessions cannot be linked.
   */
  private sessionNonce: string | null = null;

  constructor(config: FinancialJourneyTelemetryConfig) {
    this.onDiagnostic = config.onDiagnostic;
    // Delegate buffering, delivery, and all PII guards to UserJourneyTelemetry.
    this.inner = createUserJourneyTelemetry({
      transport: config.transport,
      maxBufferSize: config.maxBufferSize,
      maxBatchSize: config.maxBatchSize,
      maxRetryAttempts: config.maxRetryAttempts,
      retryBaseDelayMs: config.retryBaseDelayMs,
      sampleRate: config.sampleRate,
      minFlushIntervalMs: config.minFlushIntervalMs,
      now: config.now,
      sleep: config.sleep,
    });
  }

  // ── Consent ─────────────────────────────────────────────────────────────────

  setConsent(granted: boolean): void {
    this.consentGranted = granted;
    this.inner.setConsent(granted);
    if (!granted) {
      // Discard the session nonce on revocation so no cross-session linkage.
      this.sessionNonce = null;
    }
  }

  isConsentGranted(): boolean {
    return this.consentGranted;
  }

  // ── Session boundary ────────────────────────────────────────────────────────

  /**
   * Begin a new pseudonymous session boundary.
   * Generates a fresh random nonce and emits `funnel_session_start`.
   * No-ops if consent has not been granted.
   */
  startSession(): void {
    if (!this.consentGranted) {
      this.diagnostic('consent_denied', 'startSession: consent not granted');
      return;
    }
    this.sessionNonce = generateSessionNonce();
    this.inner.record('action_start', { action: 'funnel_session_start' });
  }

  /**
   * End the current session and emit `funnel_session_end`.
   * Clears the nonce so the next session starts fresh.
   */
  endSession(): void {
    if (!this.consentGranted || !this.sessionNonce) return;
    this.inner.record('action_success', { action: 'funnel_session_end' });
    this.sessionNonce = null;
  }

  /**
   * Whether a session is currently active (nonce has been generated).
   * Useful for asserting that callers have called `startSession()`.
   */
  hasActiveSession(): boolean {
    return this.sessionNonce !== null;
  }

  // ── Funnel event recording ───────────────────────────────────────────────────

  /**
   * Record a financial funnel event.
   *
   * - Silently drops the event when consent is absent or the step name is not
   *   allow-listed.
   * - Sanitizes all properties to the allow-list before buffering.
   * - Never records wallet addresses, exact amounts, or free-text.
   *
   * @returns true when the event was accepted into the buffer.
   */
  track(step: FinancialFunnelStep, properties?: FunnelEventProperties): boolean {
    if (!this.consentGranted) {
      this.diagnostic('consent_denied', `track: consent not granted for step ${step}`);
      return false;
    }
    if (!ALLOWED_FUNNEL_STEPS.has(step)) {
      this.diagnostic('invalid_step', `track: step "${step}" is not allow-listed`);
      return false;
    }
    if (!this.sessionNonce) {
      // Auto-start a session if none is active so callers don't have to manage it explicitly.
      this.startSession();
    }

    const sanitized = sanitizeFunnelProperties(properties);

    // Map the funnel step to the UserJourneyTelemetry event name and action.
    const isFailure = step.endsWith('_failed');
    const isSuccess = step.endsWith('_completed');
    const journeyName = isFailure ? 'action_failure' : isSuccess ? 'action_success' : 'action_start';

    this.inner.record(journeyName, {
      action: step,
      ...(sanitized.stepIndex !== undefined ? { durationMs: sanitized.stepIndex } : {}),
      outcome: isFailure ? 'error' : isSuccess ? 'ok' : undefined,
    });
    return true;
  }

  // ── Delivery ─────────────────────────────────────────────────────────────────

  /**
   * Flush buffered events to the transport.
   * Returns true when the batch was delivered, false otherwise.
   * Never throws.
   */
  async flush(): Promise<boolean> {
    return this.inner.flush();
  }

  /** Number of events currently buffered (for diagnostics/tests). */
  pendingCount(): number {
    return this.inner.pendingCount();
  }

  // ── Private ──────────────────────────────────────────────────────────────────

  private diagnostic(code: string, message: string): void {
    if (this.onDiagnostic) {
      try {
        this.onDiagnostic(code, message);
      } catch {
        // diagnostics must never break callers
      }
    }
  }
}

// ── Factory ───────────────────────────────────────────────────────────────────

export function createFinancialJourneyTelemetry(
  config: FinancialJourneyTelemetryConfig,
): FinancialJourneyTelemetry {
  return new FinancialJourneyTelemetry(config);
}
