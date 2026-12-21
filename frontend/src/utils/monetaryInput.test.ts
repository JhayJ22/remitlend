import { describe, expect, it } from 'vitest';
import { normalizeMonetaryInput } from './monetaryInput';

describe('normalizeMonetaryInput', () => {
  it('normalizes en-US and de-DE inputs without changing value', () => {
    expect(normalizeMonetaryInput('1,234.50', 'en-US')).toEqual({
      ok: true,
      canonical: '1234.50',
      numericValue: 1234.5,
    });

    expect(normalizeMonetaryInput('1.234,50', 'de-DE')).toEqual({
      ok: true,
      canonical: '1234.50',
      numericValue: 1234.5,
    });
  });

  it('rejects empty or non-numeric strings', () => {
    expect(normalizeMonetaryInput('', 'en-US').ok).toBe(false);
    expect(normalizeMonetaryInput('abc', 'en-US').ok).toBe(false);
    expect(normalizeMonetaryInput('-10', 'en-US').ok).toBe(false);
  });
});
