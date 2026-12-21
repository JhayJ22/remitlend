# Analytics export manifests for regulated reports

Issue #737 attaches lineage to every regulated analytics export. An export is
two artifacts: the canonical report bytes (CSV or JSON) generated server-side,
and a signed manifest that binds those exact bytes to the schema version, the
resolved request filters, the source checkpoints captured at generation time,
the money unit policy, and the redaction policy applied to subject-level
fields. The manifest is independently verifiable against the downloaded data
using only the published verification key.

Covered exports:

| Report | Route | Authorization |
|--------|-------|---------------|
| Protocol aggregates | `POST /api/v1/analytics/reports/exports` with `reportType=protocol_stats` | Any authenticated principal |
| Settlement exceptions | `POST /api/v1/analytics/reports/exports` with `reportType=settlement_exceptions` | Admin |
| Discrepancy ledger CSV | `GET /api/v1/admin/discrepancies/export` (now manifest-sealed) | Admin |

The audit-log NDJSON export keeps its own integrity mechanism (per-row HMAC
chain plus `POST /admin/audit-logs/verify`) and is intentionally out of scope
here; it is not re-signed by this service.

## Manifest schema

`analytics-export-manifest/v1`:

```json
{
  "schema": "analytics-export-manifest/v1",
  "manifestId": "<sha256 of the unsigned manifest payload>",
  "report": {
    "type": "settlement_exceptions",
    "format": "csv",
    "filters": { "from": "2026-05-16T12:00:00.000Z", "to": "2026-06-15T12:00:00.000Z" },
    "sha256": "<sha256 hex of the canonical payload bytes>",
    "rowCount": 2,
    "generatedAt": "2026-06-15T12:00:00.000Z"
  },
  "lineage": {
    "sourceCheckpoints": [
      { "source": "ledger_checkpoints", "checkpoint": "ledger:1200", "status": "verified" },
      { "source": "contract_events", "checkpoint": "ledger:1198", "status": "verified" },
      { "source": "postgres", "checkpoint": "snapshot:2026-06-15T11:59:59.000Z", "status": "verified" },
      { "source": "reconciliation_discrepancies", "checkpoint": "rows:5@2026-06-15", "status": "verified" }
    ],
    "moneyUnits": {
      "unit": "stroops",
      "representation": "integer-strings",
      "scale": 7,
      "roundingMode": "half_even",
      "displayDp": 2,
      "amountFields": ["expectedValue", "actualValue"]
    },
    "redactionPolicy": {
      "policyId": "subject-hash/v1",
      "subjectPseudonyms": "sha256-daily-salt",
      "redactedFields": ["recent[].subjectRef"],
      "notes": "Recent exception rows carry a daily rotating salted SHA-256 pseudonym instead of the raw subject reference."
    }
  },
  "requesterHash": "<daily salted sha256 of the authenticated wallet>",
  "issuedAt": "2026-06-15T12:00:00.000Z",
  "verification": {
    "algorithm": "Ed25519",
    "keyId": "analytics-export-signing-default",
    "instructions": "/docs/ANALYTICS_EXPORT_MANIFESTS.md"
  },
  "signature": "<base64 Ed25519 signature>"
}
```

### Field constraints

