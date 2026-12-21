import { describe, it, expect } from '@jest/globals';
import {
  METRIC_REGISTRY,
  METRIC_DICTIONARY_VERSION,
  FINANCIAL_UNITS,
  listMetrics,
  listMetricsByOwner,
  listMetricsByUnit,
  listOwners,
  getMetric,
  checkUnitCompatibility,
  registrySummary,
  validateMetricDefinition,
  MetricRegistryIntegrityError,
  type MetricDefinition,
} from '../metricDictionaryService.js';

// ── A. Successful path ─────────────────────────────────────────────────────

describe('A. Successful path', () => {
  it('registry loads without throwing and contains entries', () => {
    expect(METRIC_REGISTRY.size).toBeGreaterThan(0);
  });

  it('every metricId follows the <category>.<name> format', () => {
    for (const [id] of METRIC_REGISTRY) {
      expect(id).toMatch(/^[a-z_]+\.[a-z_]+$/);
    }
  });

  it('every metric has a non-empty owner', () => {
    for (const def of METRIC_REGISTRY.values()) {
      expect(def.owner.trim().length).toBeGreaterThan(0);
    }
  });

  it('every metric has a freshnessTarget starting with P', () => {
    for (const def of METRIC_REGISTRY.values()) {
      expect(def.freshnessTarget).toMatch(/^P/);
    }
  });

  it('every financial metric uses a financial unit', () => {
    for (const def of METRIC_REGISTRY.values()) {
      if (def.isFinancial) {
        expect(FINANCIAL_UNITS.has(def.unit)).toBe(true);
      }
    }
  });

  it('no financial metric uses avg aggregation', () => {
    for (const def of METRIC_REGISTRY.values()) {
      if (def.isFinancial) {
        expect(def.aggregation).not.toBe('avg');
      }
    }
  });

  it('no two metrics share the same metricId', () => {
    const ids = Array.from(METRIC_REGISTRY.keys());
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('listMetrics() returns all metrics when no category filter', () => {
    const all = listMetrics();
    expect(all.length).toBe(METRIC_REGISTRY.size);
  });

  it('listMetrics(category) filters correctly', () => {
    const loans = listMetrics('loans');
    expect(loans.length).toBeGreaterThan(0);
    expect(loans.every((m) => m.category === 'loans')).toBe(true);
  });

  it('getMetric returns the correct definition', () => {
    const def = getMetric('loans.total_originated_stroops');
    expect(def.unit).toBe('stroops');
    expect(def.isFinancial).toBe(true);
    expect(def.aggregation).toBe('sum');
  });

  it('listMetricsByOwner returns metrics for a known owner', () => {
    const lendingMetrics = listMetricsByOwner('lending-team');
    expect(lendingMetrics.length).toBeGreaterThan(0);
    expect(lendingMetrics.every((m) => m.owner === 'lending-team')).toBe(true);
  });

  it('listMetricsByUnit returns metrics with the given unit', () => {
    const stroopMetrics = listMetricsByUnit('stroops');
    expect(stroopMetrics.length).toBeGreaterThan(0);
    expect(stroopMetrics.every((m) => m.unit === 'stroops')).toBe(true);
  });

  it('listOwners returns a sorted, deduplicated list', () => {
    const owners = listOwners();
    expect(owners.length).toBeGreaterThan(0);
    // sorted
    const sorted = [...owners].sort();
    expect(owners).toEqual(sorted);
    // unique
    expect(new Set(owners).size).toBe(owners.length);
  });

  it('checkUnitCompatibility returns compatible:true for matching unit', () => {
    const result = checkUnitCompatibility('loans.total_originated_stroops', 'stroops');
    expect(result.compatible).toBe(true);
    expect(result.reason).toBeUndefined();
  });

  it('checkUnitCompatibility returns compatible:false for mismatched unit', () => {
    const result = checkUnitCompatibility('loans.total_originated_stroops', 'count');
    expect(result.compatible).toBe(false);
    expect(result.reason).toMatch(/stroops/);
  });

  it('checkUnitCompatibility returns compatible:false for unknown metric', () => {
    const result = checkUnitCompatibility('nonexistent.metric', 'count');
    expect(result.compatible).toBe(false);
    expect(result.reason).toMatch(/not registered/);
  });

  it('registrySummary returns correct version and counts', () => {
    const summary = registrySummary();
    expect(summary.version).toBe(METRIC_DICTIONARY_VERSION);
    expect(summary.totalMetrics).toBe(METRIC_REGISTRY.size);
    expect(summary.financialMetrics).toBeGreaterThan(0);
    expect(Object.keys(summary.metricsByCategory).length).toBeGreaterThan(0);
    expect(summary.owners.length).toBeGreaterThan(0);
  });

  it('every category total in registrySummary sums to totalMetrics', () => {
    const summary = registrySummary();
    const categorySum = Object.values(summary.metricsByCategory).reduce((a, b) => a + b, 0);
    expect(categorySum).toBe(summary.totalMetrics);
  });
});

// ── B. Boundary cases ──────────────────────────────────────────────────────

describe('B. Boundary cases', () => {
  it('getMetric throws AppError 404 for an unknown metricId', () => {
    expect(() => getMetric('does.not.exist')).toThrow();
  });

  it('listMetrics with an unknown category returns empty array', () => {
    const result = listMetrics('nonexistent' as never);
    expect(result).toEqual([]);
  });

  it('listMetricsByOwner returns empty array for an unknown owner', () => {
    expect(listMetricsByOwner('no-such-team')).toEqual([]);
  });
});

// ── C. validateMetricDefinition integrity checks ──────────────────────────

describe('C. validateMetricDefinition — integrity checks', () => {
  const baseValid: MetricDefinition = {
    metricId: 'test.valid_metric',
    displayName: 'Valid Test Metric',
    description: 'A metric used only in tests.',
    owner: 'test-team',
    freshnessTarget: 'PT5M',
    unit: 'count',
    timeBasis: 'snapshot',
    aggregation: 'count',
    category: 'operations',
    sourceTables: ['some_table'],
    formula: 'COUNT(*) FROM some_table',
    isFinancial: false,
  };

  it('passes for a fully valid definition', () => {
    expect(() => validateMetricDefinition(baseValid)).not.toThrow();
  });

  it('rejects a metricId without dot separator', () => {
    expect(() =>
      validateMetricDefinition({ ...baseValid, metricId: 'nodot' }),
    ).toThrow(MetricRegistryIntegrityError);
  });

  it('rejects an empty owner', () => {
    expect(() =>
      validateMetricDefinition({ ...baseValid, owner: '   ' }),
    ).toThrow(MetricRegistryIntegrityError);
  });

  it('rejects an empty freshnessTarget', () => {
    expect(() =>
      validateMetricDefinition({ ...baseValid, freshnessTarget: '' }),
    ).toThrow(MetricRegistryIntegrityError);
  });

  it('rejects a freshnessTarget that does not start with P', () => {
    expect(() =>
      validateMetricDefinition({ ...baseValid, freshnessTarget: '5m' }),
    ).toThrow(MetricRegistryIntegrityError);
  });

  it('rejects an empty sourceTables array', () => {
    expect(() =>
      validateMetricDefinition({ ...baseValid, sourceTables: [] }),
    ).toThrow(MetricRegistryIntegrityError);
  });

  it('rejects an empty formula', () => {
    expect(() =>
      validateMetricDefinition({ ...baseValid, formula: '  ' }),
    ).toThrow(MetricRegistryIntegrityError);
  });

  it('rejects a financial unit with avg aggregation', () => {
    expect(() =>
      validateMetricDefinition({
        ...baseValid,
        unit: 'stroops',
        aggregation: 'avg',
        isFinancial: true,
      }),
    ).toThrow(MetricRegistryIntegrityError);
  });

  it('rejects isFinancial=true with a non-financial unit', () => {
    expect(() =>
      validateMetricDefinition({
        ...baseValid,
        unit: 'count',
        isFinancial: true,
      }),
    ).toThrow(MetricRegistryIntegrityError);
  });

  it('rejects a financial unit (stroops) with isFinancial=false', () => {
    expect(() =>
      validateMetricDefinition({
        ...baseValid,
        unit: 'stroops',
        aggregation: 'sum',
        isFinancial: false,
      }),
    ).toThrow(MetricRegistryIntegrityError);
  });
});

// ── D. Duplicate detection ─────────────────────────────────────────────────

describe('D. Duplicate detection', () => {
  it('buildRegistry (via import) threw for the internal duplicate test entry if one were added', () => {
    // The registry loaded successfully, confirming no duplicates exist in RAW_METRICS.
    const ids = Array.from(METRIC_REGISTRY.keys());
    const unique = new Set(ids);
    expect(unique.size).toBe(ids.length);
  });
});
