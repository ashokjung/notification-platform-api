import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from 'pg';
import { ProviderRegistry } from '../../src/channels/provider.registry';
import type { MockProvider } from '../../src/channels/providers/mock.provider';
import { migrate } from '../../src/cli/migrate';
import { DeliveryProcessor } from '../../src/delivery/delivery.processor';
import { ReconcilerService } from '../../src/delivery/reconciler.service';
import { IntervalLoop } from '../../src/infra/interval';
import { PrismaService } from '../../src/infra/prisma.service';
import { RedisService } from '../../src/infra/redis.service';
import { createEvent } from '../../src/messaging/events';
import { OutboxRelay } from '../../src/messaging/outbox.relay';
import { RabbitService } from '../../src/messaging/rabbit.service';
import { DispatcherService } from '../../src/notifications/dispatcher.service';
import { AdmissionService } from '../../src/notifications/admission.service';
import { TEST_DATABASE_URL, TEST_RABBITMQ_URL } from '../support/env';
import { FlakyProxy } from '../support/flaky-proxy';
import { Platform, email, receiptFor, until } from '../support/platform';

describe('failure recovery', () => {
  let p: Platform;
  beforeAll(async () => {
    p = await Platform.start({ worker: false });
  });
  afterAll(() => p.stop());
  beforeEach(() => p.reset());
  afterEach(async () => {
    jest.restoreAllMocks();
    await p.stopWorker();
  });

  /**
   * A worker whose background loops never run, so that each step is driven by hand. A long interval is
   * not enough: every loop also runs once at startup, which races with the test on a slow machine.
   */
  const startManualWorker = () => {
    jest.spyOn(IntervalLoop.prototype, 'start').mockReturnValue(undefined);
    return p.startWorker();
  };

  it('accepts work while no worker is running and sends it once one starts', async () => {
    const n = await p.notify();
    expect((await p.delivery(n.id)).status).toBe('ACCEPTED');
    await p.startWorker();
    await p.waitForStatus(n.id, 'SENT');
  });

  it('keeps events in the outbox when the broker does not confirm them', async () => {
    const worker = await startManualWorker();
    await p.notify();
    const rabbit = worker.get(RabbitService);
    const relay = worker.get(OutboxRelay);
    const pending = () => p.db.outboxEvent.count({ where: { publishedAt: null } });
    expect(await pending()).toBe(1);
    jest.spyOn(rabbit, 'publish').mockResolvedValueOnce([]);
    await relay.relayOnce();
    expect(await pending()).toBe(1);
    jest.spyOn(rabbit, 'publish').mockRejectedValueOnce(new Error('connection lost'));
    await expect(relay.relayOnce()).rejects.toThrow('connection lost');
    expect(await pending()).toBe(1);
    await relay.relayOnce();
    expect(await pending()).toBe(0);
  });

  it('insists that work reaches a queue but lets other events have no subscriber', async () => {
    const worker = await startManualWorker();
    const id = randomUUID();
    const send = (routingKey: string) =>
      worker.get(RabbitService).publish([{ id, routingKey, envelope: {} }]);
    expect(await send('notification.queued.fax.normal')).toEqual([]);
    expect(await send('notification.processing-started.email.normal')).toEqual([id]);
  });

  it('survives a broker outage: accepts work throughout, then reconnects and catches up', async () => {
    const proxy = await FlakyProxy.to(TEST_RABBITMQ_URL);
    try {
      const worker = await p.startWorker({ RABBITMQ_URL: proxy.url });
      const rabbit = worker.get(RabbitService);
      const first = await p.notify();
      await p.waitForStatus(first.id, 'SENT');

      proxy.goDown();
      await until(
        () => rabbit.connected,
        (c) => !c,
      );
      const second = await p.notify();
      await sleep(300);
      expect((await p.delivery(second.id)).status).not.toBe('SENT');

      proxy.comeBack();
      await p.waitForStatus(second.id, 'SENT');
    } finally {
      await p.stopWorker();
      proxy.close();
    }
  });

  it('recovers a notification whose worker died in the middle of a send', async () => {
    const worker = await p.startWorker();
    const n = await p.notify({ hold: true });
    await p.db.notification.update({
      where: { id: n.id },
      data: { status: 'PROCESSING', attempts: 1, leaseUntil: new Date(Date.now() - 1000) },
    });
    expect(await worker.get(ReconcilerService).recoverExpiredLeases()).toBe(1);
    const d = await p.waitForStatus(n.id, 'SENT');
    expect(d.attempts).toMatchObject([
      { attempt: 1, outcome: 'UNKNOWN', errorCode: 'WORKER_LOST' },
      { attempt: 2, outcome: 'SENT' },
    ]);
  });

  it('leaves live leases alone, and a worker that lost its lease changes nothing', async () => {
    const worker = await p.startWorker();
    const reconciler = worker.get(ReconcilerService);
    const provider = worker.get(ProviderRegistry).forChannel('EMAIL')[0] as MockProvider;
    let release!: () => void;
    const slow = new Promise<{ messageId: string }>((resolve) => {
      release = () => resolve({ messageId: 'late-message' });
    });
    jest.spyOn(provider, 'send').mockReturnValueOnce(slow);
    const n = await p.notify();
    await p.waitForStatus(n.id, 'PROCESSING');
    expect(await reconciler.recoverExpiredLeases()).toBe(0);

    await p.db.notification.update({ where: { id: n.id }, data: { leaseUntil: new Date(0) } });
    expect(await reconciler.recoverExpiredLeases()).toBe(1);
    release();
    const d = await p.waitForStatus(n.id, 'SENT');
    expect(d.attempts.map((a) => a.outcome)).toEqual(['UNKNOWN', 'SENT']);
    expect((await p.providerMessage(n.id)).messageId).not.toBe('late-message');
  });

  it('re-emits a queued notification whose message was lost', async () => {
    const worker = await p.startWorker();
    const n = await p.notify({ hold: true });
    await p.db
      .$executeRaw`UPDATE notifications SET status = 'QUEUED', updated_at = now() - interval '1 hour'`;
    expect(await worker.get(ReconcilerService).requeueStale()).toBe(1);
    await p.waitForStatus(n.id, 'SENT');
    expect(await worker.get(ReconcilerService).requeueStale()).toBe(0);
  });

  it('applies a receipt that arrived before the send was recorded', async () => {
    const worker = await p.startWorker();
    const provider = worker.get(ProviderRegistry).forChannel('EMAIL')[0] as MockProvider;
    jest.spyOn(provider, 'send').mockImplementationOnce(async () => {
      expect((await p.receipt('mock-email', [receiptFor('early-1')])).status).toBe(204);
      return { messageId: 'early-1' };
    });
    const n = await p.notify();
    await p.waitForStatus(n.id, 'DELIVERED');
  });

  it('applies receipts left over from a race when the reconciler runs', async () => {
    const worker = await p.startWorker();
    const n = await p.notify();
    await p.waitForStatus(n.id, 'SENT');
    const { provider, messageId } = await p.providerMessage(n.id);
    await p.db.webhookReceipt.create({
      data: {
        id: randomUUID(),
        provider,
        providerEventId: 'e1',
        providerMessageId: messageId,
        outcome: 'delivered',
        occurredAt: new Date(),
      },
    });
    await worker.get(ReconcilerService).applyWaitingReceipts();
    expect((await p.delivery(n.id)).status).toBe('DELIVERED');
  });

  it('records the outcome even if the database fails briefly after the send', async () => {
    const worker = await startManualWorker();
    const n = await p.notify({ hold: true });
    await p.db.notification.update({ where: { id: n.id }, data: { status: 'QUEUED' } });
    const db = worker.get(PrismaService);
    const provider = worker.get(ProviderRegistry).forChannel('EMAIL')[0] as MockProvider;
    const send = jest.spyOn(provider, 'send').mockImplementationOnce(() => {
      jest.spyOn(db, '$transaction').mockRejectedValueOnce(new Error('connection reset'));
      return Promise.resolve({ messageId: 'm-1' });
    });
    await worker
      .get(DeliveryProcessor)
      .handle(
        createEvent(
          'NotificationQueued',
          { tenantId: 'acme', correlationId: 'c' },
          { notificationId: n.id, channel: 'EMAIL', priority: 'NORMAL', attempt: 1 },
        ),
      );
    expect((await p.delivery(n.id)).status).toBe('SENT');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('requeues a message when its handler fails unexpectedly', async () => {
    const worker = await p.startWorker();
    const db = worker.get(PrismaService);
    const real = db.$transaction.bind(db) as (...args: unknown[]) => Promise<unknown>;
    let failures = 0;
    jest.spyOn(db, '$transaction').mockImplementation(((...args: unknown[]) => {
      // Fail the first claim, which is the only transaction opened by the processor.
      const fromProcessor = new Error().stack?.includes('delivery.processor');
      return fromProcessor && failures++ === 0 ? Promise.reject(new Error('db down')) : real(...args);
    }) as never);
    const n = await p.notify();
    await p.waitForStatus(n.id, 'SENT');
    expect(failures).toBeGreaterThan(1);
  });

  it('shares the queues fairly between a large and a small tenant', async () => {
    await p.db.tenant.createMany({
      data: [
        { id: 'big', maxInFlight: 10 },
        { id: 'small', maxInFlight: 10 },
      ],
    });
    const worker = await startManualWorker();
    const { recipient: _, ...content } = email();
    await p.call(
      'post',
      '/api/v1/notifications/bulk',
      { tenant: 'big' },
      {
        body: { ...content, recipients: Array.from({ length: 200 }, () => ({ recipient: 'a@example.com' })) },
        headers: { 'Idempotency-Key': 'b' },
      },
    );
    const small = await p.notify({}, { tenant: 'small' });

    const dispatcher = worker.get(DispatcherService);
    expect(await dispatcher.dispatchOnce()).toBe(11); // ten for big, and small is not kept waiting
    expect((await p.delivery(small.id, { tenant: 'small' })).status).toBe('QUEUED');
    expect(await dispatcher.dispatchOnce()).toBe(0); // big is at its limit until something finishes
    await p.db.notification.updateMany({
      where: { tenantId: 'big', status: 'QUEUED' },
      data: { status: 'SENT' },
    });
    expect(await dispatcher.dispatchOnce()).toBe(10);
  });

  it('dispatches quickly from a deep backlog even when table statistics are out of date', async () => {
    const worker = await startManualWorker();
    await p.db.tenant.create({ data: { id: 'acme', maxInFlight: 1000 } });
    const insert = (tenant: string, status: string, count: number) =>
      p.db.$executeRaw`
        INSERT INTO notifications (id, tenant_id, channel, priority, status, recipient, body,
                                   correlation_id, created_by, due_at, max_attempts, updated_at)
        SELECT gen_random_uuid(), ${tenant}, 'EMAIL', 'BULK', ${status}::"NotificationStatus",
               'a@example.com', 'x', 'c', 'u', now() - interval '1 minute', 3, now()
        FROM generate_series(1, ${count}::int)`;
    // An ordinary morning: statistics say everything was delivered, then a burst arrives.
    await insert('globex', 'DELIVERED', 3000);
    await p.db.$executeRaw`ANALYZE notifications`;
    await insert('acme', 'ACCEPTED', 5000);
    await insert('acme', 'QUEUED', 250);
    const startedAt = performance.now();
    expect(await worker.get(DispatcherService).dispatchOnce()).toBe(200);
    expect(await worker.get(DispatcherService).dispatchOnce()).toBe(200);
    expect(performance.now() - startedAt).toBeLessThan(3000); // as one joined statement this took 50 s
  });

  it('dispatches by priority within a tenant', async () => {
    await p.db.tenant.create({ data: { id: 'acme', maxInFlight: 2 } });
    const worker = await startManualWorker();
    await p.notify({ priority: 'BULK' });
    await p.notify({ priority: 'NORMAL' });
    const otp = await p.notify({ priority: 'HIGH' });
    await worker.get(DispatcherService).dispatchOnce();
    expect((await p.delivery(otp.id)).status).toBe('QUEUED');
    expect(await p.db.notification.count({ where: { priority: 'BULK', status: 'ACCEPTED' } })).toBe(1);
  });

  it('keeps accepting requests while Redis is unavailable', async () => {
    const { client } = p.api.get(RedisService);
    jest.spyOn(client, 'get').mockRejectedValue(new Error('down'));
    jest.spyOn(client, 'set').mockRejectedValue(new Error('down'));
    jest.spyOn(client, 'eval').mockRejectedValue(new Error('down'));
    jest.spyOn(client, 'multi').mockImplementation(() => {
      throw new Error('down');
    });
    expect((await p.notify()).status).toBe('ACCEPTED');
  });

  it('sheds load once a tenant has too much waiting', async () => {
    const limited = await Platform.start({ worker: false, env: { TENANT_MAX_BACKLOG: '2' } });
    try {
      await limited.notify();
      await limited.api.get(RedisService).client.flushdb(); // the count is cached for five seconds
      await limited.notify();
      await limited.api.get(RedisService).client.flushdb();
      await expect(limited.api.get(AdmissionService).admit('acme', 1)).rejects.toMatchObject({
        status: 429,
        code: 'BACKLOG_FULL',
      });
    } finally {
      await limited.stop();
    }
  });

  it('purges old bookkeeping and refreshes gauges', async () => {
    const worker = await p.startWorker();
    const n = await p.notify();
    await p.waitForStatus(n.id, 'SENT');
    await until(
      () => p.db.outboxEvent.count({ where: { publishedAt: null } }),
      (c) => c === 0,
    );
    const reconciler = worker.get(ReconcilerService);
    await reconciler.purge();
    expect(await p.db.outboxEvent.count()).toBeGreaterThan(0); // recent rows stay
    await p.db.outboxEvent.updateMany({ data: { publishedAt: new Date(0) } });
    await p.db.idempotencyRecord.updateMany({ data: { expiresAt: new Date(0) } });
    await reconciler.purge();
    expect(await p.db.outboxEvent.count()).toBe(0);
    expect(await p.db.idempotencyRecord.count()).toBe(0);
    expect(await p.db.notification.count()).toBe(1);
    await reconciler.refreshGauges();
  });

  it('reports the worker as not ready without the broker', async () => {
    const worker = await p.startWorker();
    const url = await worker.getUrl();
    expect((await fetch(`${url}/health/ready`)).status).toBe(200);
    jest.spyOn(worker.get(RabbitService), 'connected', 'get').mockReturnValue(false);
    const res = await fetch(`${url}/health/ready`);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ checks: { database: 'up', broker: 'down' } });
    expect((await fetch(`${url}/health/live`)).status).toBe(200);
  });
});

