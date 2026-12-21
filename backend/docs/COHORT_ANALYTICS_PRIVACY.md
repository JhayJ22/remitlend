# Cohort Analytics — Privacy-Preserving Minimum Groups (#734)

## Overview

The cohort analytics endpoint (`GET /api/v1/analytics/cohort`) provides approved
cohort breakdowns of lending and remittance activity. Privacy is enforced through:

1. **Approved-dimension allowlist** — only pre-reviewed dimensions may be queried.
2. **Group-size suppression** — segments below `MIN_COHORT_SIZE = 5` have all
   metric values replaced with `null`.
3. **Filter-count limit** — at most `MAX_COHORT_FILTERS = 2` simultaneous filter
   dimensions are accepted to prevent cross-filter re-identification.
4. **Parameterised SQL** — filter values are always bound parameters, never
   interpolated.
5. **No subject identifiers** — aggregated output never includes public keys,
   wallet addresses, or any per-individual field.

## Approved Dimensions

| Dimension           | Description                                        |
|---------------------|----------------------------------------------------|
| `score_tier`        | Credit score band: A / B / C / D                  |
| `corridor`          | Remittance corridor (e.g. `USD-NGN`)               |
| `loan_status`       | `active` / `repaid` / `defaulted`                 |
| `origination_month` | YYYY-MM bucketed by loan origination date          |

Adding a new dimension requires a privacy review and an explicit entry in
`APPROVED_COHORT_DIMENSIONS` in `cohortAnalyticsService.ts`.

## Suppression Rules

A segment is suppressed (`suppressedForPrivacy: true`) when:

- The raw member count is strictly below `MIN_COHORT_SIZE` (5).

Suppressed segments return:
```json
{
  "count": null,
  "suppressedForPrivacy": true,
  "avgOriginationAmountMinorUnits": null,
  "avgRepaidAmountMinorUnits": null,
  "defaultRate": null
}
```

The boundary is strict: a segment with exactly `MIN_COHORT_SIZE` members is **not**
suppressed. A segment with `MIN_COHORT_SIZE - 1` members is fully suppressed (not
rounded down to the boundary value).

## Re-Identification Proof

The following design choices prevent re-identification:

### Cross-filter attack
An attacker cannot iteratively narrow a cohort to an individual by combining many
filters: the endpoint rejects any request with more than `MAX_COHORT_FILTERS = 2`
filter dimensions.

### Low-count exposure
Even with two filters, if the resulting segment has fewer than 5 members the
count and all metrics are null. The raw count is never disclosed for suppressed
segments.

### Unapproved-dimension blockade
Demographic dimensions such as `gender`, `age`, `nationality`, `postal_code`,
`phone_number`, `email`, and `ip_address` are not in the approved-dimension list
and are rejected with `UNAPPROVED_COHORT_DIMENSION` before any SQL is emitted.

### SQL injection prevention
All filter values are parameterised (`$N` placeholders). Dimension names are
validated against the allowlist (not passed as SQL fragments).

## Financial Amounts

All monetary aggregate values are returned as **exact integer strings** in minor
units (stroops for XLM, cents for USD). Floats are never emitted.

## Access Control

The endpoint requires:

1. A valid JWT (`Authorization: Bearer <token>`).
2. The `analytics` or `admin` role.

Regular authenticated users receive `403 Forbidden`.

## API Reference

```
GET /api/v1/analytics/cohort
```

Query parameters:

| Parameter    | Required | Description                                     |
|--------------|----------|-------------------------------------------------|
| `dimension`  | Yes      | One of the approved dimensions above            |
| `from`       | No       | ISO 8601 datetime (default: 30 days ago)        |
| `to`         | No       | ISO 8601 datetime (default: now)                |
| `filter`     | No       | Repeatable: `"dimension:value"` (max 2)         |

Example:

```
GET /api/v1/analytics/cohort?dimension=score_tier&filter=corridor:USD-NGN
Authorization: Bearer <admin-jwt>
```

Response shape:

```json
{
  "success": true,
  "data": {
    "dimension": "score_tier",
    "filters": [{ "dimension": "corridor", "value": "USD-NGN" }],
    "from": "2026-05-21T00:00:00.000Z",
    "to": "2026-06-20T00:00:00.000Z",
    "minCohortSize": 5,
    "totalSegments": 4,
    "suppressedSegments": 1,
    "segments": [
      {
        "dimensionValues": { "score_tier": "A" },
        "count": 142,
        "suppressedForPrivacy": false,
        "avgOriginationAmountMinorUnits": "7500000",
        "avgRepaidAmountMinorUnits": "3200000",
        "defaultRate": 0.012
      },
      {
        "dimensionValues": { "score_tier": "D" },
        "count": null,
        "suppressedForPrivacy": true,
        "avgOriginationAmountMinorUnits": null,
        "avgRepaidAmountMinorUnits": null,
        "defaultRate": null
      }
    ]
  }
}
```
