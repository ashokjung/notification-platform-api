import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Notification, Priority } from '@prisma/client';
import { setTimeout as sleep } from 'node:timers/promises';
import { ChannelRouter, SendFailure, type SendSuccess } from '../channels/channel-router';
import type { OutboundMessage } from '../channels/provider';
import { metrics } from '../common/metrics';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { PrismaService, type Tx } from '../infra/prisma.service';
import { PoisonMessageError, createEvent, type EventData, type EventEnvelope } from '../messaging/events';
import { appendEvents } from '../messaging/outbox';
import { RabbitService } from '../messaging/rabbit.service';
import { CHANNELS, PRIORITIES, workQueue } from '../messaging/topology';
import { transition } from '../notifications/lifecycle';
import { DeliveryOutcomes, identity } from './delivery.outcomes';
import { ReceiptsService } from './receipts.service';

const OUTCOME = {
  transient: 'TRANSIENT_ERROR',
  permanent: 'PERMANENT_ERROR',
  ambiguous: 'UNKNOWN',
} as const;

/** Consumes the work queues: claim, send, record. */
@Injectable()
export class DeliveryProcessor {
  private readonly logger = new Logger(DeliveryProcessor.name);

  constructor(
    rabbit: RabbitService,
    private readonly prisma: PrismaService,
    private readonly router: ChannelRouter,
    private readonly outcomes: DeliveryOutcomes,
    private readonly receipts: ReceiptsService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {
    // Separate queues with their own concurrency, so bulk mail cannot delay a one-time passcode.
    const prefetch: Record<Priority, number> = {
      HIGH: config.PREFETCH_HIGH,
      NORMAL: config.PREFETCH_NORMAL,
      BULK: config.PREFETCH_BULK,
    };
    for (const channel of CHANNELS)
      for (const priority of PRIORITIES)
        rabbit.subscribe(workQueue(channel, priority), prefetch[priority], (e) => this.handle(e));
  }

  async handle(event: EventEnvelope): Promise<void> {
    if (event.type !== 'NotificationQueued' && event.type !== 'NotificationRetryScheduled')
      throw new PoisonMessageError(`${event.type} does not belong on a work queue`);
    const notification = await this.claim(
      event.tenantId,
      event.data as EventData<'NotificationQueued' | 'NotificationRetryScheduled'>,
    );
    if (!notification) {
      // A duplicate, a cancelled notification, or an attempt that already ran.
      metrics.duplicates.inc({ source: 'message' });
      return;
    }
    if (notification.expiresAt && notification.expiresAt <= new Date()) {
      await this.record((tx) => this.outcomes.expired(tx, notification));
      return;
    }

    const startedAt = performance.now();
    const elapsed = () => Math.round(performance.now() - startedAt);
    let result: SendSuccess;
    try {
      result = await this.router.send(notification.channel, toMessage(notification));
    } catch (error) {
      if (!(error instanceof SendFailure)) throw error;
      await this.record((tx) =>
        this.outcomes.failed(tx, notification, {
          provider: error.provider,
          outcome: OUTCOME[error.cause.kind],
          code: error.cause.code,
          message: error.cause.message,
          retryAfterMs: error.cause.retryAfterMs,
          durationMs: elapsed(),
        }),
      );
      return;
    }
    const applied = await this.record((tx) =>
      this.outcomes.sent(tx, notification, { ...result, durationMs: elapsed() }),
    );
    if (!applied)
      this.logger.warn(`Lease lost: ${result.provider} accepted ${notification.id} after it was reassigned`);
    // The receipt can arrive before the row that identifies it was committed.
    else await this.receipts.applyPending(result.provider, result.messageId);
  }

  /**
   * Takes the lease for exactly one attempt. A message authorises attempt N and
   * the row must be at N-1, so only one copy of a message can ever win.
   */
  private claim(tenantId: string, data: EventData<'NotificationQueued'>): Promise<Notification | null> {
    return this.prisma.$transaction(async (tx) => {
      const target = { id: data.notificationId, tenantId, channel: data.channel };
      const n = await transition(tx, target, 'PROCESSING', {
        where: { attempts: data.attempt - 1 },
        detail: `Attempt ${data.attempt}`,
        data: {
          attempts: data.attempt,
          leaseUntil: new Date(Date.now() + this.config.LEASE_MS),
          nextAttemptAt: null,
        },
      });
      if (!n) return null;
      await appendEvents(tx, [
        createEvent('NotificationProcessingStarted', n, { ...identity(n), attempt: n.attempts }),
      ]);
      return n;
    });
  }

  /**
   * The provider has already been called, so losing this write would cause a
   * second send. It is worth several tries before leaving it to the reconciler.
   */
  private async record<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.prisma.$transaction(work);
      } catch (error) {
        if (attempt === 5) throw error;
        this.logger.warn(`Could not record an outcome (try ${attempt}): ${(error as Error).message}`);
        await sleep(200 * 2 ** attempt);
      }
    }
  }
}

function toMessage(n: Notification): OutboundMessage {
  const data = Object.entries((n.data ?? {}) as Record<string, unknown>);
  return {
    notificationId: n.id,
    recipient: n.recipient,
    subject: n.subject,
    body: n.body,
    data: Object.fromEntries(data.map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)])),
  };
}
