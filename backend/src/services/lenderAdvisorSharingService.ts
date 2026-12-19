import crypto from 'crypto';

export type AdvisorReadScope =
  | 'READ_PORTFOLIO_SUMMARY'
  | 'READ_POOL_POSITIONS'
  | 'READ_YIELD_HISTORY'
  | 'READ_RISK_METRICS';

export type AdvisorShareStatus = 'ACTIVE' | 'REVOKED' | 'EXPIRED' | 'VIEW_LIMIT_REACHED';

export interface CreateAdvisorShareInput {
  readonly lenderId: string;
  readonly advisorLabel: string;
  readonly scopes: readonly string[];
  readonly allowedPoolIds?: readonly string[];
  readonly ttlSeconds: number;
  readonly maxViews?: number;
  readonly nowIso: string;
}

export interface AdvisorShareGrant {
  readonly grantId: string;
  readonly lenderId: string;
  readonly advisorLabel: string;
  readonly tokenHash: string;
  readonly scopes: readonly AdvisorReadScope[];
  readonly allowedPoolIds?: readonly string[];
  readonly readOnly: true;
  readonly signingEnabled: false;
  readonly createdAtIso: string;
  readonly expiresAtIso: string;
  readonly maxViews?: number;
  readonly viewCount: number;
  readonly revokedAtIso?: string;
}

export interface IssuedAdvisorShare {
  readonly grant: AdvisorShareGrant;
  readonly shareToken: string;
}

export interface RawLenderPoolPosition {
  readonly poolId: string;
  readonly assetCode: string;
  readonly principalStroops: bigint;
  readonly accruedYieldStroops: bigint;
  readonly unrealizedFeeStroops: bigint;
  readonly riskTier: string;
  readonly lockupEndsAtIso?: string;
  // Sensitive fields that MUST NEVER leak to advisors
  readonly borrowerIds?: readonly string[];
  readonly borrowerNames?: readonly string[];
  readonly borrowerEmails?: readonly string[];
}

export interface RawLenderPortfolioSource {
  readonly lenderId: string;
  readonly asOfIso: string;
  readonly positions: readonly RawLenderPoolPosition[];
  // Credentials / signing artifacts that MUST NEVER leak
  readonly walletPublicKey?: string;
  readonly signingSessionToken?: string;
  readonly apiKeySecret?: string;
  readonly lenderEmail?: string;
}

export interface RedactedAdvisorPosition {
  readonly poolId: string;
  readonly assetCode: string;
  readonly principalStroops: bigint;
  readonly accruedYieldStroops: bigint;
  readonly netValueStroops: bigint;
  readonly riskTier?: string;
  readonly lockupEndsAtIso?: string;
}

export interface AdvisorSharedPortfolioView {
  readonly grantId: string;
  readonly advisorLabel: string;
  readonly asOfIso: string;
  readonly readOnly: true;
  readonly signingEnabled: false;
  readonly scopes: readonly AdvisorReadScope[];
  readonly totalPrincipalStroops: bigint;
  readonly totalAccruedYieldStroops: bigint;
  readonly positionCount: number;
  readonly positions?: readonly RedactedAdvisorPosition[];
  readonly redactedFieldCategories: readonly string[];
}

export interface AdvisorShareAuditEntry {
  readonly eventId: string;
  readonly grantId: string;
  readonly eventType: 'CREATED' | 'VIEWED' | 'REVOKED' | 'ACCESS_DENIED' | 'WRITE_BLOCKED';
  readonly occurredAtIso: string;
  readonly detail: string;
}

export class AdvisorSharingError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'AdvisorSharingError';
    this.code = code;
  }
}

const ALLOWED_SCOPES = new Set<AdvisorReadScope>([
  'READ_PORTFOLIO_SUMMARY',
  'READ_POOL_POSITIONS',
  'READ_YIELD_HISTORY',
  'READ_RISK_METRICS',
]);

const MIN_TTL_SECONDS = 60;
const MAX_TTL_SECONDS = 30 * 86_400; // 30 days

function hashShareToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function parseIsoMs(iso: string, field: string): number {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    throw new AdvisorSharingError('INVALID_TIMESTAMP', `${field} must be a valid ISO-8601 timestamp.`);
  }
  return ms;
}

export class LenderAdvisorSharingService {
  private readonly grantsById = new Map<string, AdvisorShareGrant>();
  private readonly grantIdByTokenHash = new Map<string, string>();
  private readonly auditLog = new Map<string, AdvisorShareAuditEntry[]>();

