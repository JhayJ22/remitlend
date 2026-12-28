import type { Request, Response } from 'express';
import { query } from '../db/connection.js';
import { notificationService } from '../services/notificationService.js';
import { AppError } from '../errors/AppError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { encodeCursor, decodeCursor, parseKeysetParams } from '../utils/pagination.js';
import logger from '../utils/logger.js';
import {
  updateNotificationPreferencesSchema,
  validateNotificationPhone,
} from '../schemas/notificationSchemas.js';

/**
 * GET /api/v1/notifications
 *
 * Returns cursor-paginated notifications for the authenticated user (#744).
 * Accepts ?cursor, ?snapshot_seq, ?limit, ?type, ?status, ?from, ?to.
 * Legacy ?page=N triggers a Deprecation header; the offset value is ignored.
 */
export const getNotifications = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.publicKey;
  if (!userId) throw AppError.unauthorized('Authentication required');

  // ── Deprecation header for legacy ?page=N callers ───────────────────────
  if (typeof req.query.page !== 'undefined') {
    res.set('Deprecation', 'true');
    res.set('Sunset', process.env.API_LEGACY_SUNSET ?? 'Fri, 31 Jul 2027 00:00:00 GMT');
    res.set('Link', '</api/v1/notifications>; rel="successor-version"; title="Cursor pagination"');
  }

  const { snapshotSeq: parsedSnapshotSeq, cursor: parsedCursor, limit } = parseKeysetParams(
    typeof req.query.snapshot_seq === 'string' ? req.query.snapshot_seq : null,
    typeof req.query.cursor === 'string' ? req.query.cursor : null,
    typeof req.query.limit === 'string' ? req.query.limit : null,
  );

  const type   = typeof req.query.type   === 'string' ? req.query.type   : null;
  const status = typeof req.query.status === 'string' ? req.query.status : null;
  const from   = typeof req.query.from   === 'string' ? req.query.from   : null;
  const to     = typeof req.query.to     === 'string' ? req.query.to     : null;

  if (from && Number.isNaN(Date.parse(from))) throw AppError.badRequest("Invalid 'from' date format");
  if (to   && Number.isNaN(Date.parse(to)))   throw AppError.badRequest("Invalid 'to' date format");

  // Pin snapshot seq on first page
  let snapshotSeq = parsedSnapshotSeq;
  if (snapshotSeq === BigInt(0)) {
    const r = await query(
      `SELECT COALESCE(MAX(seq), 0) AS max_seq FROM notifications WHERE user_id = $1`,
      [userId],
    );
    snapshotSeq = BigInt(r.rows[0]?.max_seq ?? 0);
  }

  // Decode cursor
  const decoded = parsedCursor ? decodeCursor(parsedCursor) : null;

  const params: unknown[] = [userId];
  let where = `user_id = $1`;

  params.push(snapshotSeq.toString());
  where += ` AND seq <= $${params.length}`;

  if (decoded) {
    params.push(decoded.createdAt.toISOString(), decoded.createdAt.toISOString(), decoded.seq.toString());
    where += ` AND (created_at < $${params.length - 2} OR (created_at = $${params.length - 1} AND seq < $${params.length}))`;
  }
  if (type)   { params.push(type);   where += ` AND type = $${params.length}`; }
  if (status) { params.push(status); where += ` AND status = $${params.length}`; }
  if (from)   { params.push(new Date(from).toISOString()); where += ` AND created_at >= $${params.length}`; }
  if (to)     { params.push(new Date(to).toISOString());   where += ` AND created_at <= $${params.length}`; }

  params.push(limit + 1);

  const [result, unreadResult] = await Promise.all([
    query(
      `SELECT id, user_id, type, title, message, loan_id, action_url, read, status, created_at, seq
         FROM notifications WHERE ${where}
         ORDER BY created_at DESC, seq DESC
         LIMIT $${params.length}`,
      params,
    ),
    notificationService.getUnreadCount(userId),
  ]);

  const rows = result.rows;
  const hasNext = rows.length > limit;
  const data = hasNext ? rows.slice(0, limit) : rows;

  let nextCursor: string | null = null;
  if (hasNext && data.length > 0) {
    const last = data[data.length - 1] as Record<string, unknown>;
    nextCursor = encodeCursor(new Date(last.created_at as string), BigInt(last.seq as string));
  }

  res.json({
    success: true,
    data: {
      notifications: data,
      unreadCount: unreadResult,
    },
    pageInfo: {
      hasNext,
      nextCursor,
      snapshotSeq: snapshotSeq.toString(),
      limit,
    },
  });
});

