/**
 * Cross-border corridor catalog HTTP controller (#660).
 */

import type { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler.js';
import { AppError } from '../errors/AppError.js';
import { corridorCatalogService, decimalToMinorUnits } from '../services/corridorCatalogService.js';
import { fxQuoteService } from '../services/fxQuoteService.js';
import { tariffDisclosureService } from '../services/tariffDisclosureService.js';
import {
  payoutFailoverService,
  type PayoutAttemptState,
  type ProviderHealthStatus,
} from '../services/payoutFailoverService.js';
import { remittanceService } from '../services/remittanceService.js';

/** GET /api/remittances/corridors */
export const listCorridorsHandler = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const originCountry = typeof req.query.origin === 'string' ? req.query.origin : undefined;
    const destinationCountry =
      typeof req.query.destination === 'string' ? req.query.destination : undefined;
    const sendCurrency =
      typeof req.query.sendCurrency === 'string' ? req.query.sendCurrency : undefined;
    const payoutCurrency =
      typeof req.query.payoutCurrency === 'string' ? req.query.payoutCurrency : undefined;
    const includeInactive = req.query.includeInactive === 'true';

    const corridors = await corridorCatalogService.listCorridors({
      originCountry,
      destinationCountry,
      sendCurrency,
      payoutCurrency,
      includeInactive,
    });

    res.json({
      success: true,
      data: { corridors },
    });
  },
);

/** GET /api/remittances/corridors/:corridorId */
export const getCorridorHandler = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const corridorId = String(req.params.corridorId ?? '');
    if (!corridorId) {
      throw AppError.badRequest('corridorId is required');
    }

    const versionParam = req.query.version;
    const version =
      typeof versionParam === 'string' && versionParam.trim() !== ''
        ? Number(versionParam)
        : undefined;

    if (version !== undefined && (!Number.isInteger(version) || version < 1)) {
      throw AppError.badRequest('version must be a positive integer');
    }

    const corridor = await corridorCatalogService.getCorridor(corridorId, version);
    if (!corridor) {
      throw AppError.notFound(`Corridor not found: ${corridorId}`);
    }

    res.json({
      success: true,
      data: corridor,
    });
  },
);

/** POST /api/remittances/corridors (admin) */
export const publishCorridorVersionHandler = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const actorId = req.user?.publicKey ?? 'admin';
    const created = await corridorCatalogService.publishCorridorVersion(req.body, actorId);

    res.status(201).json({
      success: true,
      data: created,
    });
  },
);

/** POST /api/remittances/quotes (#663) */
export const createFxQuoteHandler = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const actorId = req.user?.publicKey ?? null;
    const quote = await fxQuoteService.createQuote(req.body, actorId);

    res.status(201).json({
      success: true,
      data: quote,
    });
  },
);

/** GET /api/remittances/quotes/:quoteId (#663) */
export const getFxQuoteHandler = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const quoteId = String(req.params.quoteId ?? '');
    if (!quoteId) {
      throw AppError.badRequest('quoteId is required');
    }
    const quote = await fxQuoteService.getQuote(quoteId);
    res.json({
      success: true,
      data: quote,
    });
  },
);

/** POST /api/remittances/quotes/:quoteId/reconcile (admin, #663) */
export const reconcileFxQuoteHandler = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const quoteId = String(req.params.quoteId ?? '');
    if (!quoteId) {
      throw AppError.badRequest('quoteId is required');
    }
    const quote = await fxQuoteService.reconcileSettlementRate(quoteId, req.body);
    res.json({
      success: true,
      data: quote,
    });
  },
);

