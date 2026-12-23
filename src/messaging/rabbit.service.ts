import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationShutdown,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { ROOT_CONTEXT, context, propagation, trace, SpanKind } from '@opentelemetry/api';
import {
  connect,
  type ChannelModel,
  type Channel,
  type ConfirmChannel,
  type ConsumeMessage,
  type RecoveringChannelModel,
} from 'amqplib';
import { setTimeout as sleep } from 'node:timers/promises';
import { metrics } from '../common/metrics';
import { runInContext } from '../common/request-context';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { PoisonMessageError, parseEnvelope, type EventEnvelope } from './events';
import { EVENTS_EXCHANGE, allQueues, assertTopology } from './topology';

export type EventHandler = (event: EventEnvelope) => Promise<void>;

interface Subscription {
  queue: string;
  prefetch: number;
  handler: EventHandler;
}

export interface OutgoingMessage {
  id: string;
  routingKey: string;
  envelope: unknown;
}

/** Commands to a worker must reach a queue. Other events may have no subscriber, which is fine. */
const MUST_ROUTE = /^notification\.(queued|retry-scheduled)\./;
const PUBLISH_TIMEOUT_MS = 5_000;
const SHUTDOWN_STEP_MS = 3_000;

@Injectable()
export class RabbitService implements OnModuleInit, OnModuleDestroy, OnApplicationShutdown {
  private readonly logger = new Logger(RabbitService.name);
  private readonly subscriptions: Subscription[] = [];
  private readonly inFlight = new Set<Promise<void>>();
  private connection?: RecoveringChannelModel;
  private publisher?: ConfirmChannel | undefined;
  private readonly returned = new Set<string>();
  private consumers: { channel: Channel; tag: string }[] = [];
  private stopping = false;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  /** Call from a constructor or onModuleInit; consumption starts at application bootstrap. */
  subscribe(queue: string, prefetch: number, handler: EventHandler): void {
    this.subscriptions.push({ queue, prefetch, handler });
  }

  get connected(): boolean {
    return this.publisher !== undefined;
  }

  async onModuleInit(): Promise<void> {
    this.connection = await connect(this.config.RABBITMQ_URL, {
      timeout: 5_000,
      recovery: {
        initialMaxRetries: 10,
        maxDelay: 15_000,
        setup: (model: ChannelModel) => this.setup(model),
      },
    });
    this.connection.on('error', (e) => this.logger.error(`RabbitMQ connection: ${e.message}`));
    this.connection.on('disconnect', () => {
      this.publisher = undefined;
      this.logger.warn('RabbitMQ disconnected; reconnecting');
    });
  }

  /** Runs after every successful connection, so topology and consumers survive a restart. */
  private async setup(model: ChannelModel): Promise<void> {
    const publisher = await model.createConfirmChannel();
    publisher.on('error', (e: Error) => this.logger.error(`Publisher channel: ${e.message}`));
    publisher.on('close', () => {
      if (this.publisher === publisher) this.publisher = undefined;
    });
    publisher.on('return', (msg: { properties: { messageId?: string } }) => {
      if (msg.properties.messageId) this.returned.add(msg.properties.messageId);
    });
    await assertTopology(publisher, this.config.RETRY_DELAYS_MS);

    this.consumers = [];
    for (const sub of this.subscriptions) {
      const channel = await model.createChannel();
      channel.on('error', (e: Error) => this.logger.error(`Channel ${sub.queue}: ${e.message}`));
      // The prefetch window is the concurrency limit: the broker stops sending
      // once this many messages are unacknowledged.
      await channel.prefetch(sub.prefetch);
      const { consumerTag } = await channel.consume(sub.queue, (msg) => {
        if (msg) this.track(this.process(channel, sub, msg));
      });
      this.consumers.push({ channel, tag: consumerTag });
    }
    this.publisher = publisher;
    this.logger.log(`RabbitMQ ready with ${this.subscriptions.length} consumers`);
  }

