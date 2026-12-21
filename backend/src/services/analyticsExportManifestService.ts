import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto';
import { query } from '../db/connection.js';
import logger from '../utils/logger.js';
import { AppError } from '../errors/AppError.js';
import { ErrorCode } from '../errors/errorCodes.js';
import {
  ANALYTICS_EXPORT_INSTRUCTIONS,
  ANALYTICS_EXPORT_MANIFEST_SCHEMA_VERSION,
  ANALYTICS_EXPORT_REQUIRED_ROLES,
  type AnalyticsExportFormat,
  type AnalyticsExportLineage,
  type AnalyticsExportReportType,
  type AnalyticsExportRequest,
  type AnalyticsExportResolvedFilters,
} from '../schemas/analyticsExportSchemas.js';
import {
  AnalyticsExportService,
  deriveDailyPseudonym,
  resolveAnalyticsExportPepper,
  type AnalyticsExportQueryFn,
  type GeneratedAnalyticsExport,
} from './analyticsExportService.js';

/**
 * Signs and persists lineage-aware manifests for regulated analytics exports
 * (#737), mirroring the statement-manifest service (#855) with an analytics
 * report surface:
 *
 *   - the manifest binds the exact report bytes (sha256), the schema version,
 *     the resolved request filters, the source checkpoints captured at
 *     generation time, the money unit policy, the redaction policy, and a
 *     daily salted requester hash;
 *   - issuance and download enforce the same per-report authorization floor;
 *   - the canonical payload is persisted so a download replays the exact bytes
 *     the manifest sealed, keeping the export independently verifiable;
 *   - repeated identical requests are idempotent while the underlying data is
 *     unchanged (the manifest id derives from the sealed content).
 */

export const ANALYTICS_EXPORT_SIGNATURE_ALGORITHM = 'Ed25519';

export interface AnalyticsExportManifestReport {
  type: AnalyticsExportReportType;
  format: AnalyticsExportFormat;
  filters: AnalyticsExportResolvedFilters;
  sha256: string;
  rowCount: number;
  generatedAt: string;
}

export interface SignedAnalyticsExportManifest {
  schema: typeof ANALYTICS_EXPORT_MANIFEST_SCHEMA_VERSION;
  manifestId: string;
  report: AnalyticsExportManifestReport;
  lineage: AnalyticsExportLineage;
  requesterHash: string;
  issuedAt: string;
  verification: {
    algorithm: typeof ANALYTICS_EXPORT_SIGNATURE_ALGORITHM;
    keyId: string;
    instructions: string;
  };
  signature: string;
}

export interface AnalyticsExportVerificationKey {
  schema: typeof ANALYTICS_EXPORT_MANIFEST_SCHEMA_VERSION;
  algorithm: typeof ANALYTICS_EXPORT_SIGNATURE_ALGORITHM;
  keyId: string;
  publicKeyPem: string;
  instructions: string;
}

export interface IssuedAnalyticsExport {
  manifest: SignedAnalyticsExportManifest;
  payload: string;
  contentType: string;
  filename: string;
}

export interface StoredAnalyticsExport {
  manifest: SignedAnalyticsExportManifest;
  payload: string;
  contentType: string;
  filename: string;
  reportType: AnalyticsExportReportType;
  requesterHash: string;
}

export interface AnalyticsExportIntegrityResult {
  signatureValid: boolean;
  digestMatches: boolean;
  valid: boolean;
}

export interface AnalyticsExportRequester {
  publicKey: string;
  role?: string | undefined;
}

interface QueryResultLike {
  rows: Array<Record<string, unknown>>;
}

interface IssuanceRow {
  manifest_id: string;
  report_type: string;
  requester_hash: string;
  content_type: string;
  filename: string;
  export_payload: string;
  manifest_json: string;
}

export interface AnalyticsExportManifestDeps {
  privateKeyPem?: string;
  keyId?: string;
  pepper?: string;
  queryFn?: AnalyticsExportQueryFn;
  generator?: AnalyticsExportService;
  now?: () => Date;
}

function canonical(value: unknown): string {
  return JSON.stringify(value);
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function parsePublicKeyPem(privateKeyPem: string): string {
  const privateKey = createPrivateKey(privateKeyPem);
  return createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).toString();
}

function ephemeralPrivateKeyPem(): string {
  const { privateKey } = generateKeyPairSync('ed25519');
  return privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
}

function toIssuanceRow(row: Record<string, unknown>): IssuanceRow {
  return {
    manifest_id: String(row.manifest_id),
    report_type: String(row.report_type),
    requester_hash: String(row.requester_hash),
    content_type: String(row.content_type),
    filename: String(row.filename),
    export_payload: String(row.export_payload),
    manifest_json: String(row.manifest_json),
  };
}

