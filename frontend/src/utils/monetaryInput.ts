/**
 * Locale-aware monetary input normalization.
 * Converts locale-formatted user input (e.g. "1.234,50" in de-DE or "1,234.50" in en-US)
 * into a canonical ASCII decimal string without altering its numeric value.
 */

export function getLocaleSeparators(locale: string = 'en-US'): { group: string; decimal: string } {
  const parts = new Intl.NumberFormat(locale).formatToParts(12345.6);
  const group = parts.find((p) => p.type === 'group')?.value ?? ',';
  const decimal = parts.find((p) => p.type === 'decimal')?.value ?? '.';
  return { group, decimal };
}

export function normalizeMonetaryInput(
  rawInput: string,
  locale: string = 'en-US',
): { ok: true; canonical: string; numericValue: number } | { ok: false; error: string } {
  const trimmed = rawInput.trim().replace(/[\u00a0\u202f\s]/g, '');
  if (!trimmed) {
    return { ok: false, error: 'Amount is required' };
  }

  const { group, decimal } = getLocaleSeparators(locale);
  let normalized = trimmed;
  if (group && group !== decimal) {
    normalized = normalized.split(group).join('');
  }
  if (decimal !== '.') {
    normalized = normalized.split(decimal).join('.');
  }

  if (!/^\d+(\.\d+)?$/.test(normalized)) {
    return { ok: false, error: 'Enter a valid non-negative monetary amount' };
  }

  const numericValue = Number(normalized);
  if (!Number.isFinite(numericValue)) {
    return { ok: false, error: 'Amount is out of range' };
  }

  return { ok: true, canonical: normalized, numericValue };
}
