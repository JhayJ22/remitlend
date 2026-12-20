/**
 * Cross-border corridor catalog HTTP controller (#660).
 */

import type { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler.js';
import { AppError } from '../errors/AppError.js';
import { corridorCatalogService } from '../services/corridorCatalogService.js';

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