  public createShareGrant(input: CreateAdvisorShareInput): IssuedAdvisorShare {
    if (!input.lenderId.trim() || !input.advisorLabel.trim()) {
      throw new AdvisorSharingError(
        'INVALID_INPUT',
        'lenderId and advisorLabel must be non-empty strings.',
      );
    }

    if (!Number.isInteger(input.ttlSeconds) || input.ttlSeconds < MIN_TTL_SECONDS || input.ttlSeconds > MAX_TTL_SECONDS) {
      throw new AdvisorSharingError(
        'INVALID_TTL',
        `ttlSeconds must be an integer between ${MIN_TTL_SECONDS} and ${MAX_TTL_SECONDS}.`,
      );
    }

    if (input.maxViews !== undefined && (!Number.isInteger(input.maxViews) || input.maxViews <= 0)) {
      throw new AdvisorSharingError('INVALID_MAX_VIEWS', 'maxViews must be a positive integer.');
    }

    if (input.scopes.length === 0) {
      throw new AdvisorSharingError('EMPTY_SCOPES', 'At least one read-only scope is required.');
    }

    const validatedScopes: AdvisorReadScope[] = [];
    for (const scope of input.scopes) {
      if (!ALLOWED_SCOPES.has(scope as AdvisorReadScope)) {
        throw new AdvisorSharingError(
          'FORBIDDEN_CAPABILITY',
          `Scope "${scope}" is prohibited; advisor share links are strictly read-only and never grant signing or write capabilities.`,
        );
      }
      if (!validatedScopes.includes(scope as AdvisorReadScope)) {
        validatedScopes.push(scope as AdvisorReadScope);
      }
    }

    const nowMs = parseIsoMs(input.nowIso, 'nowIso');
    const expiresAtIso = new Date(nowMs + input.ttlSeconds * 1000).toISOString();
    const shareToken = `adv_${crypto.randomBytes(32).toString('base64url')}`;
    const tokenHash = hashShareToken(shareToken);
    const grantId = `advg_${crypto.randomBytes(12).toString('hex')}`;

    const allowedPoolIds =
      input.allowedPoolIds !== undefined
        ? Array.from(new Set(input.allowedPoolIds.map((p) => p.trim()).filter((p) => p.length > 0)))
        : undefined;

    if (input.allowedPoolIds !== undefined && (allowedPoolIds === undefined || allowedPoolIds.length === 0)) {
      throw new AdvisorSharingError(
        'INVALID_POOL_SCOPE',
        'allowedPoolIds, when specified, must contain at least one non-empty poolId.',
      );
    }

    const grant: AdvisorShareGrant = {
      grantId,
      lenderId: input.lenderId,
      advisorLabel: input.advisorLabel.trim(),
      tokenHash,
      scopes: validatedScopes,
      ...(allowedPoolIds !== undefined ? { allowedPoolIds } : {}),
      readOnly: true,
      signingEnabled: false,
      createdAtIso: input.nowIso,
      expiresAtIso,
      ...(input.maxViews !== undefined ? { maxViews: input.maxViews } : {}),
      viewCount: 0,
    };

    this.grantsById.set(grantId, grant);
    this.grantIdByTokenHash.set(tokenHash, grantId);
    this.appendAudit(grantId, 'CREATED', input.nowIso, `Granted read-only scopes: ${validatedScopes.join(', ')}`);

    return { grant, shareToken };
  }

  public getGrantStatus(grantId: string, nowIso: string): AdvisorShareStatus {
    const grant = this.grantsById.get(grantId);
    if (!grant) {
      throw new AdvisorSharingError('GRANT_NOT_FOUND', `Advisor share grant ${grantId} was not found.`);
    }
    return this.computeStatus(grant, nowIso);
  }

  public revokeShareGrant(grantId: string, lenderId: string, nowIso: string): AdvisorShareGrant {
    parseIsoMs(nowIso, 'nowIso');
    const grant = this.grantsById.get(grantId);
    if (!grant) {
      throw new AdvisorSharingError('GRANT_NOT_FOUND', `Advisor share grant ${grantId} was not found.`);
    }
    if (grant.lenderId !== lenderId) {
      throw new AdvisorSharingError(
        'FORBIDDEN_REVOKE',
        'Only the owning lender may revoke an advisor share grant.',
      );
    }
    if (grant.revokedAtIso !== undefined) {
      return grant;
    }

    const revoked: AdvisorShareGrant = {
      ...grant,
      revokedAtIso: nowIso,
    };
    this.grantsById.set(grantId, revoked);
    this.appendAudit(grantId, 'REVOKED', nowIso, 'Share grant revoked by owning lender.');
    return revoked;
  }

