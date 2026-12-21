# Partner Request Signing (#731)

This document describes the HMAC-SHA256 request signing mechanism for high-value
partner submissions to RemitLend.

## Overview

Partner-facing routes that accept high-value financial instructions require
every request to carry a valid HMAC-SHA256 signature, a fresh timestamp, and a
unique nonce. The scheme is designed to:

- Prove the request originated from a registered partner holding a known secret.
- Prevent replay attacks via per-request nonces stored in `partner_request_nonces`.
- Support zero-downtime key rotation via an overlap window.
- Fail closed on any ambiguous, malformed, or stale input.

## Required Headers

| Header                  | Description                                             |
|-------------------------|---------------------------------------------------------|
| `x-partner-id`          | Partner identifier (must have a registered key)         |
| `x-partner-signature`   | HMAC-SHA256 of the canonical string (64 hex chars)      |
| `x-partner-timestamp`   | Unix epoch seconds as a decimal integer string          |
| `x-partner-nonce`       | ≥ 128-bit random value as lowercase hex (≥ 32 chars)    |

## Canonical Request Serialisation

```
canonical = METHOD + "\n" + PATH + "\n" + CANONICAL_BODY + "\n" + TIMESTAMP + "\n" + NONCE
signature = HMAC-SHA256(canonical, secret).hex()
```

### Body Canonicalisation

For JSON bodies, keys are sorted **alphabetically and recursively** before
serialisation. This eliminates ambiguity caused by different key orderings across
partner SDKs:

```typescript
// Input (any key order):
{ sourceCurrency: "USD", amount: "5000000", destinationCurrency: "XLM" }

// Canonical body (keys sorted):
{"amount":"5000000","destinationCurrency":"XLM","sourceCurrency":"USD"}
```

For bodyless requests (`GET`, `DELETE`) the body segment is an empty string.

### Financial Amounts

All amounts in the request body must be exact integer strings representing minor
units (e.g. stroops for XLM, cents for USD). Float values are rejected with
`400 Bad Request`.

## Published Test Vector

Reproduce this vector in your SDK to verify your canonical-string implementation:

```
method:    POST
path:      /api/v1/partner/remittance
body:      { "amount": "5000000", "sourceCurrency": "USD", "destinationCurrency": "XLM" }
timestamp: 1750000000
nonce:     aabbccddeeff00112233445566778899
secret:    test-vector-secret-do-not-use-in-prod

Canonical body (keys sorted):
  {"amount":"5000000","destinationCurrency":"XLM","sourceCurrency":"USD"}

Canonical string:
  POST\n/api/v1/partner/remittance\n{"amount":"5000000","destinationCurrency":"XLM","sourceCurrency":"USD"}\n1750000000\naabbccddeeff00112233445566778899

Expected HMAC-SHA256: (compute with your HMAC library using the above inputs)
```

## Timestamp Window

Each partner key has a `timestamp_window_seconds` value (default 300 s, i.e. 5 min).
Requests whose timestamp is older than this window, or in the future, are rejected
with `401 Unauthorized`. The window bounds nonce-table growth: a nonce only needs
to be retained for the duration of the window.

## Nonce Requirements

- Must be at least 128 bits of randomness represented as lowercase hex (at least 32 characters).
- Each `(partner_id, nonce)` pair may be used exactly once. A second request with the
  same nonce is rejected with `401 Unauthorized` regardless of body or timestamp.
- Use `crypto.randomBytes(16).toString('hex')` (Node.js) or equivalent in your SDK.

## Error Responses

| HTTP status | Condition                                                          |
|-------------|--------------------------------------------------------------------|
| 400         | Missing or malformed headers; non-integer amount field             |
| 401         | Invalid signature; stale or future timestamp; nonce replay detected|
| 403         | JWT present but insufficient role (`operator` or `admin` required) |

## Secret Configuration

Partner secrets are **never stored in the database** — only their SHA-256 hash
is persisted. Raw secrets must be supplied via the `PARTNER_SIGNING_SECRETS`
environment variable as a JSON object:

```json
{
  "partner-alpha": ["current-secret-hex", "overlap-secret-during-rotation"]
}
```

The service builds a `hash → secret` lookup to match against DB-stored hashes.

## Key Rotation (Zero-Downtime)

1. **Generate a new secret** (≥ 32 random bytes, hex-encoded).
2. **Call `startPartnerKeyRotation`**: registers the new key; moves the old key to
   `is_overlap = true`. Both keys are accepted for verification.
3. **Update `PARTNER_SIGNING_SECRETS`**: add the new secret alongside the old one.
4. **Roll out** to all partner clients (allow the transition window).
5. **Call `clearPartnerKeyOverlap`**: revokes the old key. Only the new secret is
   accepted from this point.
6. **Remove the old secret** from `PARTNER_SIGNING_SECRETS`.

## Routes Protected

| Method | Path                             | Description                           |
|--------|----------------------------------|---------------------------------------|
| POST   | `/api/v1/partner/remittance`     | High-value remittance instruction     |
| POST   | `/api/v1/partner/settlement`     | Settlement notification               |

Both routes also require a JWT with the `operator` or `admin` role.
