import { jest } from '@jest/globals';

type MockQueryResult = { rows: unknown[]; rowCount?: number };
const mockQuery: jest.MockedFunction<
  (text: string, params?: unknown[]) => Promise<MockQueryResult>
> = jest.fn();

jest.unstable_mockModule('../db/connection.js', () => ({
  default: { query: mockQuery },
  query: mockQuery,
  getClient: jest.fn(),
  closePool: jest.fn(),
  withTransaction: jest.fn(),
}));

class EgressPolicyViolation extends Error {}
jest.unstable_mockModule('../services/webhookEgress.js', () => ({
  validateWebhookUrl: jest.fn().mockResolvedValue(undefined),
  EgressPolicyViolation,
}));

const { WebhookService, redactFailureSummary } = await import('../services/webhookService.js');
const {
  listWebhookDeadLetterQueue,
  reprocessWebhookDeadLetter,
  bulkReprocessWebhookDeadLetters,
} = await import('../controllers/webhookDeadLetterController.js');
const { webhookDeadLetterReprocessedCounter } = await import('../middleware/metrics.js');

function makeRes() {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
  };
  return res;
}

async function counterValue(webhookId: string, eventType: string): Promise<number> {
  const metric = await webhookDeadLetterReprocessedCounter.get();
  return (
    metric.values.find(
      (entry) =>
        entry.labels.webhook_id === webhookId && entry.labels.event_type === eventType,
    )?.value ?? 0
  );
}

