#!/usr/bin/env node
/**
 * CI guard: reject ad-hoc floating-point conversions on money/stroop values.
 *
 * All money in the backend must travel as integers (stroops) until the final
 * display layer, using `backend/src/money/decimal.ts` for parsing, rounding
 * and conversion. This script fails the build when controllers or services
 * reintroduce float conversions on money values.
 *
 * Rules:
 *   1. `parseFloat` / `Number.parseFloat` is rejected in backend controllers
 *      and services, except for the explicit non-money allowlist below.
 *   2. `Number(...)` on stroop/money identifiers is rejected.
 *   3. `Math.round/floor/ceil/abs/min/max/trunc/pow(...)` on stroop/money
 *      identifiers is rejected.
 *
 * The sanctioned `backend/src/money/` module and test files are excluded.
 * Legitimate non-money uses (credit scores, timings, config parsing) can be
 * allowlisted by file path, or a single line can end with
 * `// money-float-ok: <reason>`.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BACKEND_SRC = path.join(REPO_ROOT, 'backend', 'src');

/** Non-money parseFloat uses (credit scores, timings, config parsing). */
const PARSE_FLOAT_ALLOWLIST = new Set([
  'services/transferHistoryService.ts', // average_score is a credit score, not money
  'services/bayesianScoringService.ts', // avg_confidence is a probability, not money
  'services/retryStormAlertService.ts', // retry delay in milliseconds
  'services/capacityModel.ts', // environment/config numeric parsing
  'routes/scoreRoutes.ts', // minConfidence is a probability, not money
  'schemas/scoreSchemas.ts', // confidence default is a probability, not money
  'utils/pagination.ts', // pagination min/max parameters, not money
]);

const MONEY_IDENTIFIER =
  /(?:amountStroops|stroops?|principal|accrued[_-]?interest|total[_-]?(?:repaid|owed|deposits|outstanding)|share[_-]?(?:price|percent)|utilization|payout|remittance)/i;

const PARSE_FLOAT_PATTERN = /\b(?:Number\.)?parseFloat\s*\(/;
const NUMBER_CALL_PATTERN = /(?<![\w.$])Number\s*\(/;
const MATH_CALL_PATTERN = /\bMath\.(?:round|floor|ceil|abs|min|max|trunc|pow)\s*\(/;
const INLINE_ALLOW = /\/\/\s*money-float-ok\b/i;

function collectSourceFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'tests' || entry.name === 'money') {
        continue;
      }
      collectSourceFiles(full, out);
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith('.ts')) continue;
    if (entry.name.endsWith('.test.ts') || entry.name.endsWith('.spec.ts')) continue;
    out.push(full);
  }
  return out;
}

function isCommentLine(line) {
  const trimmed = line.trim();
  return trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*');
}

const violations = [];

for (const file of collectSourceFiles(BACKEND_SRC)) {
  const relative = path.relative(BACKEND_SRC, file).split(path.sep).join('/');
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);

  lines.forEach((line, index) => {
    if (isCommentLine(line) || INLINE_ALLOW.test(line)) return;

    const lineNumber = index + 1;
    const where = `${relative}:${lineNumber}`;
    const snippet = line.trim();

    if (
      PARSE_FLOAT_PATTERN.test(line) &&
      !PARSE_FLOAT_ALLOWLIST.has(relative)
    ) {
      violations.push({
        where,
        rule: 'parseFloat on money path',
        message: 'Use the bigint helpers in backend/src/money/decimal.ts instead of parseFloat.',
        snippet,
      });
      return;
    }

    if (MONEY_IDENTIFIER.test(line)) {
      if (NUMBER_CALL_PATTERN.test(line)) {
        violations.push({
          where,
          rule: 'Number() on stroop/money value',
          message: 'Keep money as bigint; use money/decimal.ts for display conversion.',
          snippet,
        });
        return;
      }
      if (MATH_CALL_PATTERN.test(line)) {
        violations.push({
          where,
          rule: 'Math.* on stroop/money value',
          message: 'Use money/decimal.ts (roundDiv / roundStroopsToCents) instead of Math.*.',
          snippet,
        });
      }
    }
  });
}

if (violations.length > 0) {
  console.error(
    `[money-float-check] Found ${violations.length} floating-point conversion(s) on money values:\n`,
  );
  for (const violation of violations) {
    console.error(`  ${violation.where} — ${violation.rule}`);
    console.error(`    ${violation.message}`);
    console.error(`    > ${violation.snippet}\n`);
  }
  process.exit(1);
}

console.log('[money-float-check] OK: no floating-point conversions on money values found.');