describe('migration runner', () => {
  const schema = `m_${randomUUID().slice(0, 8)}`;
  const url = `${TEST_DATABASE_URL}?options=${encodeURIComponent(`-c search_path=${schema}`)}`;
  const quiet = () => undefined;
  let db: Client;
  let dir: string;
  const add = (name: string, sql: string) => {
    mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, name, 'migration.sql'), sql);
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'migrations-'));
    db = new Client({ connectionString: TEST_DATABASE_URL });
    await db.connect();
    await db.query(`CREATE SCHEMA ${schema}`);
  });
  afterAll(async () => {
    await db.query(`DROP SCHEMA ${schema} CASCADE`);
    await db.end();
  });

  it('applies each migration once, in order, even when several pods start together', async () => {
    add('1_a', 'CREATE TABLE a (id int)');
    add('2_b', 'ALTER TABLE a ADD COLUMN b int');
    const runs = await Promise.all([1, 2, 3].map(() => migrate(url, dir, quiet)));
    expect(runs.flat().sort()).toEqual(['1_a', '2_b']);
  });

  it('rolls back a broken migration completely', async () => {
    add('3_c', 'CREATE TABLE c (id int); SELECT nope');
    await expect(migrate(url, dir, quiet)).rejects.toThrow('Migration 3_c failed');
    const { rows } = await db.query(`SELECT to_regclass('${schema}.c') AS found`);
    expect(rows[0].found).toBeNull();
    add('3_c', 'CREATE TABLE c (id int)');
    expect(await migrate(url, dir, quiet)).toEqual(['3_c']);
  });

  it('refuses a migration that was edited after it ran', async () => {
    add('1_a', 'CREATE TABLE a (id bigint)');
    await expect(migrate(url, dir, quiet)).rejects.toThrow('edited after it was applied');
  });
});
