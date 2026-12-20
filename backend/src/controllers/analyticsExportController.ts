import type { Request, Response } from 'express';
import { AppError } from '../errors/AppError.js';
import { ErrorCode } from '../errors/errorCodes.js';
import { analyticsExportManifestService } from '../services/analyticsExportManifestService.js';
import type { AnalyticsExportRequest } from '../schemas/analyticsExportSchemas.js';

function requesterFrom(req: Request) {
  const publicKey = req.user?.publicKey;
  if (!publicKey) {
    throw AppError.unauthorized('Authentication required', ErrorCode.UNAUTHORIZED);
  }
  return { publicKey, role: req.user?.role };
}

/**
 * POST /api/v1/analytics/reports/exports
 * Generates a regulated analytics report server-side and returns its signed
 * lineage-aware manifest plus the canonical payload reference.
 */
export const createAnalyticsExport = async (req: Request, res: Response): Promise<void> => {
  const requester = requesterFrom(req);
  const body = (req.body ?? {}) as Partial<AnalyticsExportRequest>;
  const input: AnalyticsExportRequest = {
    reportType: body.reportType as AnalyticsExportRequest['reportType'],
    format: body.format ?? 'csv',
    filters: body.filters ?? {},
  };
  const issued = await analyticsExportManifestService.issueExport(input, requester);

  res.status(201).json({
    success: true,
    data: {
      manifest: issued.manifest,
      downloadUrl: `/api/v1/analytics/reports/exports/${issued.manifest.manifestId}`,
      manifestUrl: `/api/v1/analytics/reports/exports/${issued.manifest.manifestId}/manifest`,
      payload: issued.payload,
      contentType: issued.contentType,
      filename: issued.filename,
    },
  });
};

/**
 * GET /api/v1/analytics/reports/exports/:manifestId
 * Replays the exact sealed report bytes for an issued manifest.
 */
export const downloadAnalyticsExport = async (req: Request, res: Response): Promise<void> => {
  const requester = requesterFrom(req);
  const stored = await analyticsExportManifestService.getExport(
    String(req.params.manifestId),
    requester,
  );

  res.status(200);
  res.setHeader('Content-Type', stored.contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${stored.filename}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Export-Manifest-Id', stored.manifest.manifestId);
  res.setHeader('X-Export-Manifest', encodeURIComponent(JSON.stringify(stored.manifest)));
  res.send(stored.payload);
};

/**
 * GET /api/v1/analytics/reports/exports/:manifestId/manifest
 * Returns the signed manifest for an issued export.
 */
export const getAnalyticsExportManifest = async (req: Request, res: Response): Promise<void> => {
  const requester = requesterFrom(req);
  const stored = await analyticsExportManifestService.getExport(
    String(req.params.manifestId),
    requester,
  );
  res.json({ success: true, data: stored.manifest });
};

/**
 * GET /api/v1/analytics/reports/verification-key
 * Publishes the analytics-export signing public key. Public endpoint; no
 * private signing material is ever returned or derivable.
 */
export const getAnalyticsExportVerificationKey = async (
  _req: Request,
  res: Response,
): Promise<void> => {
  const verification = analyticsExportManifestService.getVerificationKey();
  res.json({ success: true, data: verification });
};
