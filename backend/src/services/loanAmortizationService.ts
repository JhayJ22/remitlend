import {
  DEFAULT_MODE,
  fromStroopsNumber,
  numberToStroops,
  roundDiv,
  roundStroopsToCents,
} from '../money/decimal.js';

/** Seconds per closed ledger, used when deriving deadlines from ledger heights. */
export const LEDGER_CLOSE_SECONDS = 5;
/** Default loan term in ledgers when an approval event does not specify one (1 day). */
export const DEFAULT_TERM_LEDGERS = 17280;
/** Default annualised interest rate (basis points) when unspecified (12%). */
export const DEFAULT_INTEREST_RATE_BPS = 1200;

interface AmortizationPeriod {
  date: string;
  principalPortion: number;
  interestPortion: number;
  totalDue: number;
  runningBalance: number;
}

export interface AmortizationSchedule {
  principal: number;
  interestRateBps: number;
  termLedgers: number;
  totalInterest: number;
  totalDue: number;
  schedule: AmortizationPeriod[];
}

const addDays = (date: Date, days: number): Date => {
  const result = new Date(date);
  result.setUTCDate(result.getUTCDate() + days);
  return result;
};

/**
 * Resolve the effective interest rate for a loan record (#741).
 *
 * Returns `fixed_rate_bps` when it is non-zero (approved after the rate-snapshot
 * upgrade), otherwise falls back to `interest_rate_bps` (legacy / pre-upgrade
 * approved loans). Callers must NOT query the live pool config — the rate is
 * always read from the loan record so governance changes are non-retroactive.
 */
export function resolveEffectiveRateBps(loan: {
  fixedRateBps?: number;
  interestRateBps: number;
}): number {
  if (loan.fixedRateBps && loan.fixedRateBps > 0) {
    return loan.fixedRateBps;
  }
  return loan.interestRateBps;
}

/**
 * Build an amortization schedule for a loan given its principal, interest rate
 * (basis points) and term (ledgers). Pure function extracted from
 * loanController into this service (issue #41).
 *
 * IMPORTANT (#741): pass the rate from the loan record via `resolveEffectiveRateBps`,
 * never from the current pool configuration. Rate changes are non-retroactive.
 */
export const buildAmortizationSchedule = (
  principal: number,
  interestRateBps: number,
  termLedgers: number,
  startDate: Date,
): AmortizationSchedule => {
  // All money arithmetic is performed in exact integer stroops. Only the
  // returned schedule fields are converted to display numbers at the end.
  const principalStroops = numberToStroops(principal);
  const totalInterestStroops = roundDiv(
    principalStroops * BigInt(interestRateBps),
    10_000n,
    DEFAULT_MODE,
  );
  const totalDueStroops = principalStroops + totalInterestStroops;

  const LEDGER_DAY = 17280; // 1 day in ledgers
  const termDays = termLedgers / LEDGER_DAY;

  const periodCount = Math.max(1, Math.round(termDays / 30) || 1);
  const daysPerPeriod = termDays / periodCount;
  const periodCountStroops = BigInt(periodCount);

  const rawPrincipalPortionStroops = roundDiv(
    principalStroops,
    periodCountStroops,
    DEFAULT_MODE,
  );
  const rawInterestPortionStroops = roundDiv(
    totalInterestStroops,
    periodCountStroops,
    DEFAULT_MODE,
  );

  const schedule: AmortizationPeriod[] = [];

  let remainingPrincipal = principalStroops;
  let remainingInterest = totalInterestStroops;

  for (let i = 1; i <= periodCount; i++) {
    const isLast = i === periodCount;

    const principalPortionStroops = isLast
      ? roundStroopsToCents(remainingPrincipal)
      : roundStroopsToCents(rawPrincipalPortionStroops);

    const interestPortionStroops = isLast
      ? roundStroopsToCents(remainingInterest)
      : roundStroopsToCents(rawInterestPortionStroops);

    remainingPrincipal = roundStroopsToCents(remainingPrincipal - principalPortionStroops);
    remainingInterest = roundStroopsToCents(remainingInterest - interestPortionStroops);

    const dueDate = addDays(startDate, Math.round(daysPerPeriod * i));
    const runningBalanceStroops = remainingPrincipal > 0n ? remainingPrincipal : 0n;

    schedule.push({
      date: dueDate.toISOString(),
      principalPortion: fromStroopsNumber(principalPortionStroops),
      interestPortion: fromStroopsNumber(interestPortionStroops),
      totalDue: fromStroopsNumber(
        roundStroopsToCents(principalPortionStroops + interestPortionStroops),
      ),
      runningBalance: fromStroopsNumber(runningBalanceStroops),
    });
  }

  return {
    principal: fromStroopsNumber(roundStroopsToCents(principalStroops)),
    interestRateBps,
    termLedgers,
    totalInterest: fromStroopsNumber(roundStroopsToCents(totalInterestStroops)),
    totalDue: fromStroopsNumber(roundStroopsToCents(totalDueStroops)),
    schedule,
  };
};
