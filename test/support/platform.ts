import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { connect } from 'amqplib';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { configureApi } from '../../src/bootstrap';
import { hmacHeader } from '../../src/channels/signatures';
import type { DeliveryDto } from '../../src/delivery/delivery.controller';
import { PrismaService } from '../../src/infra/prisma.service';
import { RedisService } from '../../src/infra/redis.service';
import { allQueues, assertTopology } from '../../src/messaging/topology';
import type { NotificationDto } from '../../src/notifications/dto';
import { WorkerModule } from '../../src/worker.module';
import { MOCK_SECRET, testConfig } from './env';
import { TestIssuer, type TokenOptions } from './tokens';

type Method = 'get' | 'post' | 'put';

/** Runs the real API and worker against real PostgreSQL, RabbitMQ and Redis. */
export class Platform {
  api!: NestExpressApplication;
  worker?: INestApplication | undefined;

  private constructor(
    readonly issuer: TestIssuer,
    private readonly overrides: Record<string, string>,
  ) {}

  static async start(options: { worker?: boolean; env?: Record<string, string> } = {}): Promise<Platform> {
    const issuer = await TestIssuer.create();
    const platform = new Platform(issuer, {
      JWT_JWKS_URI: '',
      JWT_JWKS_FILE: issuer.jwksFile,
      ...options.env,
    });
    const config = testConfig(platform.overrides);
    const module = await Test.createTestingModule({ imports: [AppModule.forRoot(config)] }).compile();
    platform.api = module.createNestApplication<NestExpressApplication>({ rawBody: true, logger: false });
    configureApi(platform.api, config);
    await platform.api.listen(0, '127.0.0.1');
    await platform.reset();
    if (options.worker !== false) await platform.startWorker();
    return platform;
  }

  async startWorker(env: Record<string, string> = {}): Promise<INestApplication> {
    const config = testConfig({ ...this.overrides, ...env });
    const module = await Test.createTestingModule({ imports: [WorkerModule.forRoot(config)] }).compile();
    const worker = module.createNestApplication({ logger: false });
    await worker.listen(0, '127.0.0.1');
    this.worker = worker;
    return worker;
  }

  async stopWorker(): Promise<void> {
    await this.worker?.close();
    this.worker = undefined;
  }

  async stop(): Promise<void> {
    await this.stopWorker();
    await this.api.close();
  }

  get db(): PrismaService {
    return this.api.get(PrismaService);
  }

  async reset(): Promise<void> {
    await this.db.$executeRaw`TRUNCATE tenants, templates, notifications, delivery_attempts, status_changes,
      idempotency_records, outbox_events, processed_events, webhook_receipts, daily_stats CASCADE`;
    await this.api.get(RedisService).client.flushdb();
    const config = testConfig(this.overrides);
    const connection = await connect(config.RABBITMQ_URL);
    const channel = await connection.createChannel();
    await assertTopology(channel, config.RETRY_DELAYS_MS);
    for (const queue of allQueues(config.RETRY_DELAYS_MS)) await channel.purgeQueue(queue);
    await connection.close();
  }

  async call(
    method: Method,
    path: string,
    who: TokenOptions = {},
    options: { body?: object | string; headers?: Record<string, string> } = {},
  ) {
    const token = await this.issuer.token(who);
    const call = request(this.api.getHttpServer())[method](path);
    return call.set({ Authorization: `Bearer ${token}`, ...options.headers }).send(options.body);
  }

  /** Creates a notification and fails the test unless it was accepted. */
  async notify(body: Record<string, unknown> = {}, who: TokenOptions = {}): Promise<NotificationDto> {
    const token = await this.issuer.token(who);
    const res = await request(this.api.getHttpServer())
      .post('/api/v1/notifications')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', randomUUID())
      .send({ ...email(), ...body });
    if (res.status !== 202) throw new Error(`Expected 202, got ${res.status}: ${res.text}`);
    return res.body as NotificationDto;
  }

  async delivery(id: string, who: TokenOptions = {}): Promise<DeliveryDto> {
    const token = await this.issuer.token(who);
    const res = await request(this.api.getHttpServer())
      .get(`/api/v1/delivery/${id}`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    return res.body as DeliveryDto;
  }

  async waitForStatus(id: string, status: string, who: TokenOptions = {}): Promise<DeliveryDto> {
    return until(
      () => this.delivery(id, who),
      (d) => d.status === status,
    );
  }

  /** The id our mock provider returned for the latest successful attempt. */
  async providerMessage(id: string): Promise<{ provider: string; messageId: string }> {
    const row = await this.db.deliveryAttempt.findFirstOrThrow({
      where: { notificationId: id, outcome: 'SENT' },
      orderBy: { attempt: 'desc' },
    });
    return { provider: row.provider!, messageId: row.providerMessageId! };
  }

  receipt(provider: string, events: object[], options: { secret?: string; time?: number } = {}) {
    const body = JSON.stringify(events);
    const time = options.time ?? Math.floor(Date.now() / 1000);
    return request(this.api.getHttpServer())
      .post(`/api/v1/webhooks?provider=${provider}`)
      .set('Content-Type', 'application/json')
      .set('X-Mock-Signature', hmacHeader(options.secret ?? MOCK_SECRET, body, time))
      .send(body);
  }
}

export const email = () => ({
  channel: 'EMAIL',
  recipient: 'asha@example.com',
  subject: 'Hello',
  body: '<p>Hi</p>',
});

export const receiptFor = (messageId: string, outcome: 'delivered' | 'failed' = 'delivered') => ({
  eventId: randomUUID(),
  messageId,
  outcome,
  occurredAt: new Date().toISOString(),
});

export async function until<T>(
  read: () => Promise<T> | T,
  done: (value: T) => boolean,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`Timed out. Last value: ${JSON.stringify(value)}`);
    await sleep(40);
  }
}