| Field | Constraint |
|-------|-------------|
| `schema` | Fixed `analytics-export-manifest/v1`; verifiers must reject unknown versions. |
| `report.type` | One of `protocol_stats`, `settlement_exceptions`, `discrepancy_ledger`. |
| `report.format` | One of `csv`, `json`. |
| `report.filters` | Fully resolved window: `from`/`to` are ISO-8601 UTC timestamps with `from < to`, a span of at most 366 days, and `to` no more than 60 s in the future. `bucket` (`day|week|month`), `status` (`open|resolved`), and `severity` (`info|warning|critical`) are recorded verbatim when supplied. |
| `report.sha256` | Lowercase 64-char hex SHA-256 of the canonical payload bytes. |
| `report.rowCount` | Number of serialized detail records; 0–100000. |
| `report.generatedAt` | Server clock at generation time. The client never supplies it. |
| `lineage.sourceCheckpoints` | Indexer ledger checkpoints (max indexed `range_end`, flagged `suspect` when any indexer range is unverified), latest indexed `contract_events` ledger, the database snapshot timestamp, and the report projection watermark (`loan_history` or `reconciliation_discrepancies` row count + max timestamp inside the window). |
| `lineage.moneyUnits` | Every amount field is an exact integer string in stroops (scale 7, `half_even` settlement rounding, 2 display decimals). Reports without amount fields record `representation: "not-applicable"`. |
| `lineage.redactionPolicy` | Signed policy descriptor; see the redaction table below. |
| `requesterHash` | Daily rotating salted digest of the authenticated wallet; no raw wallet address is stored. |
| `verification.keyId` | Identifies the signing key; rotate with `ANALYTICS_EXPORT_SIGNING_KEY_ID`. |

### Redaction policies

| Report | Policy | Payload effect |
|--------|--------|----------------|
| `protocol_stats` | `aggregate-only/v1` | Aggregates only; no subject-level row exists in the payload. |
| `settlement_exceptions` | `subject-hash/v1` | `recent[].subjectRef` is replaced by a daily rotating salted SHA-256 pseudonym in both CSV and JSON payloads. |
| `discrepancy_ledger` | `subject-hash/v1` | The CSV `subjectHash` column (formerly the raw `loanId`) carries the pseudonym; comparison values stay exact integer strings. |

## States and failure behavior

| State | Trigger | Result |
|-------|---------|--------|
| `issued` | Authenticated request with a valid report type, format, and window; signing key configured; report and lineage dependencies healthy | `201` with the signed manifest, canonical payload, and download URLs; the row is persisted in `analytics_export_manifests`. |
| `replayed` | Identical request while the underlying data is unchanged | The stored manifest and payload are returned unchanged; no duplicate issuance row is created. When the underlying projections advance, the payload digest changes and a new manifest id is issued — that is correct behaviour, not duplication. |
| `rejected_invalid` | Unknown report type/format, inverted window, span over 366 days, `to` in the future, or a payload above the row/byte caps | `400`; nothing is generated, signed, or persisted. |
| `rejected_unauthenticated` | Missing/invalid JWT on issuance or download | `401`. |
| `rejected_forbidden` | `settlement_exceptions` or `discrepancy_ledger` requested (or downloaded) by a non-admin | `403`; the authorization floor is the same at issuance and download, so a manifest id alone never grants report access. |
| `not_found` | Download or manifest fetch for an unknown manifest id | `404`. |
| `unavailable` | Signing key missing/invalid, lineage capture failure, report computation failure, or the issuance registry being down | `503`; the UI shows an error and never presents a partial export as verified. |

Issuance performs no balance, loan, score, or settlement writes, so a failed,
stale, or rejected request has no partial financial side effects.

## Verification instructions

Fetch the public key:

```bash
curl -s https://<api-host>/api/v1/analytics/reports/verification-key \
  | jq -r '.data.publicKeyPem' > analytics-export-public-key.pem
```

Issue an export and download the sealed bytes (both require a JWT):

```bash
curl -s -X POST https://<api-host>/api/v1/analytics/reports/exports \
  -H "Authorization: Bearer $JWT" -H 'Content-Type: application/json' \
  -d '{"reportType":"settlement_exceptions","format":"csv","filters":{"from":"2026-05-16T12:00:00.000Z","to":"2026-06-15T12:00:00.000Z"}}' \
  | jq -r '.data.payload' > exceptions.csv

# The manifest is also returned inline (`.data.manifest`) and is attached,
# URL-encoded, to the download response's X-Export-Manifest header.
```

Verify with Node.js (no private material involved):

