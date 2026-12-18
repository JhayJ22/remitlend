export type SupportedLocale = 'en' | 'es' | 'fr' | 'pt' | 'sw';

export type ScoreReasonCode =
  | 'ON_TIME_REPAYMENT'
  | 'REMITTANCE_CONSISTENCY'
  | 'FEATURE_UNAVAILABLE_NEUTRAL'
  | 'FEATURE_STALE_DAMPED'
  | 'FEATURE_PARTIALLY_VERIFIED_CAPPED'
  | 'FEATURE_UNVERIFIED_EXCLUDED'
  | 'POLICY_THRESHOLD_NOT_MET'
  | 'MANUAL_OVERRIDE_ACTIVE';

export interface LocalizedReason {
  code: ScoreReasonCode;
  locale: SupportedLocale;
  fallbackUsed: boolean;
  label: string;
}

const CATALOG: Record<SupportedLocale, Partial<Record<ScoreReasonCode, string>>> = {
  en: {
    ON_TIME_REPAYMENT: 'Consistent on-time loan repayments',
    REMITTANCE_CONSISTENCY: 'Steady verified remittance inflow',
    FEATURE_UNAVAILABLE_NEUTRAL: 'Data source unavailable; treated neutrally without penalty',
    FEATURE_STALE_DAMPED: 'Stale input signal; weight reduced pending refresh',
    FEATURE_PARTIALLY_VERIFIED_CAPPED: 'Partially verified signal; positive impact capped',
    FEATURE_UNVERIFIED_EXCLUDED: 'Unverified input excluded from scoring',
    POLICY_THRESHOLD_NOT_MET: 'Score below policy eligibility threshold',
    MANUAL_OVERRIDE_ACTIVE: 'Time-bounded reviewed override applied',
  },
  es: {
    ON_TIME_REPAYMENT: 'Pagos de préstamo puntuales y constantes',
    REMITTANCE_CONSISTENCY: 'Flujo constante de remesas verificadas',
    FEATURE_UNAVAILABLE_NEUTRAL: 'Fuente no disponible; tratada de forma neutral sin penalización',
    FEATURE_STALE_DAMPED: 'Señal desactualizada; ponderación reducida hasta actualizar',
    FEATURE_PARTIALLY_VERIFIED_CAPPED: 'Señal parcialmente verificada; impacto positivo limitado',
    FEATURE_UNVERIFIED_EXCLUDED: 'Entrada no verificada excluida del puntaje',
    POLICY_THRESHOLD_NOT_MET: 'Puntaje por debajo del umbral de elegibilidad',
    MANUAL_OVERRIDE_ACTIVE: 'Ajuste revisado con vigencia temporal aplicado',
  },
  fr: {
    ON_TIME_REPAYMENT: 'Remboursements ponctuels réguliers',
    REMITTANCE_CONSISTENCY: 'Flux régulier de transferts vérifiés',
    FEATURE_UNAVAILABLE_NEUTRAL: 'Source indisponible ; traitée de manière neutre sans pénalité',
    FEATURE_STALE_DAMPED: 'Donnée ancienne ; pondération réduite en attente d’actualisation',
    FEATURE_PARTIALLY_VERIFIED_CAPPED: 'Signal partiellement vérifié ; impact positif plafonné',
    FEATURE_UNVERIFIED_EXCLUDED: 'Donnée non vérifiée exclue du score',
    POLICY_THRESHOLD_NOT_MET: 'Score inférieur au seuil d’éligibilité',
    MANUAL_OVERRIDE_ACTIVE: 'Dérogation révisée temporaire appliquée',
  },
  pt: {
    ON_TIME_REPAYMENT: 'Pagamentos pontuais consistentes',
    REMITTANCE_CONSISTENCY: 'Fluxo constante de remessas verificadas',
    FEATURE_UNAVAILABLE_NEUTRAL: 'Fonte indisponível; tratada de forma neutra sem penalidade',
    FEATURE_STALE_DAMPED: 'Dado desatualizado; peso reduzido até atualização',
    FEATURE_PARTIALLY_VERIFIED_CAPPED: 'Sinal parcialmente verificado; impacto positivo limitado',
    FEATURE_UNVERIFIED_EXCLUDED: 'Entrada não verificada excluída da pontuação',
    POLICY_THRESHOLD_NOT_MET: 'Pontuação abaixo do limite de elegibilidade',
    MANUAL_OVERRIDE_ACTIVE: 'Ajuste revisado temporário aplicado',
  },
  sw: {
    ON_TIME_REPAYMENT: 'Malipo ya mkopo kwa wakati mara kwa mara',
    REMITTANCE_CONSISTENCY: 'Mtiririko thabiti wa fedha zilizothibitishwa',
    FEATURE_UNAVAILABLE_NEUTRAL: 'Chanzo hakipatikani; kimetendewa bila adhabu',
  },
};

function normalizeLocale(rawLocale?: string): SupportedLocale {
  if (!rawLocale) return 'en';
  const base = rawLocale.trim().toLowerCase().split(/[-_]/)[0] ?? 'en';
  if (base === 'en' || base === 'es' || base === 'fr' || base === 'pt' || base === 'sw') {
    return base;
  }
  return 'en';
}

export function localizeReasonCode(
  code: ScoreReasonCode,
  requestedLocale?: string,
): LocalizedReason {
  const normalized = normalizeLocale(requestedLocale);
  const direct = CATALOG[normalized][code];
  if (direct !== undefined) {
    return {
      code,
      locale: normalized,
      fallbackUsed: Boolean(
        requestedLocale &&
          requestedLocale.trim().toLowerCase().split(/[-_]/)[0] !== normalized,
      ),
      label: direct,
    };
  }
  const fallback = CATALOG.en[code] ?? code;
  return {
    code,
    locale: 'en',
    fallbackUsed: true,
    label: fallback,
  };
}

export function localizeReasonCodes(
  codes: ReadonlyArray<ScoreReasonCode>,
  requestedLocale?: string,
): LocalizedReason[] {
  return codes.map((code) => localizeReasonCode(code, requestedLocale));
}
