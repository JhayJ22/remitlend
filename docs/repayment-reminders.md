# Repayment reminders (configurable, consented)

Issue: #679

## Overview

Borrowers can configure repayment reminder delivery (in-app/email/SMS), lead times, and quiet hours. Reminders are notification-only: **notification delivery failures never change loan or payment state**.

## API

### `GET /api/notifications/preferences` (also `/api/v1/notifications/preferences`)
Returns the authenticated user's notification/reminder preferences. Reads are side-effect free and fall back to safe defaults (consent off) when no profile/preferences row exists, so no external reminder is ever sent before opt-in.

Response fields (additive):
- `inAppEnabled` (boolean) – in-app channel enabled.
- `emailEnabled` (boolean) – email channel enabled.
- `smsEnabled` (boolean) – SMS channel enabled (requires `phone`).
- `phone` (string|null, E.164-like) – SMS destination.
- `reminderLeadHours` (number[]) – allowed values: `1,6,12,24,48,72,168` (hours before due). Default `[24]`.
- `quietHoursStartMinutes` / `quietHoursEndMinutes` (number|null) – minute-of-day in user's timezone; both null disables quiet hours. Must differ when set.
- `quietHoursTimezone` (string) – IANA timezone, default `UTC`.
- `reminderConsent` (boolean) – explicit consent to receive repayment reminders.
- `reminderConsentAt` (string|null) – when consent was granted.

### `PUT /api/notifications/preferences` (also `/api/v1/notifications/preferences`)
Validates and stores preferences for the authenticated user (`requireJwtAuth`). No cross-user access. Requires an `Idempotency-Key` header like all write endpoints; invalid input is rejected before any database write.

Validation / failure behavior:
- `phone` must be E.164-like when provided.
- `smsEnabled=true` requires `phone`.
- `reminderLeadHours` must contain allowed values.
- Quiet hours start/end must be both set or both null and must differ.
- Invalid timezone is rejected.
- Invalid/stale auth is rejected by auth middleware; no partial writes.

## States / semantics

- **Consent**: reminders are dispatched only when `reminderConsent=true`. Users may configure channels before consenting; configuration does not imply consent. Withdrawing consent stops future dispatches.
- **Channels**: `in_app`, `email`, `sms`. SMS only for critical types (repayment due/default/liquidated) and only when phone+sms enabled.
- **Lead times**: evaluated hourly. A reminder is eligible when `now` is within the selected lead window before the obligation due date.
- **Quiet hours**: evaluated in `quietHoursTimezone`. During quiet hours dispatch is deferred (not reserved) so it can be delivered after the window without duplication.
- **Deduplication**: `reminder_dispatches` enforces uniqueness on `(user_id, obligation_type, obligation_id, channel, lead_hours)`. Retries/cron reruns do not create duplicate sends.
- **Failure isolation**: per-obligation and per-channel failures (including dispatch-ledger reservation failures) are caught, logged, and recorded as `failed`; the cron continues other reminders. No loan/payment/contract state is mutated by reminder code.
- **Amount representation**: outstanding balances are read from `contract_events.amount` (Postgres `NUMERIC` integer stroop count) and rendered in reminder messages as exact integer stroops (1 XLM = 10,000,000 stroops), never floated.

## Data model

Migration: `backend/migrations/1810000000000_repayment-reminder-settings.js`
- Adds to `user_notification_preferences`: `in_app_enabled`, `reminder_lead_hours`, `quiet_hours_start/end/timezone`, `reminder_consent(_at)`.
- Enforces lead-hour allow-list (`1,6,12,24,48,72,168`, non-empty) and quiet-hour range (`0..1439`, start != end) via CHECK constraints.
- Backfills `user_notification_preferences` rows from existing `user_profiles` channel settings so legacy email/SMS/phone preferences are preserved; consent still defaults to `false`.
- Creates `reminder_dispatches` dedupe/ledger table with `status` in `pending | sent | skipped_quiet_hours | skipped_no_consent | failed` and a unique key on `(user_id, obligation_type, obligation_id, channel, lead_hours)`.

Compatibility: additive columns/table only; no financial columns or loan/payment state are altered. Existing users keep their stored channel settings and default to consent=false and 24h lead. The migration is reversible via `down`.

## Scheduler

`backend/src/cron/loanCheckCron.ts` runs hourly and calls `reminderService.runDueReminderPass()`. It only reads indexed loan events and writes notification/reminder ledger rows.

## Tests

- `backend/src/services/__tests__/reminderService.test.ts` covers lead-hour normalization, quiet-hour windows (including midnight crossover), dedupe, consent gating, exact integer stroop amounts beyond `Number.MAX_SAFE_INTEGER`, dispatch-ledger reservation failures, and channel-send failure isolation.
- `backend/src/__tests__/notificationPreferences.test.ts` covers defaults, valid/invalid payload boundaries (phone, lead hours, quiet hours, timezone), wallet scoping, authentication, and `Idempotency-Key` requirements.
- `backend/src/services/__tests__/notificationService.test.ts` covers preference persistence and digest behavior.

## Validation evidence (local)

- `cd backend && npm test -- --selectProjects unit --forceExit --runInBand --runTestsByPath src/__tests__/notificationPreferences.test.ts src/services/__tests__/reminderService.test.ts src/services/__tests__/notificationService.test.ts` — 3 suites, 25 tests passed.
- `cd backend && npm test -- --selectProjects unit --forceExit --runInBand --runTestsByPath src/__tests__/notificationDigest.test.ts src/tests/notificationCleanup.test.ts src/__tests__/faultInjection.sendgrid.test.ts src/__tests__/faultInjection.twilio.test.ts` — 4 suites, 19 tests passed.
- `cd backend && npm run typecheck` — no diagnostics in files touched by this change (pre-existing diagnostics elsewhere in the tree are unchanged).
- Frontend: `cd frontend && npm run typecheck` reports no diagnostics in `src/app/[locale]/settings/page.tsx` or the changed lines of `src/app/hooks/useApi.ts`; pre-existing upstream syntax errors in `messages/*.json` and `useApi.ts:2191` and a `next/jest` config error block a clean frontend typecheck/test run on `upstream/main` too.
