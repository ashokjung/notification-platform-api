import { Inject, Injectable } from '@nestjs/common';
import type { AttemptOutcome, Notification } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { scrubText } from '../common/pii';
import { APP_CONFIG, type AppConfig } from '../config/config';
import type { Tx } from '../infra/prisma.service';
import { createEvent } from '../messaging/events';
import { appendEvents } from '../messaging/outbox';
import { transition } from '../notifications/lifecycle';
import { retryDelay } from './retry-policy';

export interface AttemptFailure {
  provider: string | null;
  outcome: Exclude<AttemptOutcome, 'SENT'>;
  code: string;
  message: string;
  retryAfterMs?: number | undefined;
  durationMs: number;
}

type Claimed = Pick<
  Notification,
  | 'id'
  | 'tenantId'
  | 'channel'
  | 'priority'
  | 'correlationId'
  | 'traceparent'
  | 'attempts'
  | 'maxAttempts'
  | 'expiresAt'
>;

/**
 * Records how an attempt ended. Shared by the worker and the reconciler. Each
 * method only applies while the notification is still on the same attempt, so a
 * worker that lost its lease cannot overwrite newer state.
 */
@Injectable()
export class DeliveryOutcomes {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  async sent(
    tx: Tx,
    n: Claimed,
    result: { provider: string; messageId: string; durationMs: number },
  ): Promise<boolean> {
    const applied = await transition(tx, n, 'SENT', {
      where: { attempts: n.attempts },
      detail: `Accepted by ${result.provider}`,
      data: { sentAt: new Date(), leaseUntil: null, lastErrorCode: null, lastErrorMessage: null },
    });
    if (!applied) return false;
    await tx.deliveryAttempt.create({
      data: {
        id: randomUUID(),
        tenantId: n.tenantId,
        notificationId: n.id,
        attempt: n.attempts,
        provider: result.provider,
        providerMessageId: result.messageId,
        outcome: 'SENT',
        durationMs: result.durationMs,
      },
    });
    await appendEvents(tx, [
      createEvent('NotificationSent', n, {
        ...identity(n),
        attempt: n.attempts,
        provider: result.provider,
      }),
    ]);
    return true;
  }

  async failed(tx: Tx, n: Claimed, failure: AttemptFailure): Promise<boolean> {
    const delayMs = retryDelay(n.attempts, this.config.RETRY_DELAYS_MS, failure.retryAfterMs);
    const nextAttemptAt = new Date(Date.now() + delayMs);
    const willRetry =
      failure.outcome !== 'PERMANENT_ERROR' &&
      n.attempts < n.maxAttempts &&
      (n.expiresAt === null || n.expiresAt > nextAttemptAt);
    const message = scrubText(failure.message);
    const error = { leaseUntil: null, lastErrorCode: failure.code, lastErrorMessage: message };

    const applied = await transition(tx, n, willRetry ? 'RETRY_SCHEDULED' : 'FAILED', {
      where: { attempts: n.attempts },
      detail: `Attempt ${n.attempts}: ${failure.code}`,
      data: { ...error, nextAttemptAt: willRetry ? nextAttemptAt : null },
    });
    if (!applied) return false;
    await tx.deliveryAttempt.create({
      data: {
        id: randomUUID(),
        tenantId: n.tenantId,
        notificationId: n.id,
        attempt: n.attempts,
        provider: failure.provider,
        outcome: failure.outcome,
        errorCode: failure.code,
        errorMessage: message,
        durationMs: failure.durationMs,
      },
    });
    await appendEvents(tx, [
      willRetry
        ? createEvent('NotificationRetryScheduled', n, {
            ...identity(n),
            attempt: n.attempts + 1,
            delayMs,
            errorCode: failure.code,
          })
        : createEvent('NotificationFailed', n, { ...identity(n), errorCode: failure.code }),
    ]);
    return true;
  }

  async expired(tx: Tx, n: Claimed): Promise<void> {
    const applied = await transition(tx, n, 'FAILED', {
      where: { attempts: n.attempts },
      detail: 'Expired before it could be sent',
      data: { leaseUntil: null, lastErrorCode: 'EXPIRED' },
    });
    if (applied)
      await appendEvents(tx, [
        createEvent('NotificationFailed', n, { ...identity(n), errorCode: 'EXPIRED' }),
      ]);
  }
}

export const identity = (n: Pick<Notification, 'id' | 'channel' | 'priority'>) => ({
  notificationId: n.id,
  channel: n.channel,
  priority: n.priority,
});
