# Internal Request Signing

This document describes the HMAC-based request signing mechanism for internal service-to-service calls between RemitLend backend services.

## Overview

Internal routes reject unsigned requests to prevent unauthorized access from compromised frontends or external attackers. All internal service calls must include valid HMAC-SHA256 signatures with timestamps.

## Configuration

Set the signing secret in environment variables:

```bash
INTERNAL_SIGNING_SECRET=your-secure-random-secret-key-min-32-chars
```

**Recommendation:** Use a strong, random secret of at least 32 characters. Rotate periodically (see Key Rotation section).

## Signing Requests

### Headers Required

Every internal request must include:

- `x-remitlend-signature`: HMAC-SHA256 signature (hex-encoded)
- `x-remitlend-timestamp`: Unix timestamp (seconds) when the request was signed

### Signature Calculation

```
message = METHOD|PATH|BODY|TIMESTAMP
signature = HMAC-SHA256(message, secret).hex()
```

Example for `POST /api/internal/admin/emergency-pause`:

```
Method: POST
Path: /api/internal/admin/emergency-pause
Body: {"reason":"security-incident"}
Timestamp: 1724710000

Message to sign:
POST|/api/internal/admin/emergency-pause|{"reason":"security-incident"}|1724710000

Signature (with secret "my-secret-key"):
a1b2c3d4e5f6... (64 hex chars)
```

### Using Node.js

```typescript
import { getInternalRequestHeaders } from './middleware/internalRequestSigning.js';

const method = 'POST';
const path = '/api/internal/admin/emergency-pause';
const body = { reason: 'security-incident' };

const headers = getInternalRequestHeaders(method, path, body);

const response = await fetch(`https://api.remitlend.io${path}`, {
  method,
  headers: {
    'Content-Type': 'application/json',
    ...headers,
  },
  body: JSON.stringify(body),
});
```

### Using cURL

```bash
METHOD="POST"
PATH="/api/internal/admin/emergency-pause"
BODY='{"reason":"security-incident"}'
SECRET="my-secret-key"
TIMESTAMP=$(date +%s)

MESSAGE="${METHOD}|${PATH}|${BODY}|${TIMESTAMP}"
SIGNATURE=$(echo -n "$MESSAGE" | openssl dgst -sha256 -hmac "$SECRET" -hex | cut -d' ' -f2)

curl -X $METHOD \
  -H "Content-Type: application/json" \
  -H "x-remitlend-signature: $SIGNATURE" \
  -H "x-remitlend-timestamp: $TIMESTAMP" \
  -d "$BODY" \
  https://api.remitlend.io${PATH}
```

## Request Validation

The server validates:

1. **Headers present**: Both signature and timestamp headers must be provided
2. **Timestamp format**: Must be a valid Unix timestamp (seconds)
3. **Request freshness**: Timestamp must not be older than 5 minutes (300 seconds)
4. **Signature validity**: HMAC must match computed signature using current secret

**Rejected requests** return `401 Unauthorized` with an explanation message.

## Key Rotation Procedure

### Why Rotate?

- Security best practice: Limit exposure if a key is compromised
- Compliance: Many standards require periodic key rotation
- Operational readiness: Validate rotation process before emergencies

### When to Rotate

- **Minimum**: Every 90 days
- **On incident**: If a key is compromised
- **On change**: When personnel with access to the secret changes

### Rotation Steps

1. **Generate new secret**: Create a new cryptographically secure random string (min 32 chars)

2. **Deploy dual-secret support** (optional, for zero-downtime rotation):
   - Update application to accept both current and previous secret
   - Validate against both in sequence

3. **Update INTERNAL_SIGNING_SECRET**:
   ```bash
   # Update in secrets manager / environment configuration
   INTERNAL_SIGNING_SECRET=new-secret-key-here
   ```

4. **Redeploy services**:
   ```bash
   # Deploy backend with new secret
   kubectl set env deployment/remitlend-backend \
     INTERNAL_SIGNING_SECRET=new-secret-key-here
   ```

5. **Update client services**:
   - Update all internal clients (frontend, admin tools, automation)
   - Verify they can authenticate with new secret

6. **Monitor**:
   - Watch application logs for signature validation errors
   - Monitor `SIGTERM` from internal requests (should drop to zero)

7. **Decommission old secret**:
   - Remove from dual-secret support (if used)
   - Document rotation timestamp in security audit logs

### Validation

After rotation, verify internal requests work:

```bash
# Test internal endpoint (should succeed with new secret)
curl -X POST \
  -H "x-remitlend-signature: $(echo -n 'POST|...' | openssl dgst -sha256 -hmac 'new-secret-key' -hex | cut -d' ' -f2)" \
  -H "x-remitlend-timestamp: $(date +%s)" \
  https://api.remitlend.io/api/internal/admin/emergency-pause
