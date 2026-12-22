import type { Request, Response } from 'express';
import { WebhookService } from '../services/webhookService.js';
import { webhookDeadLetterReprocessedCounter } from '../middleware/metrics.js';
import logger from '../utils/logger.js';

const MAX_BULK_REPROCESS = 100;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

function parsePagination(req: Request): { limit: number; page: number; offset: number } {
  const rawLimit = Number(req.query.limit ?? DEFAULT_LIMIT);
  const limit =
    Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, MAX_LIMIT) : DEFAULT_LIMIT;

  const rawPage = Number(req.query.page ?? 1);
  const page = Number.isInteger(rawPage) && rawPage > 0 ? rawPage : 1;

  const rawOffset = req.query.offset !== undefined ? Number(req.query.offset) : undefined;
  const offset =
    rawOffset !== undefined && Number.isInteger(rawOffset) && rawOffset >= 0
      ? rawOffset
      : (page - 1) * limit;

  return { limit, page, offset };
}

function recordReprocessed(webhookId: string, eventType: string): void {
  webhookDeadLetterReprocessedCounter.inc({
    webhook_id: webhookId,
    event_type: eventType,
  });
}

/**
 * GET /admin/webhooks/dead-letter — paginated dead-letter queue (#748).
 */
export const listWebhookDeadLetterQueue = async (req: Request, res: Response): Promise<void> => {
  const { limit, page, offset } = parsePagination(req);
  const { deliveries, total } = await WebhookService.listDeadLettersPage(limit, offset);
  const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

  res.json({
    success: true,
    data: {
      items: deliveries,
      deliveries,
      pagination: {
        page,
        limit,
        offset,
        total,
        totalPages,
        hasNextPage: offset + deliveries.length < total,
        hasPreviousPage: offset > 0,
      },
    },
  });
};

/**
 * POST /admin/webhooks/dead-letter/:id/reprocess — requeue one delivery (#748).
 */
export const reprocessWebhookDeadLetter = async (req: Request, res: Response): Promise<void> => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({
      success: false,
      message: 'id must be a positive integer',
    });
    return;
  }

  const actor = req.user?.publicKey ?? 'unknown';
  const [result] = await WebhookService.reprocessDeadLetters([id], actor);
  if (!result) {
    res.status(409).json({
      success: false,
      message: 'Dead-lettered webhook delivery not found or already reprocessed',
    });
    return;
  }

  recordReprocessed(result.webhookId, result.eventType);
  logger.withContext().info('Webhook dead-letter reprocessed', { ...result, actor });

  res.status(202).json({ success: true, data: result });
};

/**
 * POST /admin/webhooks/dead-letter/bulk-reprocess — requeue up to 100 deliveries (#748).
 */
export const bulkReprocessWebhookDeadLetters = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const body = (req.body ?? {}) as { ids?: unknown; deliveryIds?: unknown };
  const rawIds = body.ids ?? body.deliveryIds;

  if (!Array.isArray(rawIds) || rawIds.length === 0) {
    res.status(400).json({
      success: false,
      message: 'ids must be a non-empty array of positive integers',
    });
    return;
  }

  if (rawIds.length > MAX_BULK_REPROCESS) {
    res.status(400).json({
      success: false,
      message: `Cannot reprocess more than ${MAX_BULK_REPROCESS} deliveries at a time`,
    });
    return;
  }

  const ids: number[] = [];
  for (const rawId of rawIds) {
    const id = Number(rawId);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({
        success: false,
        message: 'ids must contain only positive integers',
      });
      return;
    }
    if (!ids.includes(id)) ids.push(id);
  }

  const actor = req.user?.publicKey ?? 'unknown';
  const results = await WebhookService.reprocessDeadLetters(ids, actor);
  for (const result of results) {
    recordReprocessed(result.webhookId, result.eventType);
  }

  const processedIds = new Set(results.map((r) => r.deliveryId));
  const notFound = ids.filter((id) => !processedIds.has(id));

  logger.withContext().info('Webhook dead-letter bulk reprocessed', {
    requested: ids.length,
    reprocessed: results.length,
    notFound,
    actor,
  });

  res.status(202).json({
    success: true,
    data: {
      requested: ids.length,
      reprocessed: results.length,
      skipped: notFound.length,
      notFound,
      deliveries: results,
    },
  });
};
