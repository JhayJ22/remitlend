export const OPERATION_ID_HEADER = 'X-Operation-Id';
const OP_ID_RE = /^[a-z0-9_-]{8,64}$/i;

export function createOperationId(prefix: string = 'op'): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now().toString(36)}-${rand}`;
}

export function isValidOperationId(value: string | null | undefined): boolean {
  return typeof value === 'string' && OP_ID_RE.test(value.trim());
}