/** GET /api/remittances/corridors/:corridorId/fee-disclosure (#667) */
export const getFeeDisclosureHandler = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const corridorId = String(req.params.corridorId ?? '');
    if (!corridorId) {
      throw AppError.badRequest('corridorId is required');
    }

    const amountMinorParam =
      typeof req.query.amountMinor === 'string' ? req.query.amountMinor : undefined;
    const amountParam = typeof req.query.amount === 'string' ? req.query.amount : undefined;
    const versionParam =
      typeof req.query.tariffVersion === 'string' && req.query.tariffVersion.trim() !== ''
        ? Number(req.query.tariffVersion)
        : undefined;

    if (versionParam !== undefined && (!Number.isInteger(versionParam) || versionParam < 1)) {
      throw AppError.badRequest('tariffVersion must be a positive integer');
    }

    const sendAmountMinor = amountMinorParam
      ? amountMinorParam
      : amountParam
        ? decimalToMinorUnits(amountParam)
        : null;

    if (!sendAmountMinor) {
      throw AppError.badRequest('amountMinor or amount query parameter is required');
    }

    const disclosure = await tariffDisclosureService.calculateDisclosure({
      corridorId,
      tariffVersion: versionParam,
      sendAmountMinor,
    });

    res.json({
      success: true,
      data: disclosure,
    });
  },
);

/** POST /api/remittances/corridors/:corridorId/tariffs (admin, #667) */
export const publishTariffVersionHandler = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const corridorId = String(req.params.corridorId ?? '');
    if (!corridorId) {
      throw AppError.badRequest('corridorId is required');
    }
    const actorId = req.user?.publicKey ?? 'admin';
    const tariff = await tariffDisclosureService.publishTariffVersion(
      { ...req.body, corridorId },
      actorId,
    );

    res.status(201).json({
      success: true,
      data: tariff,
    });
  },
);

/** GET /api/remittances/corridors/:corridorId/providers (#665) */
export const listCorridorProvidersHandler = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const corridorId = String(req.params.corridorId ?? '');
    if (!corridorId) {
      throw AppError.badRequest('corridorId is required');
    }
    const providers = await payoutFailoverService.listCorridorProviders(corridorId);
    res.json({
      success: true,
      data: { providers },
    });
  },
);

/** PATCH /api/remittances/corridors/:corridorId/providers/:providerId/health (admin, #665) */
export const updateProviderHealthHandler = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const corridorId = String(req.params.corridorId ?? '');
    const providerId = String(req.params.providerId ?? '');
    const { healthStatus } = req.body as { healthStatus?: ProviderHealthStatus };
    if (!corridorId || !providerId || !healthStatus) {
      throw AppError.badRequest('corridorId, providerId, and healthStatus are required');
    }
    const updated = await payoutFailoverService.updateProviderHealth(
      corridorId,
      providerId,
      healthStatus,
    );
    res.json({
      success: true,
      data: updated,
    });
  },
);

/** POST /api/remittances/:id/payout/failover (#665) */
export const initiatePayoutFailoverHandler = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const id = String(req.params.id ?? '');
    const senderAddress = req.user?.publicKey as string;
    if (!senderAddress) {
      throw AppError.unauthorized('Wallet address not found in request');
    }

    const remittance = await remittanceService.getRemittance(id);
    if (remittance.senderId !== senderAddress) {
      throw AppError.notFound('Remittance not found');
    }

    const corridorId = (req.body.corridorId as string | undefined) ?? remittance.corridorId;
    if (!corridorId) {
      throw AppError.badRequest('corridorId is required for payout failover');
    }

    const headerKey = req.header('Idempotency-Key');
    const idempotencyKey =
      typeof req.body.idempotencyKey === 'string' && req.body.idempotencyKey.trim()
        ? req.body.idempotencyKey.trim()
        : headerKey?.trim() || '';

    const result = await payoutFailoverService.initiateOrFailoverPayout({
      remittanceId: id,
      corridorId,
      idempotencyKey,
    });

    res.status(result.idempotentReplay ? 200 : 201).json({
      success: true,
      data: result,
    });
  },
);

/** POST /api/remittances/:id/payout/attempts/:attemptId/transition (admin, #665) */
export const transitionPayoutAttemptHandler = asyncHandler(
  async (req: Request, res: Response): Promise<void> => {
    const attemptId = String(req.params.attemptId ?? '');
    const { state, externalRef, failureReason } = req.body as {
      state?: PayoutAttemptState;
      externalRef?: string;
      failureReason?: string;
    };
    if (!attemptId || !state) {
      throw AppError.badRequest('attemptId and state are required');
    }

    const updated = await payoutFailoverService.transitionAttemptState(attemptId, state, {
      externalRef,
      failureReason,
    });

    res.json({
      success: true,
      data: updated,
    });
  },
);
