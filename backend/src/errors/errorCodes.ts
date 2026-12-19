/**
 * Centralized error code definitions for API responses.
 *
 * Error codes are machine-readable identifiers that allow the frontend to:
 * - Map errors to i18n translations
 * - Programmatically handle specific error cases
 * - Display user-friendly error messages
 *
 * Format: CATEGORY_ERROR_NAME
 */

export enum ErrorCode {
  // Validation Errors (400)
  INVALID_AMOUNT = 'INVALID_AMOUNT',
  INVALID_PUBLIC_KEY = 'INVALID_PUBLIC_KEY',
  INVALID_SIGNATURE = 'INVALID_SIGNATURE',
  INVALID_CHALLENGE = 'INVALID_CHALLENGE',
  MISSING_FIELD = 'MISSING_FIELD',
  VALIDATION_ERROR = 'VALIDATION_ERROR',
  ASSET_NOT_SUPPORTED = 'ASSET_NOT_SUPPORTED',

  // Authentication Errors (401)
  UNAUTHORIZED = 'UNAUTHORIZED',
  TOKEN_EXPIRED = 'TOKEN_EXPIRED',
  TOKEN_INVALID = 'TOKEN_INVALID',
  CHALLENGE_EXPIRED = 'CHALLENGE_EXPIRED',
  CHALLENGE_REPLAYED = 'CHALLENGE_REPLAYED',

  // Authorization Errors (403)
  FORBIDDEN = 'FORBIDDEN',
  ACCESS_DENIED = 'ACCESS_DENIED',

  // Not Found Errors (404)
  NOT_FOUND = 'NOT_FOUND',
  LOAN_NOT_FOUND = 'LOAN_NOT_FOUND',
  USER_NOT_FOUND = 'USER_NOT_FOUND',
  POOL_NOT_FOUND = 'POOL_NOT_FOUND',

  // Conflict Errors (409)
  CONFLICT = 'CONFLICT',
  DUPLICATE_REQUEST = 'DUPLICATE_REQUEST',

  // Rate Limiting (429)
  RATE_LIMIT_EXCEEDED = 'RATE_LIMIT_EXCEEDED',

  // Server Errors (500)
  INTERNAL_ERROR = 'INTERNAL_ERROR',
  DATABASE_ERROR = 'DATABASE_ERROR',
  EXTERNAL_SERVICE_ERROR = 'EXTERNAL_SERVICE_ERROR',
  BLOCKCHAIN_ERROR = 'BLOCKCHAIN_ERROR',

  // Service Unavailable (503)
  SERVICE_UNAVAILABLE = 'SERVICE_UNAVAILABLE',

  // Specific Business Logic Errors
  BORROWER_MISMATCH = 'BORROWER_MISMATCH',
  INSUFFICIENT_BALANCE = 'INSUFFICIENT_BALANCE',
  LOAN_ALREADY_REPAID = 'LOAN_ALREADY_REPAID',
  LOAN_NOT_ACTIVE = 'LOAN_NOT_ACTIVE',
  INVALID_LOAN_ID = 'INVALID_LOAN_ID',
  INVALID_TX_XDR = 'INVALID_TX_XDR',

  // Operations Errors (alerts, incident bundles, clock skew)
  ALERT_OWNERSHIP_NOT_FOUND = 'ALERT_OWNERSHIP_NOT_FOUND',
  ALERT_SEVERITY_INVALID = 'ALERT_SEVERITY_INVALID',
  ALERT_DRILL_DUPLICATE = 'ALERT_DRILL_DUPLICATE',
  INCIDENT_BUNDLE_NOT_FOUND = 'INCIDENT_BUNDLE_NOT_FOUND',
  INCIDENT_BUNDLE_EXPIRED = 'INCIDENT_BUNDLE_EXPIRED',
  INCIDENT_BUNDLE_TOO_LARGE = 'INCIDENT_BUNDLE_TOO_LARGE',
  INCIDENT_BUNDLE_FORBIDDEN = 'INCIDENT_BUNDLE_FORBIDDEN',
  CLOCK_SKEW_EXCEEDED = 'CLOCK_SKEW_EXCEEDED',
  TIMESTAMP_STALE = 'TIMESTAMP_STALE',
  AUTHORITATIVE_TIME_UNAVAILABLE = 'AUTHORITATIVE_TIME_UNAVAILABLE',
  // Orphaned Transaction Reconciliation Errors (issue #858)
  TX_NOT_FOUND = 'TX_NOT_FOUND',
  TX_RESUBMIT_BLOCKED = 'TX_RESUBMIT_BLOCKED',
  TX_FINALITY_PENDING = 'TX_FINALITY_PENDING',
  TX_ORPHANED = 'TX_ORPHANED',
}