export class AnalyticsExportManifestService {
  private readonly privateKey: KeyObject | null;
  private readonly publicKeyPem: string | null;
  private readonly keyId: string;
  private readonly queryFn: AnalyticsExportQueryFn;
  private readonly generator: AnalyticsExportService;
  private readonly now: () => Date;
  private readonly pepper: string;

  constructor(deps: AnalyticsExportManifestDeps = {}) {
    this.keyId =
      deps.keyId ?? process.env.ANALYTICS_EXPORT_SIGNING_KEY_ID ?? 'analytics-export-signing-default';
    this.queryFn = deps.queryFn ?? ((text, values) => query(text, values));
    this.generator =
      deps.generator ??
      new AnalyticsExportService({ queryFn: this.queryFn, now: deps.now, pepper: deps.pepper });
    this.now = deps.now ?? (() => new Date());
    const configuredPepper = deps.pepper ?? process.env.ANALYTICS_EXPORT_PEPPER ?? resolveAnalyticsExportPepper();
    this.pepper = configuredPepper;

    const configuredPem = deps.privateKeyPem ?? process.env.ANALYTICS_EXPORT_SIGNING_PRIVATE_KEY_PEM;
    const pem =
      configuredPem ?? (process.env.NODE_ENV === 'production' ? undefined : ephemeralPrivateKeyPem());

    if (!pem) {
      this.privateKey = null;
      this.publicKeyPem = null;
      logger.error('Analytics export signing key is not configured; export issuance is disabled');
      return;
    }

    try {
      this.privateKey = createPrivateKey(pem);
      this.publicKeyPem = parsePublicKeyPem(pem);
    } catch {
      this.privateKey = null;
      this.publicKeyPem = null;
      logger.error('Analytics export signing key is invalid; export issuance is disabled');
    }
  }

  isConfigured(): boolean {
    return this.privateKey !== null && this.publicKeyPem !== null;
  }

  getVerificationKey(): AnalyticsExportVerificationKey {
    if (!this.publicKeyPem) {
      throw AppError.serviceUnavailable(
        'Analytics export verification key is unavailable',
        ErrorCode.SERVICE_UNAVAILABLE,
      );
    }
    return {
      schema: ANALYTICS_EXPORT_MANIFEST_SCHEMA_VERSION,
      algorithm: ANALYTICS_EXPORT_SIGNATURE_ALGORITHM,
      keyId: this.keyId,
      publicKeyPem: this.publicKeyPem,
      instructions: ANALYTICS_EXPORT_INSTRUCTIONS,
    };
  }

  deriveRequesterHash(wallet: string, at: Date = this.now()): string {
    const day = at.toISOString().slice(0, 10);
    return deriveDailyPseudonym(this.pepper, 'requester', wallet, day);
  }

  /** Authorization floor shared by issuance and download, per report type. */
  assertReportAuthorization(reportType: AnalyticsExportReportType, requester: AnalyticsExportRequester): void {
    if (!requester.publicKey) {
      throw AppError.unauthorized('Authentication required', ErrorCode.UNAUTHORIZED);
    }
    const required = ANALYTICS_EXPORT_REQUIRED_ROLES[reportType];
    if (required === 'admin' && requester.role !== 'admin') {
      throw AppError.forbidden('Admin role required for this report', ErrorCode.FORBIDDEN);
    }
  }