  public resolveSharedPortfolio(
    shareToken: string,
    portfolioSource: RawLenderPortfolioSource,
    nowIso: string,
    requestedAction: 'READ' | 'SIGN' | 'WITHDRAW' | 'DEPOSIT' = 'READ',
  ): AdvisorSharedPortfolioView {
    const tokenHash = hashShareToken(shareToken);
    const grantId = this.grantIdByTokenHash.get(tokenHash);
    if (!grantId) {
      throw new AdvisorSharingError('INVALID_SHARE_TOKEN', 'Advisor share link is invalid.');
    }

    const grant = this.grantsById.get(grantId);
    if (!grant) {
      throw new AdvisorSharingError('INVALID_SHARE_TOKEN', 'Advisor share link is invalid.');
    }

    if (requestedAction !== 'READ') {
      this.appendAudit(
        grantId,
        'WRITE_BLOCKED',
        nowIso,
        `Blocked non-read action "${requestedAction}" on read-only advisor link.`,
      );
      throw new AdvisorSharingError(
        'READ_ONLY_VIOLATION',
        `Action "${requestedAction}" is forbidden; advisor share links are strictly read-only.`,
      );
    }

    const status = this.computeStatus(grant, nowIso);
    if (status !== 'ACTIVE') {
      this.appendAudit(grantId, 'ACCESS_DENIED', nowIso, `Rejected access while grant status is ${status}.`);
      throw new AdvisorSharingError('GRANT_NOT_ACTIVE', `Advisor share link is ${status}.`);
    }

    if (portfolioSource.lenderId !== grant.lenderId) {
      this.appendAudit(grantId, 'ACCESS_DENIED', nowIso, 'Portfolio source lenderId mismatch.');
      throw new AdvisorSharingError(
        'LENDER_SCOPE_MISMATCH',
        'Portfolio source does not match the grant owning lender.',
      );
    }

    const updatedGrant: AdvisorShareGrant = {
      ...grant,
      viewCount: grant.viewCount + 1,
    };
    this.grantsById.set(grantId, updatedGrant);
    this.appendAudit(grantId, 'VIEWED', nowIso, `Read-only view #${updatedGrant.viewCount}.`);

    const allowedPoolSet = grant.allowedPoolIds ? new Set(grant.allowedPoolIds) : undefined;
    const scopedPositions = portfolioSource.positions.filter(
      (pos) => allowedPoolSet === undefined || allowedPoolSet.has(pos.poolId),
    );

    let totalPrincipalStroops = 0n;
    let totalAccruedYieldStroops = 0n;
    const includeRisk = grant.scopes.includes('READ_RISK_METRICS');
    const includePositions = grant.scopes.includes('READ_POOL_POSITIONS');

    const redactedPositions: RedactedAdvisorPosition[] = [];
    for (const pos of scopedPositions) {
      totalPrincipalStroops += pos.principalStroops;
      totalAccruedYieldStroops += pos.accruedYieldStroops;

      if (includePositions) {
        const netValueStroops = pos.principalStroops + pos.accruedYieldStroops - pos.unrealizedFeeStroops;
        redactedPositions.push({
          poolId: pos.poolId,
          assetCode: pos.assetCode.toUpperCase(),
          principalStroops: pos.principalStroops,
          accruedYieldStroops: pos.accruedYieldStroops,
          netValueStroops,
          ...(includeRisk ? { riskTier: pos.riskTier } : {}),
          ...(pos.lockupEndsAtIso !== undefined ? { lockupEndsAtIso: pos.lockupEndsAtIso } : {}),
        });
      }
    }

    return {
      grantId: grant.grantId,
      advisorLabel: grant.advisorLabel,
      asOfIso: portfolioSource.asOfIso,
      readOnly: true,
      signingEnabled: false,
      scopes: grant.scopes,
      totalPrincipalStroops,
      totalAccruedYieldStroops,
      positionCount: scopedPositions.length,
      ...(includePositions ? { positions: redactedPositions } : {}),
      redactedFieldCategories: [
        'SIGNING_CAPABILITIES_AND_KEYS',
        'ACCOUNT_CREDENTIALS_AND_SESSION_TOKENS',
        'LENDER_CONTACT_PII',
        'BORROWER_PII_AND_LOAN_IDENTITIES',
      ],
    };
  }

  public listAuditTrail(grantId: string, lenderId: string): readonly AdvisorShareAuditEntry[] {
    const grant = this.grantsById.get(grantId);
    if (!grant) {
      throw new AdvisorSharingError('GRANT_NOT_FOUND', `Advisor share grant ${grantId} was not found.`);
    }
    if (grant.lenderId !== lenderId) {
      throw new AdvisorSharingError(
        'FORBIDDEN_AUDIT_ACCESS',
        'Only the owning lender may inspect advisor share audit logs.',
      );
    }
    return [...(this.auditLog.get(grantId) ?? [])];
  }

  private computeStatus(grant: AdvisorShareGrant, nowIso: string): AdvisorShareStatus {
    if (grant.revokedAtIso !== undefined) {
      return 'REVOKED';
    }
    const nowMs = parseIsoMs(nowIso, 'nowIso');
    const expMs = parseIsoMs(grant.expiresAtIso, 'expiresAtIso');
    if (nowMs >= expMs) {
      return 'EXPIRED';
    }
    if (grant.maxViews !== undefined && grant.viewCount >= grant.maxViews) {
      return 'VIEW_LIMIT_REACHED';
    }
    return 'ACTIVE';
  }

  private appendAudit(
    grantId: string,
    eventType: AdvisorShareAuditEntry['eventType'],
    occurredAtIso: string,
    detail: string,
  ): void {
    const entries = this.auditLog.get(grantId) ?? [];
    entries.push({
      eventId: `advaud_${crypto.randomBytes(10).toString('hex')}`,
      grantId,
      eventType,
      occurredAtIso,
      detail,
    });
    this.auditLog.set(grantId, entries);
  }
}
