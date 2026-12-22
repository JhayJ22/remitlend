import crypto from 'crypto';
import { Asset, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { createSorobanRpcServer, getStellarNetworkPassphrase } from '../config/stellar.js';
import { query } from '../db/connection.js';
import { withTransaction } from '../db/transaction.js';
import { AppError } from '../errors/AppError.js';
import logger from '../utils/logger.js';
import {
  corridorCatalogService,
  decimalToMinorUnits,
  type KycTier,
} from './corridorCatalogService.js';
import { fxQuoteService, validateQuoteForAuthorizationPure } from './fxQuoteService.js';
import { tariffDisclosureService, type FeeDisclosure } from './tariffDisclosureService.js';
import { decimalToNumber, fromStroops } from '../money/decimal.js';

export interface CreateRemittancePayload {
  recipientAddress: string;
  amount: number;
  fromCurrency: string;
  toCurrency: string;
  memo?: string;
  senderAddress: string;
  corridorId?: string;
  corridorVersion?: number;
  kycTier?: KycTier;
  fxQuoteId?: string;
  tariffVersion?: number;
}

export interface Remittance {
  id: string;
  senderId: string;
  recipientAddress: string;
  amount: number;
  fromCurrency: string;
  toCurrency: string;
  memo?: string;
  status: 'pending' | 'processing' | 'completed' | 'failed';
  corridorId?: string | null;
  corridorVersion?: number | null;
  fxQuoteId?: string | null;
  quotedRateScaled?: string | null;
  realizedRateScaled?: string | null;
  tariffId?: string | null;
  tariffVersion?: number | null;
  feeDisclosure?: FeeDisclosure | null;
  totalFeeMinor?: string | null;
  transactionHash?: string;
  xdr?: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Validates a Stellar public key format
 */
function isValidStellarAddress(address: string): boolean {
  if (!address || typeof address !== 'string') return false;
  if (address.length !== 56 || !address.startsWith('G')) return false;
  return /^G[A-Z2-7]{55}$/.test(address);
}

const normalizeCurrency = (currency: string): string => currency.trim().toUpperCase();

const getCurrencyAsset = (currency: string): Asset => {
  const normalized = normalizeCurrency(currency);

  if (normalized === 'XLM') {
    return Asset.native();
  }

  const tokenIssuers: Record<string, string | undefined> = {
    USDC: process.env.STELLAR_USDC_ISSUER,
    EURC: process.env.STELLAR_EURC_ISSUER,
    PHP: process.env.STELLAR_PHP_ISSUER,
  };

  const issuer = tokenIssuers[normalized];
  if (!issuer) {
    throw AppError.badRequest(`Unsupported currency: ${currency}`);
  }

  if (!isValidStellarAddress(issuer)) {
    throw AppError.badRequest(
      `Unsupported currency: ${currency} (issuer is not configured correctly)`,
    );
  }

  return new Asset(normalized, issuer);
};

export const remittanceService = {
  /**
   * Create a new remittance record and generate XDR
   */
  async createRemittance(payload: CreateRemittancePayload): Promise<Remittance> {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();

    // Validate before opening a DB transaction — avoids holding a connection
    // while doing synchronous checks.
    if (!isValidStellarAddress(payload.recipientAddress)) {
      throw AppError.badRequest(
        'Invalid Stellar recipient address (must be 56 chars, start with G)',
      );
    }

    if (!isValidStellarAddress(payload.senderAddress)) {
      throw AppError.badRequest('Invalid Stellar sender address (must be 56 chars, start with G)');
    }

    const paymentAsset = getCurrencyAsset(payload.fromCurrency);
    const normalizedFromCurrency = normalizeCurrency(payload.fromCurrency);
    const normalizedToCurrency = normalizeCurrency(payload.toCurrency);

    // Validate corridor selection before opening a DB transaction or building XDR
    // so stale or unsupported corridor selections never cause partial side effects.
    let validatedCorridorId: string | null = null;
    let validatedCorridorVersion: number | null = null;
    // Exact stroop/minor-unit representation of the send amount. All validation
    // and the on-chain payment amount are derived from this integer value.
    const sendAmountMinor = decimalToMinorUnits(payload.amount);
    const sendAmountDisplay = fromStroops(sendAmountMinor);

    if (payload.corridorId !== undefined) {
      if (payload.corridorVersion === undefined) {
        throw AppError.badRequest('corridorVersion is required when corridorId is specified');
      }
      const validatedCorridor = await corridorCatalogService.validateSelection({
        corridorId: payload.corridorId,
        corridorVersion: payload.corridorVersion,
        fromCurrency: normalizedFromCurrency,
        toCurrency: normalizedToCurrency,
        amountMinor: sendAmountMinor,
        kycTier: payload.kycTier,
      });
      validatedCorridorId = validatedCorridor.corridorId;
      validatedCorridorVersion = validatedCorridor.version;
    }

    // Validate FX quote before authorization / XDR build so expired quotes fail
    // with zero partial financial side effects (#663).
    let validatedQuoteId: string | null = null;
    let quotedRateScaled: string | null = null;
    if (payload.fxQuoteId !== undefined) {
      const quote = await fxQuoteService.getQuote(payload.fxQuoteId);
      validateQuoteForAuthorizationPure(quote, {
        sendCurrency: normalizedFromCurrency,
        payoutCurrency: normalizedToCurrency,
        sendAmountMinor,
        remittanceId: id,
      });
      validatedQuoteId = quote.id;
      quotedRateScaled = quote.quotedRateScaled;
    }

    // Calculate corridor-specific fee disclosure from versioned tariff (#667).
    let feeDisclosure: FeeDisclosure | null = null;
    if (validatedCorridorId !== null) {
      const maybeTariff = await tariffDisclosureService.getTariff(
        validatedCorridorId,
        payload.tariffVersion,
      );
      if (maybeTariff || payload.tariffVersion !== undefined) {
        feeDisclosure = await tariffDisclosureService.calculateDisclosure({
          corridorId: validatedCorridorId,
          tariffVersion: payload.tariffVersion,
          sendAmountMinor,
        });
      }
    }

    try {
      const networkPassphrase = getStellarNetworkPassphrase();
      const server = createSorobanRpcServer();

      // Load the real sender account so the returned XDR carries the current
      // on-chain sequence number. Wallets sign this exact transaction and do
      // not repair a stale sequence during signing.
      const sourceAccount = await server.getAccount(payload.senderAddress);

      const transaction = new TransactionBuilder(sourceAccount, {
        fee: '100',
        networkPassphrase: networkPassphrase || Networks.TESTNET,
      })
        .addOperation(
          Operation.payment({
            destination: payload.recipientAddress,
            asset: paymentAsset,
            amount: sendAmountDisplay,
          }),
        )
        .setTimeout(30)
        .build();

      const xdr = transaction.toXDR();

      // Wrap all DB writes in a transaction so a partial failure cannot leave
      // the database in an inconsistent half-written state.
      return await withTransaction(async (client) => {
        if (validatedQuoteId !== null) {
          await fxQuoteService.authorizeQuote(validatedQuoteId, {
            sendCurrency: normalizedFromCurrency,
            payoutCurrency: normalizedToCurrency,
            sendAmountMinor,
            remittanceId: id,
          });
        }

        const result = await client.query(
          `INSERT INTO remittances
           (id, sender_id, recipient_address, amount, from_currency, to_currency, memo, status, xdr, corridor_id, corridor_version, created_at, updated_at, fx_quote_id, quoted_rate_scaled, tariff_id, tariff_version, fee_disclosure, total_fee_minor)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18::jsonb, $19)
           RETURNING *`,
          [
            id,
            payload.senderAddress,
            payload.recipientAddress,
            sendAmountDisplay,
            normalizedFromCurrency,
            normalizedToCurrency,
            payload.memo || null,
            'pending',
            xdr,
            validatedCorridorId,
            validatedCorridorVersion,
            now,
            now,
            validatedQuoteId,
            quotedRateScaled,
            feeDisclosure?.tariffId ?? null,
            feeDisclosure?.tariffVersion ?? null,
            feeDisclosure ? JSON.stringify(feeDisclosure) : null,
            feeDisclosure?.totalFeeMinor ?? null,
          ],
        );

        if (!result.rows[0]) {
          throw AppError.internal('Failed to create remittance record');
        }

        const record = result.rows[0];

        return {
          id: record.id,
          senderId: record.sender_id,
          recipientAddress: record.recipient_address,
          amount: decimalToNumber(record.amount),
          fromCurrency: record.from_currency,
          toCurrency: record.to_currency,
          memo: record.memo,
          status: record.status,
          corridorId: record.corridor_id ?? null,
          corridorVersion: record.corridor_version ?? null,
          fxQuoteId: record.fx_quote_id ?? validatedQuoteId,
          quotedRateScaled: record.quoted_rate_scaled ?? quotedRateScaled,
          realizedRateScaled: record.realized_rate_scaled ?? null,
          tariffId: record.tariff_id ?? feeDisclosure?.tariffId ?? null,
          tariffVersion: record.tariff_version ?? feeDisclosure?.tariffVersion ?? null,
          feeDisclosure: record.fee_disclosure ?? feeDisclosure,
          totalFeeMinor: record.total_fee_minor ?? feeDisclosure?.totalFeeMinor ?? null,
          transactionHash: record.transaction_hash,
          xdr: record.xdr,
          createdAt: record.created_at.toISOString(),
          updatedAt: record.updated_at.toISOString(),
        };
      });
    } catch (error) {
      logger.withContext().error('Error creating remittance:', error);

      if (error instanceof AppError) throw error;

      throw AppError.internal('Failed to create remittance');
    }
  },

  async getRemittances(
    userId: string,
    limit: number = 20,
    cursor: string | null = null,
    status?: string,
    from?: string,
    to?: string,
    q?: string,
  ): Promise<{
    remittances: Remittance[];
    total: number;
    nextCursor: string | null;
  }> {
    try {
      let whereClause = 'sender_id = $1';
      const params: (string | number)[] = [userId];
      let paramIndex = 2;

      if (status) {
        whereClause += ` AND status = $${paramIndex}`;
        params.push(status);
        paramIndex++;
      }

      if (from) {
        const fromDate = new Date(from);
        if (Number.isNaN(fromDate.getTime())) {
          throw AppError.badRequest("Invalid 'from' date format");
        }
        whereClause += ` AND created_at >= $${paramIndex}`;
        params.push(fromDate.toISOString());
        paramIndex++;
      }

      if (to) {
        const toDate = new Date(to);
        if (Number.isNaN(toDate.getTime())) {
          throw AppError.badRequest("Invalid 'to' date format");
        }
        whereClause += ` AND created_at <= $${paramIndex}`;
        params.push(toDate.toISOString());
        paramIndex++;
      }

      if (q) {
        const searchTerm = `%${q}%`;
        whereClause += ` AND (recipient_address ILIKE $${paramIndex} OR memo ILIKE $${paramIndex + 1})`;
        params.push(searchTerm, searchTerm);
        paramIndex += 2;
      }

      const cursorValue = cursor ? new Date(cursor) : null;
      if (cursor && (!cursorValue || Number.isNaN(cursorValue.getTime()))) {
        throw AppError.badRequest('Invalid cursor');
      }

      if (cursorValue) {
        whereClause += ` AND created_at < $${paramIndex}`;
        params.push(cursorValue.toISOString());
        paramIndex++;
      }

      const result = await query(
        `SELECT * FROM remittances 
         WHERE ${whereClause}
         ORDER BY created_at DESC, id DESC
         LIMIT $${paramIndex}`,
        [...params, limit + 1],
      );

      const countResult = await query(
        `SELECT COUNT(*) as total FROM remittances WHERE ${whereClause}`,
        params,
      );

      const hasNext = result.rows.length > limit;
      const trimmed = hasNext ? result.rows.slice(0, limit) : result.rows;

      const remittances = trimmed.map((r) => ({
        id: r.id,
        senderId: r.sender_id,
        recipientAddress: r.recipient_address,
        amount: decimalToNumber(r.amount),
        fromCurrency: r.from_currency,
        toCurrency: r.to_currency,
        memo: r.memo,
        status: r.status,
        corridorId: r.corridor_id ?? null,
        corridorVersion: r.corridor_version ?? null,
        fxQuoteId: r.fx_quote_id ?? null,
        quotedRateScaled: r.quoted_rate_scaled ?? null,
        realizedRateScaled: r.realized_rate_scaled ?? null,
        tariffId: r.tariff_id ?? null,
        tariffVersion: r.tariff_version ?? null,
        feeDisclosure: r.fee_disclosure ?? null,
        totalFeeMinor: r.total_fee_minor ?? null,
        transactionHash: r.transaction_hash,
        xdr: r.xdr,
        createdAt: r.created_at.toISOString(),
        updatedAt: r.updated_at.toISOString(),
      }));

      const lastRemittance =
        remittances.length > 0 ? remittances[remittances.length - 1] : undefined;
      const nextCursor = hasNext && lastRemittance ? lastRemittance.createdAt : null;

      return {
        remittances,
        total: parseInt(countResult.rows[0]?.total || '0', 10),
        nextCursor,
      };
    } catch (error) {
      logger.withContext().error('Error fetching remittances:', error);

      if (error instanceof AppError) {
        throw error;
      }

      throw AppError.internal('Failed to fetch remittances');
    }
  },

  async getRemittance(id: string): Promise<Remittance> {
    try {
      const result = await query('SELECT * FROM remittances WHERE id = $1', [id]);

      if (!result.rows[0]) throw AppError.notFound('Remittance not found');

      const r = result.rows[0];

      return {
        id: r.id,
        senderId: r.sender_id,
        recipientAddress: r.recipient_address,
        amount: decimalToNumber(r.amount),
        fromCurrency: r.from_currency,
        toCurrency: r.to_currency,
        memo: r.memo,
        status: r.status,
        corridorId: r.corridor_id ?? null,
        corridorVersion: r.corridor_version ?? null,
        fxQuoteId: r.fx_quote_id ?? null,
        quotedRateScaled: r.quoted_rate_scaled ?? null,
        realizedRateScaled: r.realized_rate_scaled ?? null,
        tariffId: r.tariff_id ?? null,
        tariffVersion: r.tariff_version ?? null,
        feeDisclosure: r.fee_disclosure ?? null,
        totalFeeMinor: r.total_fee_minor ?? null,
        transactionHash: r.transaction_hash,
        xdr: r.xdr,
        createdAt: r.created_at.toISOString(),
        updatedAt: r.updated_at.toISOString(),
      };
    } catch (error) {
      logger.withContext().error('Error fetching remittance:', error);

      if (error instanceof AppError) {
        throw error;
      }

      throw AppError.internal('Failed to fetch remittance');
    }
  },

  async updateRemittanceStatus(
    id: string,
    status: 'processing' | 'completed' | 'failed',
    transactionHash?: string,
    errorMessage?: string,
  ): Promise<Remittance> {
    try {
      const result = await query(
        `UPDATE remittances 
         SET status = $1, transaction_hash = $2, error_message = $3, updated_at = $4
         WHERE id = $5
         RETURNING *`,
        [status, transactionHash || null, errorMessage || null, new Date().toISOString(), id],
      );

      if (!result.rows[0]) {
        throw AppError.notFound('Remittance not found');
      }

      const r = result.rows[0];

      return {
        id: r.id,
        senderId: r.sender_id,
        recipientAddress: r.recipient_address,
        amount: decimalToNumber(r.amount),
        fromCurrency: r.from_currency,
        toCurrency: r.to_currency,
        memo: r.memo,
        status: r.status,
        corridorId: r.corridor_id ?? null,
        corridorVersion: r.corridor_version ?? null,
        fxQuoteId: r.fx_quote_id ?? null,
        quotedRateScaled: r.quoted_rate_scaled ?? null,
        realizedRateScaled: r.realized_rate_scaled ?? null,
        tariffId: r.tariff_id ?? null,
        tariffVersion: r.tariff_version ?? null,
        feeDisclosure: r.fee_disclosure ?? null,
        totalFeeMinor: r.total_fee_minor ?? null,
        transactionHash: r.transaction_hash,
        xdr: r.xdr,
        createdAt: r.created_at.toISOString(),
        updatedAt: r.updated_at.toISOString(),
      };
    } catch (error) {
      logger.withContext().error('Error updating remittance:', error);

      if (error instanceof AppError) {
        throw error;
      }

      throw AppError.internal('Failed to update remittance');
    }
  },
};