```bash
node --input-type=module - <<'NODE'
import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';

const payload = readFileSync('exceptions.csv', 'utf8');
const manifest = JSON.parse(readFileSync('exceptions.csv.manifest.json', 'utf8'));
const publicKeyPem = readFileSync('analytics-export-public-key.pem', 'utf8');

const digestMatches =
  createHash('sha256').update(payload).digest('hex') === manifest.report.sha256;

const { signature, ...signedPayload } = manifest;
const signatureValid = verify(
  null,
  Buffer.from(JSON.stringify(signedPayload)),
  createPublicKey(publicKeyPem),
  Buffer.from(signature, 'base64'),
);

console.log({ schema: manifest.schema, digestMatches, signatureValid });
if (manifest.schema !== 'analytics-export-manifest/v1' || !digestMatches || !signatureValid) {
  process.exit(1);
}
NODE
```

Canonicalization is `JSON.stringify` of the manifest with `signature` removed,
in the field order shown above. A change to any signed field, any payload byte,
or the byte order invalidates the signature.

## Key management and rotation

```bash
openssl genpkey -algorithm ED25519 -out analytics-export-signing-key.pem
chmod 600 analytics-export-signing-key.pem
```

Inject the PEM as `ANALYTICS_EXPORT_SIGNING_PRIVATE_KEY_PEM` with a stable
`ANALYTICS_EXPORT_SIGNING_KEY_ID`, and a 32-byte hex `ANALYTICS_EXPORT_PEPPER`
(`openssl rand -hex 32`). The key is separate from the statement-manifest key
so rotation blast radius stays scoped per export surface. In production a
missing/invalid key disables issuance and verification-key publication with
`503`; a non-production process uses an ephemeral key for local development
only. The private key and pepper are never returned by any endpoint or written
to the manifest or issuance table. Rotation follows the statement-manifest
procedure: deploy a new key id, keep the old public key available until
outstanding manifests age out.

## Compatibility and migration

- Additive migration `backend/migrations/1814000000000_analytics-export-manifests.js`
  creates `analytics_export_manifests`; no financial table is altered.
- The table persists the canonical payload (aggregates or pseudonymised rows
  only — never a raw wallet address or subject reference), the signed manifest
  text, resolved filters, requester hash, row/byte counts, content type,
  filename, key id, and issue timestamp. No private signing material is stored.
- `GET /api/v1/admin/discrepancies/export` keeps returning a CSV body with the
  same `startDate`/`endDate` query contract, and now additionally sets
  `X-Export-Manifest-Id` and `X-Export-Manifest` headers. Two user-visible
  changes are deliberate and documented here: the CSV `loanId` column is now the
  pseudonymised `subjectHash` column, and generation moves server-side so the
  digest is always computed over the bytes a regulator downloads.
- Existing dashboard endpoints (`GET /analytics/protocol-stats`,
  `GET /analytics/exceptions`) are unchanged; the manifest surface is additive.
  The legacy `/api/analytics/*` alias carries the standard deprecation headers.
- Frontend protocol-stats and settlement-exception exports now call the
  signed endpoint; the previously unsigned client-side CSV download for
  protocol stats is replaced by the signed flow.

## Explicit assumptions

- The signature proves RemitLend's signing service sealed the exact report
  bytes at `issuedAt` over the lineage captured at generation time. It does not
  re-query Stellar, Horizon, or the projections at verification time.
- The Stellar ledger remains the ultimate authority for money and settlement;
  indexed projections and discrepancy evidence are derived views.
- Money amounts are exported exactly as stored: integer stroop strings at
  scale 7. The export applies no currency conversion, rounding, or formatting.
- A `suspect` ledger checkpoint status is surfaced in the manifest rather than
  blocking issuance; verifiers and reviewers should treat reports sealed over a
  suspect indexer window with the caution documented in
  [data-lineage.md](./data-lineage.md).
- Verifiers must fetch the public key endpoint over HTTPS and reject unknown
  schema versions or key ids they do not recognize.