/**
 * Base URL for error code documentation. Each registry entry links to
 * `${ERROR_DOCS_BASE_URL}#${code}` so clients can deep-link to details.
 */
export const ERROR_DOCS_BASE_URL = 'https://docs.remitwise.app/errors';

/**
 * Error code metadata for documentation and frontend consumption.
 */
export interface ErrorCodeMetadata {
  code: ErrorCode;
  message: string;
  httpStatus: number;
  description: string;
  suggestedAction?: string;
  documentationUrl: string;
}

/**
 * Centralized error code registry with metadata.
 *
 * This is the single source of truth for error codes: HTTP status,
 * user-readable message template, and documentation URL all live here.
 */
export const ERROR_CODE_REGISTRY: Record<ErrorCode, ErrorCodeMetadata> = {
  // Validation Errors
  [ErrorCode.INVALID_AMOUNT]: {
    code: ErrorCode.INVALID_AMOUNT,
    message: 'Amount must be a positive number',
    httpStatus: 400,
    description: 'The provided amount is invalid or not a positive number',
    suggestedAction: 'Provide a valid positive number for the amount field',
    documentationUrl: `${ERROR_DOCS_BASE_URL}#INVALID_AMOUNT`,
  },
  [ErrorCode.ASSET_NOT_SUPPORTED]: {
    code: ErrorCode.ASSET_NOT_SUPPORTED,
    message: 'Asset not supported',
    httpStatus: 400,
    description: 'The requested token is not on the protocol asset allowlist',
    suggestedAction: 'Use an onboarded asset (see docs/ASSET_ONBOARDING.md)',
  },
  [ErrorCode.INVALID_PUBLIC_KEY]: {
    code: ErrorCode.INVALID_PUBLIC_KEY,
    message: 'Invalid Stellar public key',
    httpStatus: 400,
    description: 'The provided Stellar public key format is invalid',
    suggestedAction: "Provide a valid Stellar public key (starts with 'G')",
    documentationUrl: `${ERROR_DOCS_BASE_URL}#INVALID_PUBLIC_KEY`,
  },
  [ErrorCode.INVALID_SIGNATURE]: {
    code: ErrorCode.INVALID_SIGNATURE,
    message: 'Invalid signature',
    httpStatus: 400,
    description: 'The provided cryptographic signature is invalid',
    suggestedAction: 'Sign the challenge message with your wallet and retry',
    documentationUrl: `${ERROR_DOCS_BASE_URL}#INVALID_SIGNATURE`,
  },
  [ErrorCode.INVALID_CHALLENGE]: {
    code: ErrorCode.INVALID_CHALLENGE,
    message: 'Invalid challenge format',
    httpStatus: 400,
    description: 'The challenge message format is invalid',
    suggestedAction: 'Request a new challenge and retry',
    documentationUrl: `${ERROR_DOCS_BASE_URL}#INVALID_CHALLENGE`,
  },
  [ErrorCode.MISSING_FIELD]: {
    code: ErrorCode.MISSING_FIELD,
    message: 'Required field is missing',
    httpStatus: 400,
    description: 'A required field was not provided in the request',
    suggestedAction: 'Check the request body and include all required fields',
    documentationUrl: `${ERROR_DOCS_BASE_URL}#MISSING_FIELD`,
  },
  [ErrorCode.VALIDATION_ERROR]: {
    code: ErrorCode.VALIDATION_ERROR,
    message: 'Validation failed',
    httpStatus: 400,
    description: 'Request validation failed',
    suggestedAction: 'Review the validation errors and correct the input',
    documentationUrl: `${ERROR_DOCS_BASE_URL}#VALIDATION_ERROR`,
  },

  // Authentication Errors
  [ErrorCode.UNAUTHORIZED]: {
    code: ErrorCode.UNAUTHORIZED,
    message: 'Unauthorized',
    httpStatus: 401,
    description: 'Authentication is required to access this resource',
    suggestedAction: 'Provide valid authentication credentials',
    documentationUrl: `${ERROR_DOCS_BASE_URL}#UNAUTHORIZED`,
  },
  [ErrorCode.TOKEN_EXPIRED]: {
    code: ErrorCode.TOKEN_EXPIRED,
    message: 'Token has expired',
    httpStatus: 401,
    description: 'The JWT token has expired',
    suggestedAction: 'Log in again to obtain a new token',
    documentationUrl: `${ERROR_DOCS_BASE_URL}#TOKEN_EXPIRED`,
  },
  [ErrorCode.TOKEN_INVALID]: {
    code: ErrorCode.TOKEN_INVALID,
    message: 'Invalid token',
    httpStatus: 401,
    description: 'The JWT token is invalid or malformed',
    suggestedAction: 'Log in again to obtain a new token',
    documentationUrl: `${ERROR_DOCS_BASE_URL}#TOKEN_INVALID`,
  },
  [ErrorCode.CHALLENGE_EXPIRED]: {
    code: ErrorCode.CHALLENGE_EXPIRED,
    message: 'Challenge has expired',
    httpStatus: 401,
    description: 'The challenge message has expired (valid for 5 minutes)',
    suggestedAction: 'Request a new challenge and sign it',
    documentationUrl: `${ERROR_DOCS_BASE_URL}#CHALLENGE_EXPIRED`,
  },
  [ErrorCode.CHALLENGE_REPLAYED]: {
    code: ErrorCode.CHALLENGE_REPLAYED,
    message: 'Challenge is invalid or has already been used',
    httpStatus: 401,
    description: 'The challenge was not issued for this wallet or has already been consumed',
    suggestedAction: 'Request a new challenge and sign it',
    documentationUrl: `${ERROR_DOCS_BASE_URL}#CHALLENGE_REPLAYED`,
  },

  // Authorization Errors
  [ErrorCode.FORBIDDEN]: {
    code: ErrorCode.FORBIDDEN,
    message: 'Forbidden',
    httpStatus: 403,
    description: 'You do not have permission to access this resource',
    suggestedAction: 'Ensure you have the required permissions',
    documentationUrl: `${ERROR_DOCS_BASE_URL}#FORBIDDEN`,
  },
  [ErrorCode.ACCESS_DENIED]: {
    code: ErrorCode.ACCESS_DENIED,
    message: 'Access denied',
    httpStatus: 403,
    description: 'Access to this resource is denied',
    suggestedAction: 'Contact support if you believe this is an error',
    documentationUrl: `${ERROR_DOCS_BASE_URL}#ACCESS_DENIED`,
  },
  [ErrorCode.BORROWER_MISMATCH]: {
    code: ErrorCode.BORROWER_MISMATCH,
    message: 'Borrower public key must match your authenticated wallet',
    httpStatus: 403,
    description: 'The borrower public key does not match the authenticated user',
    suggestedAction: 'Ensure the borrower public key matches your wallet',
    documentationUrl: `${ERROR_DOCS_BASE_URL}#BORROWER_MISMATCH`,
  },

  // Not Found Errors
  [ErrorCode.NOT_FOUND]: {
    code: ErrorCode.NOT_FOUND,
    message: 'Resource not found',
    httpStatus: 404,
    description: 'The requested resource does not exist',
    suggestedAction: 'Verify the resource ID and try again',
    documentationUrl: `${ERROR_DOCS_BASE_URL}#NOT_FOUND`,
  },
  [ErrorCode.LOAN_NOT_FOUND]: {
    code: ErrorCode.LOAN_NOT_FOUND,
    message: 'Loan not found',
    httpStatus: 404,
    description: 'The specified loan does not exist',
    suggestedAction: 'Verify the loan ID and try again',
    documentationUrl: `${ERROR_DOCS_BASE_URL}#LOAN_NOT_FOUND`,
  },
  [ErrorCode.USER_NOT_FOUND]: {
    code: ErrorCode.USER_NOT_FOUND,
    message: 'User not found',
    httpStatus: 404,
    description: 'The specified user does not exist',
    suggestedAction: 'Verify the user ID and try again',
    documentationUrl: `${ERROR_DOCS_BASE_URL}#USER_NOT_FOUND`,
  },
  [ErrorCode.POOL_NOT_FOUND]: {
    code: ErrorCode.POOL_NOT_FOUND,
    message: 'Pool not found',
    httpStatus: 404,
    description: 'The specified pool does not exist',
    suggestedAction: 'Verify the pool address and try again',
    documentationUrl: `${ERROR_DOCS_BASE_URL}#POOL_NOT_FOUND`,
  },

  // Conflict Errors
  [ErrorCode.CONFLICT]: {
    code: ErrorCode.CONFLICT,
    message: 'Conflict',
    httpStatus: 409,
    description: 'The request conflicts with the current state of the resource',
    suggestedAction: 'Review the resource state and retry',
    documentationUrl: `${ERROR_DOCS_BASE_URL}#CONFLICT`,
  },
  [ErrorCode.DUPLICATE_REQUEST]: {
    code: ErrorCode.DUPLICATE_REQUEST,
    message: 'Duplicate request',
    httpStatus: 409,
    description: 'This request has already been processed',
    suggestedAction: 'Check if the operation was already completed',
    documentationUrl: `${ERROR_DOCS_BASE_URL}#DUPLICATE_REQUEST`,
  },

  // Rate Limiting
  [ErrorCode.RATE_LIMIT_EXCEEDED]: {
    code: ErrorCode.RATE_LIMIT_EXCEEDED,
    message: 'Rate limit exceeded',
    httpStatus: 429,
    description: 'Too many requests. Please try again later',
    suggestedAction: 'Wait before making another request',
    documentationUrl: `${ERROR_DOCS_BASE_URL}#RATE_LIMIT_EXCEEDED`,
  },

  // Server Errors
  [ErrorCode.INTERNAL_ERROR]: {
    code: ErrorCode.INTERNAL_ERROR,
    message: 'Internal server error',
    httpStatus: 500,
    description: 'An unexpected error occurred on the server',
    suggestedAction: 'Retry the request. If the problem persists, contact support',
    documentationUrl: `${ERROR_DOCS_BASE_URL}#INTERNAL_ERROR`,
  },
  [ErrorCode.DATABASE_ERROR]: {
    code: ErrorCode.DATABASE_ERROR,
    message: 'Database error',
    httpStatus: 500,
    description: 'A database operation failed',
    suggestedAction: 'Retry the request. If the problem persists, contact support',
    documentationUrl: `${ERROR_DOCS_BASE_URL}#DATABASE_ERROR`,
  },
  [ErrorCode.EXTERNAL_SERVICE_ERROR]: {
    code: ErrorCode.EXTERNAL_SERVICE_ERROR,
    message: 'External service error',
    httpStatus: 500,
    description: 'A downstream external service failed',
    suggestedAction: 'Retry the request later',
    documentationUrl: `${ERROR_DOCS_BASE_URL}#EXTERNAL_SERVICE_ERROR`,
  },
  [ErrorCode.BLOCKCHAIN_ERROR]: {
    code: ErrorCode.BLOCKCHAIN_ERROR,
    message: 'Blockchain error',
    httpStatus: 500,
    description: 'A Stellar blockchain operation failed',
    suggestedAction: 'Retry the request later',
    documentationUrl: `${ERROR_DOCS_BASE_URL}#BLOCKCHAIN_ERROR`,
  },

  // Service Unavailable
  [ErrorCode.SERVICE_UNAVAILABLE]: {
    code: ErrorCode.SERVICE_UNAVAILABLE,
    message: 'Service unavailable',
    httpStatus: 503,
    description: 'The service is temporarily unavailable',
    suggestedAction: 'Retry the request later',
    documentationUrl: `${ERROR_DOCS_BASE_URL}#SERVICE_UNAVAILABLE`,
  },

  // Business Logic Errors
  [ErrorCode.INSUFFICIENT_BALANCE]: {
    code: ErrorCode.INSUFFICIENT_BALANCE,
    message: 'Insufficient balance',
    httpStatus: 400,
    description: 'The account does not have enough balance for this operation',
    suggestedAction: 'Fund the account and retry',
    documentationUrl: `${ERROR_DOCS_BASE_URL}#INSUFFICIENT_BALANCE`,
  },
  [ErrorCode.LOAN_ALREADY_REPAID]: {
    code: ErrorCode.LOAN_ALREADY_REPAID,
    message: 'Loan has already been repaid',
    httpStatus: 409,
    description: 'The loan has already been fully repaid',
    suggestedAction: 'No further repayment is required',
    documentationUrl: `${ERROR_DOCS_BASE_URL}#LOAN_ALREADY_REPAID`,
  },
  [ErrorCode.LOAN_NOT_ACTIVE]: {
    code: ErrorCode.LOAN_NOT_ACTIVE,
    message: 'Loan is not active',
    httpStatus: 409,
    description: 'The loan is not in an active state for this operation',
    suggestedAction: 'Verify the loan status and retry',
    documentationUrl: `${ERROR_DOCS_BASE_URL}#LOAN_NOT_ACTIVE`,
  },
  [ErrorCode.INVALID_LOAN_ID]: {
    code: ErrorCode.INVALID_LOAN_ID,
    message: 'Invalid loan ID',
    httpStatus: 400,
    description: 'The provided loan ID is invalid',
    suggestedAction: 'Provide a valid loan ID',
    documentationUrl: `${ERROR_DOCS_BASE_URL}#INVALID_LOAN_ID`,
  },
  [ErrorCode.INVALID_TX_XDR]: {
    code: ErrorCode.INVALID_TX_XDR,
    message: 'Invalid transaction XDR',
    httpStatus: 400,
    description: 'The provided transaction XDR is invalid or malformed',
    suggestedAction: 'Build and sign a valid transaction and retry',
    documentationUrl: `${ERROR_DOCS_BASE_URL}#INVALID_TX_XDR`,
  },

  // Orphaned Transaction Reconciliation (issue #858)
  [ErrorCode.TX_NOT_FOUND]: {
    code: ErrorCode.TX_NOT_FOUND,
    message: 'Transaction not found',
    httpStatus: 404,
    description: 'No transaction submission or reconciliation record found for the given identifier',
    suggestedAction: 'Verify the tx_hash or reconciliation id and retry',
  },
  [ErrorCode.TX_RESUBMIT_BLOCKED]: {
    code: ErrorCode.TX_RESUBMIT_BLOCKED,
    message: 'Resubmission is blocked in the current transaction state',
    httpStatus: 409,
    description:
      'Resubmission is only permitted when the reconciliation state is `orphaned`. ' +
      'If the state is `finality_pending`, wait for the finality window to elapse. ' +
      'If the state is `confirmed` or `failed_on_chain`, the transaction does not need resubmission.',
    suggestedAction: 'Check the reconciliation state and retry after the finality window',
  },
  [ErrorCode.TX_FINALITY_PENDING]: {
    code: ErrorCode.TX_FINALITY_PENDING,
    message: 'Transaction is within the finality window',
    httpStatus: 409,
    description:
      'The transaction was not found on-chain but the finality window has not yet elapsed. ' +
      'The network may still include the transaction. Resubmission is blocked to prevent double-execution.',
    suggestedAction: 'Wait for the finality window to elapse and check the status again',
  },
  [ErrorCode.TX_ORPHANED]: {
    code: ErrorCode.TX_ORPHANED,
    message: 'Transaction is orphaned',
    httpStatus: 410,
    description:
      'The transaction was not found on-chain after the finality window elapsed. ' +
      'It is safe to resubmit via POST /:txHash/resubmit with a new signed tx_hash.',
    suggestedAction: 'Re-sign and resubmit the transaction via the resubmit endpoint',
  },

  // Operations Errors
  [ErrorCode.ALERT_OWNERSHIP_NOT_FOUND]: {
    code: ErrorCode.ALERT_OWNERSHIP_NOT_FOUND,
    message: 'Alert ownership not defined',
    httpStatus: 422,
    description: 'The SLO alert has no owner, runbook, or escalation route configured',
    suggestedAction: 'Register an owner, runbook, and escalation route for this alert',
  },
  [ErrorCode.ALERT_SEVERITY_INVALID]: {
    code: ErrorCode.ALERT_SEVERITY_INVALID,
    message: 'Invalid alert severity',
    httpStatus: 400,
    description: 'The provided alert severity is not a supported value',
    suggestedAction: 'Use one of the supported severities (e.g. SEV1, SEV2, SEV3, SEV4)',
  },
  [ErrorCode.ALERT_DRILL_DUPLICATE]: {
    code: ErrorCode.ALERT_DRILL_DUPLICATE,
    message: 'Duplicate alert drill',
    httpStatus: 409,
    description: 'A drill with the same idempotency key has already been recorded',
    suggestedAction: 'Reuse the existing drill result or supply a new idempotency key',
  },
  [ErrorCode.INCIDENT_BUNDLE_NOT_FOUND]: {
    code: ErrorCode.INCIDENT_BUNDLE_NOT_FOUND,
    message: 'Incident bundle not found',
    httpStatus: 404,
    description: 'No evidence bundle exists for the supplied incident ID',
    suggestedAction: 'Verify the incident ID and try again',
  },
  [ErrorCode.INCIDENT_BUNDLE_EXPIRED]: {
    code: ErrorCode.INCIDENT_BUNDLE_EXPIRED,
    message: 'Incident bundle expired',
    httpStatus: 410,
    description: 'The evidence bundle has exceeded its time limit and is no longer retrievable',
    suggestedAction: 'Regenerate the bundle from the incident ID if still within retention',
  },
  [ErrorCode.INCIDENT_BUNDLE_TOO_LARGE]: {
    code: ErrorCode.INCIDENT_BUNDLE_TOO_LARGE,
    message: 'Incident bundle exceeds size limit',
    httpStatus: 413,
    description: 'The requested evidence bundle exceeds the bounded size limit',
    suggestedAction: 'Narrow the incident time window or reduce the requested references',
  },
  [ErrorCode.INCIDENT_BUNDLE_FORBIDDEN]: {
    code: ErrorCode.INCIDENT_BUNDLE_FORBIDDEN,
    message: 'Incident bundle access denied',
    httpStatus: 403,
    description: 'You are not authorized to access this incident evidence bundle',
    suggestedAction: 'Request access from the incident owner or security team',
  },
  [ErrorCode.CLOCK_SKEW_EXCEEDED]: {
    code: ErrorCode.CLOCK_SKEW_EXCEEDED,
    message: 'Clock skew exceeded',
    httpStatus: 400,
    description: 'The measured clock drift between services exceeds the allowed tolerance',
    suggestedAction: 'Resynchronize clocks and retry the operation',
  },
  [ErrorCode.TIMESTAMP_STALE]: {
    code: ErrorCode.TIMESTAMP_STALE,
    message: 'Timestamp is stale',
    httpStatus: 400,
    description: 'The supplied timestamp is outside the accepted validity window',
    suggestedAction: 'Regenerate the request with a fresh authoritative timestamp',
  },
  [ErrorCode.AUTHORITATIVE_TIME_UNAVAILABLE]: {
    code: ErrorCode.AUTHORITATIVE_TIME_UNAVAILABLE,
    message: 'Authoritative time unavailable',
    httpStatus: 503,
    description: 'The authoritative time source could not be reached to validate the request',
    suggestedAction: 'Retry once the time source is available; do not assume local time',
  },
};

