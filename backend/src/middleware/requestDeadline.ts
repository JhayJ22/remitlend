import type { NextFunction, Request, Response } from 'express';
import client from 'prom-client';
import { metricsRegistry } from './metrics.js';
import logger from '../utils/logger.js';
import {
  RequestAbortedError,
  resolveDeadlineMs,
  runWithDeadline,
  DEFAULT_REQUEST_DEADLINE_MS,
  type CancellationReason,
} from '../utils/requestDeadline.js';
import { resolveRouteDeadlineMs } from './deadlineConfig.js';

// Low-cardinality: `reason` has 2 values; no route/user labels.
export const requestCancelledCounter = new client.Counter({
  name: 'http_requests_cancelled_total',
  help: 'Requests cancelled before completion (client_disconnect, deadline_exceeded).',
  labelNames: ['reason'] as const,
  registers: [metricsRegistry],
});

/**
 * Per-route request deadline histogram (#743).
 *
 * Labelled by `route_family` (the matched pathPrefix) and `method` so SLA
 * violations are alertable at the route-family granularity without creating
 * unbounded cardinality from full URL paths.
 *
 * Documented in docs/DEPLOYMENT.md.
 */
export const requestDeadlineHistogram = new client.Histogram({
  name: 'http_request_deadline_ms',
  help: 'Configured deadline applied to each request by route family and method (ms).',
  labelNames: ['route_family', 'method'] as const,
  buckets: [2_000, 3_000, 5_000, 10_000, 15_000, 20_000, 30_000, 60_000, 120_000],
  registers: [metricsRegistry],
});

export const requestDeadlineMiddleware = (
  req: Request,
  res: Response,
  next: NextFunction,
): void => {
  // Resolve the global fallback from the env var (or the utility default).
  const globalFallbackMs = resolveDeadlineMs(
    process.env.REQUEST_DEADLINE_MS,
    DEFAULT_REQUEST_DEADLINE_MS,
  );

  // Look up the per-route deadline; fall back to the global value if not found.
  const routeDeadlineMs = resolveRouteDeadlineMs(
    req.method,
    req.path,
    globalFallbackMs,
  );

  // Allow the client to narrow the deadline further via the header
  // (clamped to the per-route max so the server always wins).
  const deadlineMs = resolveDeadlineMs(
    req.header('x-request-timeout-ms'),
    routeDeadlineMs,
    routeDeadlineMs,
  );

  const controller = new AbortController();
  const deadlineAt = Date.now() + deadlineMs;

  // Record the applied deadline for SLA alerting (#743).
  requestDeadlineHistogram.observe(
    { route_family: req.path.split('/').slice(0, 4).join('/') || '/', method: req.method },
    deadlineMs,
  );

  const cancel = (reason: CancellationReason) => {
    if (controller.signal.aborted) return;
    controller.abort(new RequestAbortedError(reason));
    requestCancelledCounter.inc({ reason });
    logger.warn('Request cancelled', {
      event: 'request_cancelled',
      reason,
      requestId: req.requestId,
    });
    if (reason === 'deadline_exceeded' && !res.headersSent) {
      res.status(504).json({ success: false, error: { message: 'Request deadline exceeded' } });
    }
  };

  const timer = setTimeout(() => cancel('deadline_exceeded'), deadlineMs);
  timer.unref?.();

  res.on('close', () => {
    clearTimeout(timer);
    if (!res.writableFinished) cancel('client_disconnect');
  });

  runWithDeadline(controller.signal, deadlineAt, () => next());
};