  /**
   * Publishes with confirms and returns the ids the broker took responsibility
   * for. Nacked, unroutable and timed-out messages are left out so the outbox
   * keeps them.
   */
  async publish(messages: OutgoingMessage[]): Promise<string[]> {
    const channel = this.publisher;
    if (!channel) throw new Error('RabbitMQ is not connected');
    const results = messages.map(
      (m) =>
        new Promise<string | null>((resolve) => {
          const timer = setTimeout(() => resolve(null), PUBLISH_TIMEOUT_MS);
          channel.publish(
            EVENTS_EXCHANGE,
            m.routingKey,
            Buffer.from(JSON.stringify(m.envelope)),
            {
              messageId: m.id,
              persistent: true,
              mandatory: MUST_ROUTE.test(m.routingKey),
              contentType: 'application/json',
            },
            (err) => {
              clearTimeout(timer);
              // For a mandatory message, basic.return always arrives before the confirm.
              const unroutable = this.returned.delete(m.id);
              if (unroutable) this.logger.error(`Unroutable event ${m.id} (${m.routingKey})`);
              resolve(err || unroutable ? null : m.id);
            },
          );
        }),
    );
    return (await Promise.all(results)).filter((id) => id !== null);
  }

  /** Ready-message counts, for the queue depth metric. */
  async queueDepths(): Promise<Record<string, number>> {
    const channel = this.publisher;
    if (!channel) return {};
    const depths: Record<string, number> = {};
    for (const queue of allQueues(this.config.RETRY_DELAYS_MS))
      depths[queue] = (await channel.checkQueue(queue)).messageCount;
    return depths;
  }

  private track(work: Promise<void>): void {
    this.inFlight.add(work);
    void work.finally(() => this.inFlight.delete(work));
  }

  private async process(channel: Channel, sub: Subscription, msg: ConsumeMessage): Promise<void> {
    const { queue } = sub;
    metrics.consumerInFlight.inc({ queue });
    let result = 'ok';
    try {
      const event = parseEnvelope(msg.content);
      await this.withContext(event, queue, () => sub.handler(event));
      channel.ack(msg);
    } catch (error) {
      if (error instanceof PoisonMessageError) {
        result = 'dead_lettered';
        this.logger.error(`Dead-lettering message from ${queue}: ${error.message}`);
        this.settle(() => channel.reject(msg, false));
      } else {
        // Usually PostgreSQL being unavailable. Holding the message while we back
        // off keeps the prefetch slot occupied, which slows intake: backpressure.
        result = 'requeued';
        const deliveries = Number(msg.properties.headers?.['x-delivery-count'] ?? 0);
        this.logger.error(`Handler failed on ${queue}; requeueing`, (error as Error).stack);
        await sleep(this.stopping ? 0 : Math.min(250 * 2 ** deliveries, 15_000));
        this.settle(() => channel.nack(msg, false, true));
      }
    } finally {
      metrics.consumerInFlight.dec({ queue });
      metrics.consumed.inc({ queue, result });
    }
  }

  /** Continues the trace and correlation ID that started with the API request. */
  private withContext(event: EventEnvelope, queue: string, fn: () => Promise<void>): Promise<void> {
    const parent = propagation.extract(ROOT_CONTEXT, { traceparent: event.traceparent ?? '' });
    return context.with(parent, () =>
      trace
        .getTracer('messaging')
        .startActiveSpan(`${queue} process`, { kind: SpanKind.CONSUMER }, async (span) => {
          try {
            await runInContext({ correlationId: event.correlationId, tenantId: event.tenantId }, fn);
          } finally {
            span.end();
          }
        }),
    );
  }

  /** The channel may have closed meanwhile; the broker then redelivers by itself. */
  private settle(fn: () => void): void {
    try {
      fn();
    } catch (error) {
      this.logger.warn(`Could not settle a message: ${(error as Error).message}`);
    }
  }

  /** Stop intake first and let in-flight work finish while the database is still open. */
  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    const cancelled = Promise.allSettled(this.consumers.map(({ channel, tag }) => channel.cancel(tag)));
    // On a half-dead connection the broker never answers. Do not hang the shutdown on it.
    await Promise.race([cancelled, sleep(SHUTDOWN_STEP_MS, undefined, { ref: false })]);
    await Promise.allSettled([...this.inFlight]);
  }

  async onApplicationShutdown(): Promise<void> {
    const closed = this.connection?.close().catch(() => undefined);
    await Promise.race([closed, sleep(SHUTDOWN_STEP_MS, undefined, { ref: false })]);
  }
}
