import type { Channel } from '@prisma/client';
import { connect } from 'amqplib';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { ProviderError } from '../../src/channels/provider';
import { ProviderRegistry } from '../../src/channels/provider.registry';
import type { MockProvider } from '../../src/channels/providers/mock.provider';
import { drainDeadLetters } from '../../src/cli/dlq';
import { createEvent, routingKey, type EventEnvelope } from '../../src/messaging/events';
import { DEAD_LETTER_QUEUE, EVENTS_EXCHANGE, workQueue } from '../../src/messaging/topology';
import { TEST_RABBITMQ_URL } from '../support/env';
import { Platform, email, receiptFor, until } from '../support/platform';

describe('delivery pipeline', () => {
  let p: Platform;
  beforeAll(async () => {
    p = await Platform.start();
  });
  afterAll(() => p.stop());
  beforeEach(() => p.reset());
  afterEach(() => jest.restoreAllMocks());

  const provider = (channel: Channel = 'EMAIL', index = 0) =>
    p.worker!.get(ProviderRegistry).forChannel(channel)[index] as MockProvider;
  const statuses = (d: { timeline: { status: string }[] }) => d.timeline.map((t) => t.status);

  async function publish(event: EventEnvelope | string, key?: string, times = 1): Promise<void> {
    const connection = await connect(TEST_RABBITMQ_URL);
    const channel = await connection.createConfirmChannel();
    const content = Buffer.from(typeof event === 'string' ? event : JSON.stringify(event));
    for (let i = 0; i < times; i++)
      channel.publish(EVENTS_EXCHANGE, key ?? routingKey(event as EventEnvelope), content, {
        persistent: true,
      });
    await channel.waitForConfirms();
    await connection.close();
  }

  async function depth(queue: string): Promise<number> {
    const connection = await connect(TEST_RABBITMQ_URL);
    const channel = await connection.createChannel();
    const { messageCount } = await channel.checkQueue(queue);
    await connection.close();
    return messageCount;
  }

  describe('states', () => {
    it.each([
      ['EMAIL', 'asha@example.com', 'mock-email'],
      ['SMS', '+919812345678', 'mock-sms'],
      ['PUSH', 'device-token-1234567890', 'mock-push'],
    ])(
      '%s goes from accepted to sent, and to delivered only on a receipt',
      async (channel, recipient, name) => {
        const n = await p.notify({ channel, recipient });
        const sent = await p.waitForStatus(n.id, 'SENT');
        expect(statuses(sent)).toEqual(['ACCEPTED', 'QUEUED', 'PROCESSING', 'SENT']);
        expect(sent.deliveryConfirmed).toBe(false);
        expect(sent.attempts).toMatchObject([{ attempt: 1, provider: name, outcome: 'SENT' }]);

        const { messageId } = await p.providerMessage(n.id);
        expect((await p.receipt(name, [receiptFor(messageId)])).status).toBe(204);
        const delivered = await p.delivery(n.id);
        expect(delivered).toMatchObject({ status: 'DELIVERED', deliveryConfirmed: true });
      },
    );

    it('marks a sent message as failed when the provider reports a bounce', async () => {
      const n = await p.notify();
      await p.waitForStatus(n.id, 'SENT');
      const { messageId } = await p.providerMessage(n.id);
      await p.receipt('mock-email', [{ ...receiptFor(messageId, 'failed'), errorCode: 'MAILBOX_FULL' }]);
      const after = await p.call('get', `/api/v1/notifications/${n.id}`);
      expect(after.body).toMatchObject({ status: 'FAILED', errorCode: 'MAILBOX_FULL' });
    });

    it('holds until send is called, and repeating send is harmless', async () => {
      const send = jest.spyOn(provider(), 'send');
      const n = await p.notify({ hold: true });
      await sleep(300);
      expect((await p.delivery(n.id)).status).toBe('ACCEPTED');
      await Promise.all([1, 2, 3].map(() => p.call('post', `/api/v1/notifications/${n.id}/send`)));
      await p.waitForStatus(n.id, 'SENT');
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('sends scheduled notifications when due, not before', async () => {
      const due = Date.now() + 1500;
      const n = await p.notify({ scheduledAt: new Date(due).toISOString() });
      expect(n.status).toBe('SCHEDULED');
      await sleep(600);
      expect((await p.delivery(n.id)).status).toBe('SCHEDULED');
      const sent = await p.waitForStatus(n.id, 'SENT');
      expect(Date.parse(sent.timeline.at(-1)!.at)).toBeGreaterThanOrEqual(due);
    });

    it('does not send what expired while waiting', async () => {
      const send = jest.spyOn(provider(), 'send');
      const n = await p.notify({ hold: true, expiresAt: new Date(Date.now() + 200).toISOString() });
      await sleep(250);
      await p.call('post', `/api/v1/notifications/${n.id}/send`);
      await p.waitForStatus(n.id, 'FAILED');
      expect((await p.call('get', `/api/v1/notifications/${n.id}`)).body.errorCode).toBe('EXPIRED');
      expect(send).not.toHaveBeenCalled();
    });
  });

  describe('retries', () => {
    it('retries a transient failure through the retry queue and succeeds', async () => {
      const failure = new ProviderError('transient', 'PROVIDER_UNAVAILABLE', 'down for asha@example.com');
      jest.spyOn(provider('EMAIL', 0), 'send').mockRejectedValueOnce(failure);
      jest.spyOn(provider('EMAIL', 1), 'send').mockRejectedValueOnce(failure);
      const n = await p.notify();
      const d = await p.waitForStatus(n.id, 'SENT');
      expect(statuses(d)).toEqual([
        'ACCEPTED',
        'QUEUED',
        'PROCESSING',
        'RETRY_SCHEDULED',
        'PROCESSING',
        'SENT',
      ]);
      expect(d.attempts.map((a) => a.outcome)).toEqual(['TRANSIENT_ERROR', 'SENT']);
      const row = await p.db.deliveryAttempt.findFirstOrThrow({
        where: { notificationId: n.id, attempt: 1 },
      });
      expect(row.errorMessage).toBe('down for a***@example.com');
    });

    it('stops after the maximum number of attempts, then allows an explicit resend', async () => {
      const spy = jest
        .spyOn(provider('SMS'), 'send')
        .mockRejectedValue(new ProviderError('transient', 'PROVIDER_UNAVAILABLE', 'down'));
      const n = await p.notify({ channel: 'SMS', recipient: '+919812345678', subject: undefined });
      const d = await p.waitForStatus(n.id, 'FAILED');
      expect(d.attempts).toHaveLength(3);
      await sleep(400);
      expect(spy).toHaveBeenCalledTimes(3);

      spy.mockRestore();
      expect((await p.call('post', `/api/v1/notifications/${n.id}/send`)).status).toBe(202);
      const again = await p.waitForStatus(n.id, 'SENT');
      expect(again.attempts.map((a) => a.attempt)).toEqual([1, 2, 3, 4]);
    });

    it('does not retry a permanent failure', async () => {
      const n = await p.notify({ recipient: 'permanent@example.com' });
      const d = await p.waitForStatus(n.id, 'FAILED');
      expect(d.attempts).toMatchObject([{ outcome: 'PERMANENT_ERROR', errorCode: 'INVALID_RECIPIENT' }]);
    });

    it('falls back to the second provider when the first definitely refused', async () => {
      const n = await p.notify({ recipient: 'primary-down@example.com' });
      const d = await p.waitForStatus(n.id, 'SENT');
      expect(d.attempts).toMatchObject([{ attempt: 1, provider: 'mock-email-backup' }]);
    });

    it('does not fall back after a timeout, because the first provider may have sent it', async () => {
      const backup = jest.spyOn(provider('EMAIL', 1), 'send');
      const n = await p.notify({ recipient: 'timeout@example.com' });
      const d = await p.waitForStatus(n.id, 'FAILED');
      expect(d.attempts.map((a) => a.outcome)).toEqual(['UNKNOWN', 'UNKNOWN', 'UNKNOWN']);
      expect(backup).not.toHaveBeenCalled();
    });

    it('can be cancelled while waiting for a retry', async () => {
      const n = await p.notify({ channel: 'SMS', recipient: '+919812340002', subject: undefined });
      await until(
        async () => (await p.call('post', `/api/v1/notifications/${n.id}/cancel`)).status,
        (s) => s === 200,
      );
      await sleep(500); // the retry message still arrives and must do nothing
      expect((await p.delivery(n.id)).status).toBe('CANCELLED');
    });
  });

  describe('duplicates', () => {
    it('sends once when the same message is delivered many times', async () => {
      const send = jest.spyOn(provider(), 'send');
      const n = await p.notify();
      await p.waitForStatus(n.id, 'SENT');
      const row = await p.db.outboxEvent.findFirstOrThrow({ where: { routingKey: { contains: 'queued' } } });
      await publish(row.envelope as unknown as EventEnvelope, undefined, 20);
      await until(
        () => depth(workQueue('EMAIL', 'NORMAL')),
        (d) => d === 0,
      );
      await sleep(300);
      expect(send).toHaveBeenCalledTimes(1);
      expect((await p.delivery(n.id)).attempts).toHaveLength(1);
    });

    it('sends once when copies of a message race before the first is processed', async () => {
      const send = jest.spyOn(provider(), 'send');
      const n = await p.notify({ hold: true });
      await p.db.notification.update({ where: { id: n.id }, data: { status: 'QUEUED' } });
      const event = createEvent(
        'NotificationQueued',
        { tenantId: 'acme', correlationId: 'c' },
        { notificationId: n.id, channel: 'EMAIL', priority: 'NORMAL', attempt: 1 },
      );
      await publish(event, undefined, 20);
      await p.waitForStatus(n.id, 'SENT');
      await sleep(300);
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('ignores a late copy of attempt 1 while attempt 2 is waiting', async () => {
      const send = jest.spyOn(provider(), 'send');
      const n = await p.notify({ hold: true });
      await p.db.notification.update({
        where: { id: n.id },
        data: { status: 'RETRY_SCHEDULED', attempts: 1, nextAttemptAt: new Date(Date.now() + 60_000) },
      });
      const message = (attempt: number) =>
        createEvent(
          'NotificationQueued',
          { tenantId: 'acme', correlationId: 'c' },
          { notificationId: n.id, channel: 'EMAIL', priority: 'NORMAL', attempt },
        );
      await publish(message(1), undefined, 5);
      await sleep(400);
      expect(send).not.toHaveBeenCalled(); // status alone would have allowed this
      await publish(message(2));
      const d = await p.waitForStatus(n.id, 'SENT');
      expect(d.attempts).toMatchObject([{ attempt: 2 }]);
    });

    it('ignores a message that names the wrong tenant', async () => {
      const send = jest.spyOn(provider(), 'send');
      const n = await p.notify({ hold: true });
      await p.db.notification.update({ where: { id: n.id }, data: { status: 'QUEUED' } });
      await publish(
        createEvent(
          'NotificationQueued',
          { tenantId: 'globex', correlationId: 'c' },
          { notificationId: n.id, channel: 'EMAIL', priority: 'NORMAL', attempt: 1 },
        ),
      );
      await sleep(400);
      expect(send).not.toHaveBeenCalled();
    });

    it('counts analytics exactly despite duplicate events', async () => {
      const n = await p.notify();
      await p.waitForStatus(n.id, 'SENT');
      const { messageId } = await p.providerMessage(n.id);
      await p.receipt('mock-email', [receiptFor(messageId)]);
      await until(
        () => p.db.outboxEvent.count({ where: { publishedAt: null } }),
        (c) => c === 0,
      );
      for (const row of await p.db.outboxEvent.findMany())
        await publish(row.envelope as unknown as EventEnvelope, row.routingKey, 5);

      const read = async () => (await p.call('get', '/api/v1/analytics?channel=EMAIL')).body;
      const expected = { accepted: 1, sent: 1, delivered: 1, failed: 0 };
      await until(read, (b) => b.channels[0]?.delivered >= 1);
      await sleep(500);
      const body = await read();
      expect(body.channels).toMatchObject([{ channel: 'EMAIL', ...expected, deliveryRate: 1 }]);
      expect(body.daily).toMatchObject([expected]);
      expect((await p.call('get', '/api/v1/analytics', { tenant: 'globex' })).body.channels).toEqual([]);
    });
  });

  describe('webhooks', () => {
    let messageId: string;
    let id: string;
    beforeEach(async () => {
      id = (await p.notify()).id;
      await p.waitForStatus(id, 'SENT');
      ({ messageId } = await p.providerMessage(id));
    });

    it('refuses forged, stale and unsigned requests', async () => {
      const event = [receiptFor(messageId)];
      const old = Math.floor(Date.now() / 1000) - 3600;
      expect((await p.receipt('mock-email', event, { secret: 'wrong' })).status).toBe(401);
      expect((await p.receipt('mock-email', event, { time: old })).status).toBe(401);
      const unsigned = await p.call('post', '/api/v1/webhooks?provider=mock-email', {}, { body: event });
      expect(unsigned).toMatchObject({ status: 401, body: { code: 'INVALID_SIGNATURE' } });
      expect((await p.delivery(id)).status).toBe('SENT');
    });

    it('applies a replayed receipt once', async () => {
      const event = [receiptFor(messageId)];
      for (let i = 0; i < 3; i++) expect((await p.receipt('mock-email', event)).status).toBe(204);
      expect(statuses(await p.delivery(id)).filter((s) => s === 'DELIVERED')).toHaveLength(1);
      expect(await p.db.webhookReceipt.count()).toBe(1);
      expect(await p.db.outboxEvent.count({ where: { routingKey: { contains: 'delivered' } } })).toBe(1);
    });

    it('never moves a delivered notification back to failed', async () => {
      await p.receipt('mock-email', [receiptFor(messageId)]);
      await p.receipt('mock-email', [receiptFor(messageId, 'failed')]);
      expect((await p.delivery(id)).status).toBe('DELIVERED');
    });

    it('does not let one provider confirm another provider’s message', async () => {
      expect((await p.receipt('mock-sms', [receiptFor(messageId)])).status).toBe(204);
      expect((await p.delivery(id)).status).toBe('SENT');
    });

    it('answers 404 for unknown providers and 400 for payloads it cannot read', async () => {
      expect((await p.receipt('nobody', [])).status).toBe(404);
      expect((await p.receipt('mock-email', [{ nonsense: true }])).status).toBe(400);
    });
  });

  describe('dead letters', () => {
    it('parks poison messages, keeps working, and replays on request', async () => {
      const key = 'notification.queued.email.normal';
      await publish('not json', key);
      await publish(JSON.stringify({ type: 'NotificationQueued', version: 99 }), key);
      await until(
        () => depth(DEAD_LETTER_QUEUE),
        (d) => d === 2,
      );
      const n = await p.notify();
      await p.waitForStatus(n.id, 'SENT'); // healthy traffic is unaffected

      const lines: string[] = [];
      const listed = await drainDeadLetters(TEST_RABBITMQ_URL, { limit: 10, replay: false }, (l) =>
        lines.push(l),
      );
      expect(listed).toEqual({ inspected: 2, replayed: 0, skipped: 2 });
      expect(lines[0]).toContain(`from=${workQueue('EMAIL', 'NORMAL')} reason=rejected`);
      await until(
        () => depth(DEAD_LETTER_QUEUE),
        (d) => d === 2,
      );

      const replayed = await drainDeadLetters(TEST_RABBITMQ_URL, { limit: 1, replay: true }, () => undefined);
      expect(replayed).toEqual({ inspected: 1, replayed: 1, skipped: 0 });
      await until(
        () => depth(DEAD_LETTER_QUEUE),
        (d) => d === 2,
      ); // still poison, so it comes back
    });

    it('refuses a valid event that is on the wrong queue', async () => {
      const event = createEvent(
        'NotificationSent',
        { tenantId: 'acme', correlationId: 'c' },
        { notificationId: randomUUID(), channel: 'EMAIL', priority: 'NORMAL', attempt: 1, provider: 'x' },
      );
      await publish(event, 'notification.queued.email.normal');
      const parked = await until(
        () => depth(DEAD_LETTER_QUEUE),
        (d) => d > 0,
      );
      expect(parked).toBe(1);
    });
  });

  it('processes a full bulk request without losing or duplicating anything', async () => {
    const send = jest.spyOn(provider(), 'send');
    const recipients = Array.from({ length: 500 }, (_, i) => ({ recipient: `u${i}@example.com` }));
    const { recipient: _, ...content } = email();
    const res = await p.call(
      'post',
      '/api/v1/notifications/bulk',
      {},
      {
        body: { ...content, recipients },
        headers: { 'Idempotency-Key': randomUUID() },
      },
    );
    expect(res.status).toBe(202);
    await until(
      () => p.db.notification.count({ where: { status: 'SENT' } }),
      (c) => c === 500,
      25_000,
    );
    expect(new Set(send.mock.calls.map(([m]) => m.recipient)).size).toBe(500);
    expect(send).toHaveBeenCalledTimes(500);
  });
});