```

## Debugging

### Signature Mismatch

If you get `401 Unauthorized - Invalid internal request signature`:

1. Verify the secret matches on both sides
2. Ensure the body JSON is formatted identically (no extra whitespace)
3. Check timestamp is fresh (within 5 minutes of server time)
4. Confirm headers are exactly: `x-remitlend-signature` and `x-remitlend-timestamp` (lowercase)

### Timestamp Outside Window

If you get `401 Unauthorized - Request timestamp outside acceptable window`:

1. Synchronize system clocks (NTP)
2. Ensure server and client time are within ±300 seconds
3. Check for clock skew on load balancers / proxies

### Missing Headers

If you get `401 Unauthorized - Missing internal request signature`:

1. Verify both `x-remitlend-signature` and `x-remitlend-timestamp` headers are sent
2. Check for header stripping by proxies or WAF
3. Ensure Content-Type is set if sending a body

## Internal Routes

Currently protected:

- `POST /api/internal/admin/emergency-pause` — Pause all contracts
- `POST /api/internal/admin/contract-state-update` — Update contract state

New internal routes should be added under `/api/internal/` prefix to ensure they receive signing middleware protection.

## Webhook Consumer Conformance Kit

Partners integrating with RemitLend webhooks can certify their consumer implementation without receiving real financial events. The kit is executable: it replays signed sample events against a consumer endpoint and asserts the expected acknowledgement for each case.

### Supported States and Input Constraints

A webhook delivery is in exactly one of these states:

| State | Meaning | Consumer acknowledgement |
| --- | --- | --- |
| `delivered` | Event accepted and durably recorded | `2xx` within the acknowledgement window |
| `retryable` | Consumer returned `5xx` or timed out | `5xx`/timeout; sender retries with backoff |
| `rejected` | Signature invalid, stale timestamp, or malformed payload | `4xx`; sender does not retry |
| `duplicate` | Event ID already processed (replay) | `2xx`; consumer must be idempotent |

Input constraints:

- `eventId` is a stable, unique identifier; replays reuse the same `eventId`.
- `timestamp` is Unix seconds and must be within the 300-second freshness window.
- `amount` fields are exact integer minor units (never floats); consumers must not round.
- Payloads are signed with the same `METHOD|PATH|BODY|TIMESTAMP` scheme described above.

### Authorization and Consent

- Conformance runs use a dedicated sandbox signing secret, never the production `INTERNAL_SIGNING_SECRET`.
- Sample events carry no real account, beneficiary, or financial data; identifiers are synthetic.
- A consumer must reject any event whose signature does not verify against the sandbox secret, and must not apply partial financial side effects on rejection.

### Failure Behavior

- Invalid signature, stale timestamp, or malformed body → reject with `4xx`, no state change, no retry.
- Transient consumer failure (`5xx`/timeout) → sender retries with exponential backoff; consumer must remain idempotent across retries.
- Stale or already-processed events → acknowledge `2xx` without re-applying side effects.

### Sample Event Fixtures

Each fixture is a signed sample event plus its expected acknowledgement. Consumers run the kit against their endpoint and must match every expectation.

```json
{
  "case": "valid_delivery",
  "event": {
    "eventId": "evt_sample_0001",
    "type": "transfer.settled",
    "amountMinor": 125000,
    "currency": "USD",
    "timestamp": 1724710000
  },
  "expectedAck": { "status": 200 }
}
```

```json
{
  "case": "replay_duplicate",
  "event": {
    "eventId": "evt_sample_0001",
    "type": "transfer.settled",
    "amountMinor": 125000,
    "currency": "USD",
    "timestamp": 1724710000
  },
  "expectedAck": { "status": 200, "idempotent": true }
}
```

```json
{
  "case": "retry_then_succeed",
  "event": {
    "eventId": "evt_sample_0002",
    "type": "transfer.settled",
    "amountMinor": 50000,
    "currency": "USD",
    "timestamp": 1724710000
  },
  "attempts": [
    { "expectedAck": { "status": 503 } },
    { "expectedAck": { "status": 200 } }
  ]
}
```

```json
{
  "case": "invalid_signature",
  "event": {
    "eventId": "evt_sample_0003",
    "type": "transfer.settled",
    "amountMinor": 1000,
    "currency": "USD",
    "timestamp": 1724710000
  },
  "tamper": "signature",
  "expectedAck": { "status": 401, "retry": false }
}
```

```json
{
  "case": "stale_timestamp",
  "event": {
    "eventId": "evt_sample_0004",
    "type": "transfer.settled",
    "amountMinor": 1000,
    "currency": "USD",
    "timestamp": 1724700000
  },
  "expectedAck": { "status": 401, "retry": false }
}
```

### Key-Rotation Overlap Scenario

During rotation, the sender signs with the new secret while the consumer still accepts the previous secret. The kit includes an overlap case to certify consumers handle both keys without dropping events:

```json
{
  "case": "key_rotation_overlap",
  "event": {
    "eventId": "evt_sample_0005",
    "type": "transfer.settled",
    "amountMinor": 75000,
    "currency": "USD",
    "timestamp": 1724710000
  },
  "signingKeys": ["sandbox_previous", "sandbox_current"],
  "expectedAck": { "status": 200 }
}
```

Consumers must accept events signed with either the previous or current sandbox key during the overlap window, and reject events signed with any other key.

### Running the Kit

1. Point the kit at your sandbox consumer endpoint.
2. Provide the sandbox signing secret (never production).
3. Run all fixtures; every case must match its `expectedAck`.
4. Record the run output as certification evidence in your integration PR.

No real financial events are sent; all fixtures use synthetic identifiers and integer minor-unit amounts.