describe('webhook dead-letter and re-drive', () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    jest.clearAllMocks();
    global.fetch = originalFetch;
  });

  it('redacts urls and long tokens from failure summaries', () => {
    const out = redactFailureSummary(
      `connect failed https://x.example/hook?t=abc ${'a'.repeat(40)}`,
    );
    expect(out).not.toContain('https://');
    expect(out).not.toContain('aaaaaaaa');
  });

  it('dead-letters a delivery when retries are exhausted without changing the payload', async () => {
    global.fetch = (jest.fn() as jest.Mock<() => Promise<unknown>>).mockResolvedValue({
      ok: false,
      status: 500,
    }) as unknown as typeof fetch;
    mockQuery.mockResolvedValue({ rows: [], rowCount: 1 });

    await WebhookService.retryWebhookDelivery(
      1,
      2,
      'https://consumer.example',
      'secret',
      'evt-1',
      'LoanApproved',
      { eventId: 'evt-1' },
      3,
    );

    const [sql, params] = mockQuery.mock.calls[0]!;
    expect(sql).toContain('dead_lettered_at');
    expect(sql).not.toContain('payload');
    expect(params![6]).toBeInstanceOf(Date);
    expect(params![7]).toBe('Webhook returned status 500');
  });

  it('sends the stable event id and generation headers on retry', async () => {
    const fetchMock = jest.fn<(...args: unknown[]) => Promise<{ ok: boolean; status: number }>>();
    fetchMock.mockResolvedValue({ ok: true, status: 200 });
    global.fetch = fetchMock as unknown as typeof fetch;
    mockQuery.mockResolvedValue({ rows: [], rowCount: 1 });

    await WebhookService.retryWebhookDelivery(
      1,
      2,
      'https://consumer.example',
      'rotated-secret',
      'evt-1',
      'LoanApproved',
      { eventId: 'evt-1' },
      0,
      3,
    );

    const init = fetchMock.mock.calls[0]![1] as { headers: Record<string, string> };
    expect(init.headers['x-remitlend-event-id']).toBe('evt-1');
    expect(init.headers['x-remitlend-delivery-generation']).toBe('3');
    expect(init.headers['x-remitlend-signature']).toMatch(/^sha256=/);
  });

  it('re-drives a dead-lettered delivery and bumps the generation', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: 7, event_id: 'evt-7', delivery_generation: 2 }],
      rowCount: 1,
    });
    const result = await WebhookService.redriveDeadLetter(7, 'GADMIN');
    expect(result).toEqual({ deliveryId: 7, eventId: 'evt-7', generation: 2 });
    expect(mockQuery.mock.calls[0]![0]).toContain('dead_lettered_at IS NOT NULL');
  });

  it('rejects duplicate or concurrent re-drives when the conditional update matches nothing', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 7, event_id: 'evt-7', delivery_generation: 2 }] })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 });
    const [a, b] = [
      await WebhookService.redriveDeadLetter(7, 'GADMIN'),
      await WebhookService.redriveDeadLetter(7, 'GADMIN2'),
    ];
    expect(a).not.toBeNull();
    expect(b).toBeNull();
  });

  it('lists dead-lettered webhooks with pagination metadata (#748)', async () => {
    mockQuery.mockReset();
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          id: 11,
          subscription_id: 9,
          event_id: 'evt-11',
          event_type: 'LoanApproved',
          attempt_count: 5,
          delivery_generation: 1,
          last_status_code: 500,
          dead_letter_reason: 'Webhook returned status 500',
          dead_lettered_at: new Date('2026-01-01T00:00:00Z'),
          last_redriven_at: null,
          last_redriven_by: null,
          total_count: '5',
        },
      ],
    });

    const res = makeRes();
    await listWebhookDeadLetterQueue(
      { query: { limit: '1', page: '2' } } as unknown as Parameters<
        typeof listWebhookDeadLetterQueue
      >[0],
      res as unknown as Parameters<typeof listWebhookDeadLetterQueue>[1],
    );

    const [sql, params] = mockQuery.mock.calls[0]!;
    expect(sql).toContain('COUNT(*) OVER()');
    expect(sql).toContain('LIMIT $1 OFFSET $2');
    expect(params).toEqual([1, 1]);
    const data = (res.body as { data: { items: unknown[]; pagination: Record<string, unknown> } }).data;
    expect(data.items).toHaveLength(1);
    expect(data.items[0]).not.toHaveProperty('total_count');
    expect(data.pagination).toMatchObject({
      page: 2,
      limit: 1,
      offset: 1,
      total: 5,
      totalPages: 5,
      hasNextPage: true,
      hasPreviousPage: true,
    });
  });

  it('reprocesses a single dead-lettered delivery and increments the counter (#748)', async () => {
    mockQuery.mockReset();
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          id: 7,
          event_id: 'evt-7',
          event_type: 'LoanApproved',
          subscription_id: 9,
          delivery_generation: 2,
        },
      ],
      rowCount: 1,
    });
    const before = await counterValue('9', 'LoanApproved');
    const res = makeRes();
    await reprocessWebhookDeadLetter(
      {
        params: { id: '7' },
        user: { publicKey: 'GADMIN' },
      } as unknown as Parameters<typeof reprocessWebhookDeadLetter>[0],
      res as unknown as Parameters<typeof reprocessWebhookDeadLetter>[1],
    );

    expect(res.statusCode).toBe(202);
    expect(res.body).toEqual({
      success: true,
      data: {
        deliveryId: 7,
        eventId: 'evt-7',
        eventType: 'LoanApproved',
        webhookId: '9',
        generation: 2,
      },
    });
    const [sql, params] = mockQuery.mock.calls[0]!;
    expect(sql).toContain('dead_lettered_at IS NOT NULL');
    expect(sql).toContain('attempt_count = 0');
    expect(params![0]).toEqual([7]);
    expect(await counterValue('9', 'LoanApproved')).toBe(before + 1);
  });

  it('returns 409 when the delivery is not dead-lettered', async () => {
    mockQuery.mockReset();
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 });
    const res = makeRes();
    await reprocessWebhookDeadLetter(
      {
        params: { id: '404' },
        user: { publicKey: 'GADMIN' },
      } as unknown as Parameters<typeof reprocessWebhookDeadLetter>[0],
      res as unknown as Parameters<typeof reprocessWebhookDeadLetter>[1],
    );
    expect(res.statusCode).toBe(409);
  });

  it('bulk-reprocesses up to 100 deliveries and increments the counter per event (#748)', async () => {
    mockQuery.mockReset();
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          id: 7,
          event_id: 'evt-7',
          event_type: 'LoanRepaid',
          subscription_id: 9,
          delivery_generation: 2,
        },
        {
          id: 8,
          event_id: 'evt-8',
          event_type: 'LoanRepaid',
          subscription_id: 9,
          delivery_generation: 1,
        },
      ],
      rowCount: 2,
    });
    const before = await counterValue('9', 'LoanRepaid');
    const res = makeRes();
    await bulkReprocessWebhookDeadLetters(
      {
        body: { ids: [7, 8] },
        user: { publicKey: 'GADMIN' },
      } as unknown as Parameters<typeof bulkReprocessWebhookDeadLetters>[0],
      res as unknown as Parameters<typeof bulkReprocessWebhookDeadLetters>[1],
    );

    expect(res.statusCode).toBe(202);
    expect(res.body).toMatchObject({
      success: true,
      data: { requested: 2, reprocessed: 2, skipped: 0, notFound: [] },
    });
    expect(mockQuery.mock.calls[0]![1]![0]).toEqual([7, 8]);
    expect(await counterValue('9', 'LoanRepaid')).toBe(before + 2);
  });

  it('rejects a bulk reprocess with more than 100 ids', async () => {
    mockQuery.mockReset();
    const ids = Array.from({ length: 101 }, (_, index) => index + 1);
    const res = makeRes();
    await bulkReprocessWebhookDeadLetters(
      {
        body: { ids },
        user: { publicKey: 'GADMIN' },
      } as unknown as Parameters<typeof bulkReprocessWebhookDeadLetters>[0],
      res as unknown as Parameters<typeof bulkReprocessWebhookDeadLetters>[1],
    );
    expect(res.statusCode).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});