/**
 * Look up metadata for an error code. Falls back to INTERNAL_ERROR metadata
 * when the code is unknown so callers always get a usable status/message.
 */
export function getErrorMetadata(code: ErrorCode | string): ErrorCodeMetadata {
  return (
    ERROR_CODE_REGISTRY[code as ErrorCode] ??
    ERROR_CODE_REGISTRY[ErrorCode.INTERNAL_ERROR]
  );
}

/**
 * Full error code inventory, suitable for `GET /docs/errors` and for
 * generating the frontend `lib/errors.ts` mapping.
 */
export function getDefaultErrorCodeForStatus(status: number): ErrorCode {
  switch (status) {
    case 400:
      return ErrorCode.VALIDATION_ERROR;
    case 401:
      return ErrorCode.UNAUTHORIZED;
    case 403:
      return ErrorCode.FORBIDDEN;
    case 404:
      return ErrorCode.NOT_FOUND;
    case 409:
      return ErrorCode.CONFLICT;
    case 410:
      return ErrorCode.INCIDENT_BUNDLE_EXPIRED;
    case 413:
      return ErrorCode.INCIDENT_BUNDLE_TOO_LARGE;
    case 422:
      return ErrorCode.ALERT_OWNERSHIP_NOT_FOUND;
    case 429:
      return ErrorCode.RATE_LIMIT_EXCEEDED;
    case 503:
      return ErrorCode.SERVICE_UNAVAILABLE;
    case 500:
    default:
      return ErrorCode.INTERNAL_ERROR;
  }
}

