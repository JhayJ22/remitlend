import { describe, expect, it } from 'vitest';
import { createOperationId, isValidOperationId } from './operationId';

describe('operationId', () => {
  it('generates valid operation IDs', () => {
    const id = createOperationId('loan');
    expect(isValidOperationId(id)).toBe(true);
    expect(isValidOperationId('bad id!')).toBe(false);
  });
});
