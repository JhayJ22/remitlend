# Scoring Policy Safeguards, Reason Localization, Simulator & Cohort Validation (#701, #702, #704, #706)

- **Reason-code localization (`scoreReasonLocalizationService.ts`, #701)**: API payloads always carry stable, locale-independent `ScoreReasonCode` identifiers. Reviewed localized labels (`en`, `es`, `fr`, `pt`, `sw`) fall back to `en` without altering decision logic.
- **Freshness & verification safeguards (`scoreFeatureSafeguardService.ts`, #702)**:
  - `unavailable` -> `0` points (`FEATURE_UNAVAILABLE_NEUTRAL`, never penalized).
  - `unverified` -> `0` points (`FEATURE_UNVERIFIED_EXCLUDED`).
  - `stale` -> damped by integer `staleDampingBps / 10_000` (`FEATURE_STALE_DAMPED`).
  - `partially_verified` -> positive points capped at `partiallyVerifiedMaxPositivePoints` (`FEATURE_PARTIALLY_VERIFIED_CAPPED`).
- **Isolated policy simulator (`scoringPolicySimulatorService.ts`, #704)**: Runs strictly in non-production environments (`development`, `staging`, `sandbox`) over frozen historical snapshots, marks every record `isSimulation: true`, and has no write access to live eligibility or score tables.
- **Protected-cohort validation (`cohortPolicyValidationService.ts`, #706)**: Computes reproducible SHA-256-digested pre/post approval comparisons per approved cohort, enforces `minSampleSize`, suppresses small cells below `minPrivacyCellCount`, checks `minDisparateImpactRatioBps`, and requires explicit reviewer sign-off (`recordCohortValidationSignOff`) before `canActivateScoringPolicy` permits rollout.
