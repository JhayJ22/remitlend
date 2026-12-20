import { createHash } from 'node:crypto';

export interface PoolRiskDisclosure {
  poolId: string;
  version: number;
  materialChange: boolean;
  publishedAtIso: string;
  risks: {
    asset: string;
    liquidity: string;
    oracle: string;
    smartContract: string;
  };
  digest: string;
}

export interface LenderRiskAcknowledgement {
  lenderAddress: string;
  poolId: string;
  acknowledgedVersion: number;
  acknowledgedDigest: string;
  acknowledgedAtIso: string;
}

export class LenderRiskAcknowledgementService {
  private readonly disclosures = new Map<string, PoolRiskDisclosure[]>();
  private readonly acknowledgements = new Map<string, LenderRiskAcknowledgement>();

  publishDisclosure(params: {
    poolId: string;
    materialChange: boolean;
    publishedAtIso: string;
    risks: PoolRiskDisclosure['risks'];
  }): PoolRiskDisclosure {
    if (
      !params.risks.asset.trim() ||
      !params.risks.liquidity.trim() ||
      !params.risks.oracle.trim() ||
      !params.risks.smartContract.trim()
    ) {
      throw new Error('ALL_FOUR_RISK_DISCLOSURES_REQUIRED');
    }
    const history = this.disclosures.get(params.poolId) ?? [];
    const version = history.length + 1;
    const digest = createHash('sha256')
      .update(JSON.stringify({ poolId: params.poolId, version, risks: params.risks }))
      .digest('hex');
    const disclosure: PoolRiskDisclosure = {
      poolId: params.poolId,
      version,
      materialChange: version === 1 ? true : params.materialChange,
      publishedAtIso: params.publishedAtIso,
      risks: { ...params.risks },
      digest,
    };
    history.push(disclosure);
    this.disclosures.set(params.poolId, history);
    return disclosure;
  }

  getLatestDisclosure(poolId: string): PoolRiskDisclosure | undefined {
    const history = this.disclosures.get(poolId);
    if (!history || history.length === 0) return undefined;
    return history[history.length - 1];
  }

  getRequiredMaterialVersion(poolId: string): number {
    const history = this.disclosures.get(poolId);
    if (!history || history.length === 0) {
      throw new Error('POOL_DISCLOSURE_NOT_FOUND');
    }
    let required = 1;
    for (const d of history) {
      if (d.materialChange) required = d.version;
    }
    return required;
  }

  recordAcknowledgement(params: {
    lenderAddress: string;
    poolId: string;
    version: number;
    digest: string;
    acknowledgedAtIso: string;
  }): LenderRiskAcknowledgement {
    const history = this.disclosures.get(params.poolId) ?? [];
    const target = history.find((d) => d.version === params.version);
    if (!target || target.digest !== params.digest) {
      throw new Error('STALE_OR_INVALID_DISCLOSURE_VERSION');
    }
    const ack: LenderRiskAcknowledgement = {
      lenderAddress: params.lenderAddress,
      poolId: params.poolId,
      acknowledgedVersion: target.version,
      acknowledgedDigest: target.digest,
      acknowledgedAtIso: params.acknowledgedAtIso,
    };
    this.acknowledgements.set(`${params.lenderAddress}:${params.poolId}`, ack);
    return { ...ack };
  }

  hasValidAcknowledgement(lenderAddress: string, poolId: string): boolean {
    const required = this.getRequiredMaterialVersion(poolId);
    const ack = this.acknowledgements.get(`${lenderAddress}:${poolId}`);
    return Boolean(ack && ack.acknowledgedVersion >= required);
  }

  requireValidAcknowledgement(lenderAddress: string, poolId: string): LenderRiskAcknowledgement {
    const required = this.getRequiredMaterialVersion(poolId);
    const ack = this.acknowledgements.get(`${lenderAddress}:${poolId}`);
    if (!ack) {
      throw new Error('RISK_ACKNOWLEDGEMENT_REQUIRED');
    }
    if (ack.acknowledgedVersion < required) {
      throw new Error('RENEWED_RISK_CONSENT_REQUIRED');
    }
    return { ...ack };
  }
}
