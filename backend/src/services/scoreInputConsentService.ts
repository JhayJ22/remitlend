export type ScoreSourceCategory =
  | 'onchain_repayment'
  | 'remittance_history'
  | 'open_banking_cashflow'
  | 'external_credit_bureau';

export type ScoreUsePurpose =
  | 'loan_underwriting'
  | 'credit_limit_review'
  | 'score_explanation';

export interface ScoreConsentRecord {
  consentId: string;
  borrowerId: string;
  sourceCategory: ScoreSourceCategory;
  purpose: ScoreUsePurpose;
  grantedAtIso: string;
  revokedAtIso?: string;
  revocationReason?: string;
}

export class ScoreInputConsentService {
  private readonly consents = new Map<string, ScoreConsentRecord[]>();

  grantConsent(params: {
    consentId: string;
    borrowerId: string;
    sourceCategory: ScoreSourceCategory;
    purpose: ScoreUsePurpose;
    grantedAtIso: string;
  }): ScoreConsentRecord {
    if (!params.consentId.trim() || !params.borrowerId.trim()) {
      throw new Error('INVALID_CONSENT_PARAMETERS');
    }
    const list = this.consents.get(params.borrowerId) ?? [];
    if (list.some((c) => c.consentId === params.consentId)) {
      throw new Error('CONSENT_ID_ALREADY_EXISTS');
    }
    const record: ScoreConsentRecord = {
      consentId: params.consentId,
      borrowerId: params.borrowerId,
      sourceCategory: params.sourceCategory,
      purpose: params.purpose,
      grantedAtIso: params.grantedAtIso,
    };
    list.push(record);
    this.consents.set(params.borrowerId, list);
    return { ...record };
  }

  revokeConsent(params: {
    borrowerId: string;
    consentId: string;
    revokedAtIso: string;
    reason: string;
  }): ScoreConsentRecord {
    const list = this.consents.get(params.borrowerId) ?? [];
    const target = list.find((c) => c.consentId === params.consentId);
    if (!target) {
      throw new Error('CONSENT_NOT_FOUND');
    }
    if (target.revokedAtIso !== undefined) {
      return { ...target };
    }
    target.revokedAtIso = params.revokedAtIso;
    target.revocationReason = params.reason;
    return { ...target };
  }

  assertPurposeBoundConsent(
    borrowerId: string,
    sourceCategory: ScoreSourceCategory,
    purpose: ScoreUsePurpose,
  ): ScoreConsentRecord {
    const list = this.consents.get(borrowerId) ?? [];
    const matching = list.filter(
      (c) => c.sourceCategory === sourceCategory && c.purpose === purpose,
    );
    const active = matching.find((c) => c.revokedAtIso === undefined);
    if (active) {
      return { ...active };
    }
    if (matching.length > 0) {
      throw new Error(`CONSENT_REVOKED:${sourceCategory}:${purpose}`);
    }
    throw new Error(`CONSENT_NOT_GRANTED:${sourceCategory}:${purpose}`);
  }

  getConsentHistory(borrowerId: string): ScoreConsentRecord[] {
    return (this.consents.get(borrowerId) ?? []).map((c) => ({ ...c }));
  }
}