export function getErrorCodeInventory(): ErrorCodeMetadata[] {
  return Object.values(ERROR_CODE_REGISTRY);
}

/**
 * Operations error codes grouped for convenience (alerts, incident bundles, clock skew).
 */
export const OPERATIONS_ERROR_CODES: readonly ErrorCode[] = [
  ErrorCode.ALERT_OWNERSHIP_NOT_FOUND,
  ErrorCode.ALERT_SEVERITY_INVALID,
  ErrorCode.ALERT_DRILL_DUPLICATE,
  ErrorCode.INCIDENT_BUNDLE_NOT_FOUND,
  ErrorCode.INCIDENT_BUNDLE_EXPIRED,
  ErrorCode.INCIDENT_BUNDLE_TOO_LARGE,
  ErrorCode.INCIDENT_BUNDLE_FORBIDDEN,
  ErrorCode.CLOCK_SKEW_EXCEEDED,
  ErrorCode.TIMESTAMP_STALE,
  ErrorCode.AUTHORITATIVE_TIME_UNAVAILABLE,
] as const;

/**
 * Helper to check whether an error code belongs to the operations category.
 */
export function isOperationsErrorCode(code: ErrorCode): boolean {
  return OPERATIONS_ERROR_CODES.includes(code);
}

export const ERROR_CODES = ErrorCode;
export const ERROR_REGISTRY = ERROR_CODE_REGISTRY;

export function isRegisteredErrorCode(code: string): boolean {
  return Object.prototype.hasOwnProperty.call(ERROR_CODE_REGISTRY, code);
}

export function getErrorDefinition(code: string) {
  const metadata = ERROR_CODE_REGISTRY[code as ErrorCode];
  if (!metadata) return undefined;
  return {
    ...metadata,
    status: metadata.httpStatus,
    docsUrl: metadata.documentationUrl,
  };
}
/** @deprecated Use getErrorMetadata instead. Alias kept for backward compatibility. */
/** @deprecated Use getErrorMetadata instead. */
export const getErrorDefinition = getErrorMetadata;