/**
 * POST /api/notifications/mark-read
 * Body: { ids: number[] }
 * Marks the specified notifications as read (only those owned by the caller).
 */
export const markRead = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.publicKey;
  if (!userId) throw AppError.unauthorized('Authentication required');

  const MAX_IDS_PER_REQUEST = 100;

  const { ids } = req.body as { ids?: unknown };
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'number')) {
    throw AppError.badRequest('Body must contain an array of numeric ids');
  }

  if (ids.length === 0) {
    res.json({ success: true });
    return;
  }

  if (ids.length > MAX_IDS_PER_REQUEST) {
    throw AppError.badRequest(`Cannot mark more than ${MAX_IDS_PER_REQUEST} notifications at once`);
  }

  await notificationService.markRead(userId, ids as number[]);
  res.json({ success: true });
});

/**
 * POST /api/notifications/mark-all-read
 * Marks every unread notification for the authenticated user as read.
 */
export const markAllRead = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.publicKey;
  if (!userId) throw AppError.unauthorized('Authentication required');

  await notificationService.markAllRead(userId);
  res.json({ success: true });
});

export const getNotificationPreferences = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.publicKey;
  if (!userId) throw AppError.unauthorized('Authentication required');

  const preferences = await notificationService.getNotificationPreferences(userId);
  res.json(preferences);
});

export const updateNotificationPreferences = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.publicKey;
  if (!userId) throw AppError.unauthorized('Authentication required');

  const parsed = updateNotificationPreferencesSchema.parse(req.body);
  const phone = parsed.phone?.trim() ? parsed.phone.trim() : null;

  if (!validateNotificationPhone(phone)) {
    throw AppError.badRequest('Phone must be a valid E.164-like number');
  }

  if (parsed.smsEnabled && !phone) {
    throw AppError.badRequest('Phone is required when SMS notifications are enabled');
  }

  // Saving channels with reminderConsent=false is allowed; the dispatcher
  // will not send any reminder until consent is granted.
  // Normalize lead hours (unique, sorted)
  const reminderLeadHours = Array.from(new Set(parsed.reminderLeadHours)).sort((a, b) => a - b);

  const preferences = await notificationService.updateNotificationPreferences(userId, {
    emailEnabled: parsed.emailEnabled,
    smsEnabled: parsed.smsEnabled,
    inAppEnabled: parsed.inAppEnabled,
    phone,
    ...(parsed.perTypeOverrides !== undefined ? { perTypeOverrides: parsed.perTypeOverrides } : {}),
    reminderLeadHours,
    quietHoursStartMinutes: parsed.quietHoursStartMinutes ?? null,
    quietHoursEndMinutes: parsed.quietHoursEndMinutes ?? null,
    quietHoursTimezone: parsed.quietHoursTimezone || 'UTC',
    reminderConsent: parsed.reminderConsent,
  });

  res.json(preferences);
});

/**
 * GET /api/notifications/stream
 * Server-Sent Events endpoint for real-time notification push.
 * The client connects and keeps the connection open; whenever the user
 * receives a new notification the server pushes it as a JSON `data:` event.
 */
export const streamNotifications = asyncHandler(async (req: Request, res: Response) => {
  const userId = req.user?.publicKey;
  if (!userId) throw AppError.unauthorized('Authentication required');

  // SSE headers
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no'); // disable nginx buffering
  res.flushHeaders();

  // Send a comment heartbeat every 30s to keep the connection alive through
  // load balancers and proxies.
  const heartbeat = setInterval(() => {
    try {
      res.write(': heartbeat\n\n');
    } catch {
      // client already gone
    }
  }, 30_000);

  // Send any unread notifications immediately on connect so the client
  // doesn't have to issue a separate GET.
  try {
    const notifications = await notificationService.getNotificationsForUser(userId, 50);
    const unread = notifications.filter((n) => !n.read);
    if (unread.length) {
      res.write(`data: ${JSON.stringify({ type: 'init', notifications: unread })}\n\n`);
    }
  } catch (err) {
    logger.withContext().error('SSE init fetch error', { userId, err });
  }

  const unsubscribe = notificationService.subscribe(userId, res);

  const cleanup = () => {
    clearInterval(heartbeat);
    unsubscribe();
  };

  req.on('close', cleanup);
  req.on('error', cleanup);
});