  async issueExport(
    input: AnalyticsExportRequest,
    requester: AnalyticsExportRequester,
  ): Promise<IssuedAnalyticsExport> {
    this.assertReportAuthorization(input.reportType, requester);

    if (!this.privateKey) {
      throw AppError.serviceUnavailable(
        'Analytics export signing key is unavailable',
        ErrorCode.SERVICE_UNAVAILABLE,
      );
    }

    const generated: GeneratedAnalyticsExport = await this.generator.generate(input);
    const issuedAtDate = new Date(generated.generatedAt);
    const requesterHash = this.deriveRequesterHash(requester.publicKey, issuedAtDate);

    const unsigned: Omit<SignedAnalyticsExportManifest, 'manifestId' | 'verification' | 'signature'> = {
      schema: ANALYTICS_EXPORT_MANIFEST_SCHEMA_VERSION,
      report: {
        type: generated.reportType,
        format: generated.format,
        filters: generated.filters,
        sha256: generated.sha256,
        rowCount: generated.rowCount,
        generatedAt: generated.generatedAt,
      },
      lineage: generated.lineage,
      requesterHash,
      issuedAt: issuedAtDate.toISOString(),
    };
    const manifestId = sha256(canonical(unsigned));

    const existing = await this.findIssuance(manifestId);
    if (existing) {
      if (existing.requester_hash !== requesterHash) {
        throw AppError.forbidden(
          'Analytics export manifest belongs to a different requester',
          ErrorCode.FORBIDDEN,
        );
      }
      return this.toIssued(existing);
    }

    const verification = {
      algorithm: ANALYTICS_EXPORT_SIGNATURE_ALGORITHM,
      keyId: this.keyId,
      instructions: ANALYTICS_EXPORT_INSTRUCTIONS,
    };
    const unsignedManifest = { ...unsigned, manifestId, verification };
    const signature = sign(
      null,
      Buffer.from(canonical(unsignedManifest)),
      this.privateKey,
    ).toString('base64');
    const manifest = { ...unsignedManifest, manifestId, verification, signature } as SignedAnalyticsExportManifest;
    const serializedManifest = canonical(manifest);

    try {
      await this.queryFn(
        `INSERT INTO analytics_export_manifests
           (manifest_id, key_id, report_type, schema_version, format, filters_json,
            requester_hash, row_count, payload_bytes, content_type, filename,
            export_payload, manifest_json, issued_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         ON CONFLICT (manifest_id) DO NOTHING`,
        [
          manifestId,
          this.keyId,
          generated.reportType,
          ANALYTICS_EXPORT_MANIFEST_SCHEMA_VERSION,
          generated.format,
          canonical(generated.filters),
          requesterHash,
          generated.rowCount,
          Buffer.byteLength(generated.payload, 'utf8'),
          generated.contentType,
          generated.filename,
          generated.payload,
          serializedManifest,
          issuedAtDate,
        ],
      );
    } catch (error) {
      logger.error('Failed to persist analytics export manifest', { error, manifestId });
      throw AppError.serviceUnavailable(
        'Analytics export manifest could not be recorded',
        ErrorCode.SERVICE_UNAVAILABLE,
      );
    }

    const persisted = await this.findIssuance(manifestId);
    if (persisted && persisted.requester_hash === requesterHash) {
      return this.toIssued(persisted);
    }

    return {
      manifest,
      payload: generated.payload,
      contentType: generated.contentType,
      filename: generated.filename,
    };
  }

  /**
   * Returns the persisted export for a manifest id. Authorization is enforced
   * against the same per-report role floor checked at issuance, so a signed
   * manifest id alone never grants report access.
   */
  async getExport(
    manifestId: string,
    requester: AnalyticsExportRequester,
  ): Promise<StoredAnalyticsExport> {
    if (!/^[a-f0-9]{64}$/.test(manifestId)) {
      throw AppError.badRequest('manifestId must be a 64-char lowercase sha256 hex', ErrorCode.VALIDATION_ERROR, 'manifestId');
    }
    const existing = await this.findIssuance(manifestId);
    if (!existing) {
      throw AppError.notFound('Analytics export not found', ErrorCode.NOT_FOUND, 'manifestId');
    }
    this.assertReportAuthorization(
      existing.report_type as AnalyticsExportReportType,
      requester,
    );
    const manifest = JSON.parse(existing.manifest_json) as SignedAnalyticsExportManifest;
    return {
      manifest,
      payload: existing.export_payload,
      contentType: existing.content_type,
      filename: existing.filename,
      reportType: existing.report_type as AnalyticsExportReportType,
      requesterHash: existing.requester_hash,
    };
  }

  private toIssued(row: IssuanceRow): IssuedAnalyticsExport {
    return {
      manifest: JSON.parse(row.manifest_json) as SignedAnalyticsExportManifest,
      payload: row.export_payload,
      contentType: row.content_type,
      filename: row.filename,
    };
  }

  private async findIssuance(manifestId: string): Promise<IssuanceRow | null> {
    let result: QueryResultLike;
    try {
      result = await this.queryFn(
        `SELECT manifest_id, report_type, requester_hash, content_type, filename,
                export_payload, manifest_json
           FROM analytics_export_manifests
          WHERE manifest_id = $1`,
        [manifestId],
      );
    } catch (error) {
      logger.error('Failed to load analytics export manifest', { error, manifestId });
      throw AppError.serviceUnavailable(
        'Analytics export registry is unavailable',
        ErrorCode.SERVICE_UNAVAILABLE,
      );
    }

    const row = result.rows[0];
    return row ? toIssuanceRow(row) : null;
  }
}

export const analyticsExportManifestService = new AnalyticsExportManifestService();

export function verifyAnalyticsExportIntegrity(
  manifest: SignedAnalyticsExportManifest,
  payload: string | Buffer,
  publicKeyPem: string,
): AnalyticsExportIntegrityResult {
  const { signature, ...signedPayload } = manifest;
  let signatureValid = false;

  try {
    const publicKey = createPublicKey(publicKeyPem);
    signatureValid = verify(
      null,
      Buffer.from(canonical(signedPayload)),
      publicKey,
      Buffer.from(signature, 'base64'),
    );
  } catch {
    signatureValid = false;
  }

  const digestMatches = sha256(payload) === manifest.report.sha256;
  return {
    signatureValid,
    digestMatches,
    valid: signatureValid && digestMatches,
  };
}
