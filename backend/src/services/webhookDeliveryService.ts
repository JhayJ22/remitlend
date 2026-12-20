import logger from '../utils/logger.js';
import { query } from '../db/connection.js';
import { getOutboundTraceparent } from '../utils/requestContext.js';
import { signWebhookPayload, getActiveSecret } from './webhookSigningService.js';
import { sendWebhookRequest } from './webhookEgress.js';

export interface WebhookDelivery {
  endpoint: string;
  payload: Record<string, unknown>;
  subscriberId: string;
}

export async function sendWebhook(delivery: WebhookDelivery): Promise<void> {
  const { endpoint, payload, subscriberId } = delivery;

  try {
    const secret = await getActiveSecret(subscriberId);

    if (!secret) {
      logger.warn('No active webhook secret found, delivery skipped', {
        subscriberId,
        endpoint,
      });
      return;
    }

    const { signature, timestamp } = signWebhookPayload(payload, secret);
    const payloadStr = JSON.stringify(payload);

    const response = await sendWebhookRequest(
      endpoint,
      payloadStr,
      {
        'Content-Type': 'application/json',
        'x-remitlend-signature': signature,
        'x-remitlend-timestamp': timestamp,
        'X-Consumer-Certified': 'false',
        // Continue the caller's trace (indexer pass or API request) into the
        // subscriber's logs (#414). Uses a child span so the delivery hop is
        // distinguishable from the work that triggered it.
        traceparent: getOutboundTraceparent(),
      },
      10_000,
    );

    if (!response.ok) {
      logger.warn('Webhook delivery failed', {
        subscriberId,
        endpoint,
        statusCode: response.status,
        statusText: response.statusText,
      });
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }

    logger.info('Webhook delivered successfully', {
      subscriberId,
      endpoint,
      statusCode: response.status,
    });
  } catch (error) {
    logger.error('Failed to send webhook', {
      subscriberId,
      endpoint,
      error,
    });
    throw error;
  }
}

export async function sendWebhookAsync(delivery: WebhookDelivery): Promise<void> {
  setImmediate(() => {
    sendWebhook(delivery).catch((error) => {
      logger.error('Async webhook delivery failed', {
        subscriberId: delivery.subscriberId,
        endpoint: delivery.endpoint,
        error,
      });
    });
  });
}

/**
 * Incident-scoped delivery reader used by incident evidence bundles (#867).
 *
 * Returns bounded metadata for webhook deliveries linked to an incident
 * reference — read-only; payloads are intentionally excluded.
 */
export const webhookDeliveryService = {
  async getIncidentReferences(
    incidentRef: string,
  ): Promise<Array<Record<string, unknown>>> {
    const result = await query(
      `SELECT id, subscription_id, event_type, delivered_at, attempts, status
         FROM webhook_deliveries
        WHERE incident_ref = $1
        ORDER BY delivered_at DESC NULLS LAST
        LIMIT 50`,
      [incidentRef],
    );
    return result.rows as Array<Record<string, unknown>>;
  },
};
