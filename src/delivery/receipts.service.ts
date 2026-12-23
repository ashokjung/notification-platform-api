import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Receipt } from '../channels/provider';
import { metrics } from '../common/metrics';
import { PrismaService } from '../infra/prisma.service';
import { createEvent } from '../messaging/events';
import { appendEvents } from '../messaging/outbox';
import { transition } from '../notifications/lifecycle';
import { identity } from './delivery.outcomes';

/** Turns verified provider receipts into DELIVERED or FAILED. */
@Injectable()
export class ReceiptsService {
  constructor(private readonly prisma: PrismaService) {}

  /** Stores receipts first, then applies them, so nothing is lost if applying fails. */
  async ingest(provider: string, receipts: Receipt[]): Promise<number> {
    if (receipts.length === 0) return 0;
    const { count } = await this.prisma.webhookReceipt.createMany({
      skipDuplicates: true, // the unique (provider, event id) key absorbs replays
      data: receipts.map((r) => ({
        id: randomUUID(),
        provider,
        providerEventId: r.eventId,
        providerMessageId: r.messageId,
        outcome: r.outcome,
        errorCode: r.errorCode ?? null,
        occurredAt: r.occurredAt,
      })),
    });
    metrics.duplicates.inc({ source: 'webhook' }, receipts.length - count);
    for (const messageId of new Set(receipts.map((r) => r.messageId)))
      await this.applyPending(provider, messageId);
    return count;
  }

  /**
   * Applies stored receipts for one provider message. The tenant comes from our
   * own attempt record, never from the webhook. Does nothing when the send has not
   * been recorded yet; the worker or the reconciler will call again.
   */
  async applyPending(provider: string, providerMessageId: string): Promise<void> {
    // Checked first because the worker calls this after every send and almost always finds none.
    const pending = await this.prisma.webhookReceipt.findMany({
      where: { provider, providerMessageId, appliedAt: null },
      orderBy: { occurredAt: 'asc' },
    });
    if (pending.length === 0) return;
    const attempt = await this.prisma.deliveryAttempt.findUnique({
      where: { provider_providerMessageId: { provider, providerMessageId } },
      include: { notification: true },
    });
    if (!attempt) return;
    const n = attempt.notification;
    for (const receipt of pending)
      await this.prisma.$transaction(async (tx) => {
        const delivered = receipt.outcome === 'delivered';
        const errorCode = receipt.errorCode ?? 'UNDELIVERED';
        const changed = delivered
          ? await transition(tx, n, 'DELIVERED', {
              detail: `Confirmed by ${provider}`,
              data: { deliveredAt: receipt.occurredAt },
            })
          : await transition(tx, n, 'FAILED', {
              where: { attempts: attempt.attempt }, // ignore a late bounce from an earlier attempt
              detail: `${provider} reported ${errorCode}`,
              data: { lastErrorCode: errorCode },
            });
        if (changed)
          await appendEvents(tx, [
            delivered
              ? createEvent('NotificationDelivered', n, { ...identity(n), provider })
              : createEvent('NotificationFailed', n, { ...identity(n), errorCode }),
          ]);
        await tx.webhookReceipt.update({ where: { id: receipt.id }, data: { appliedAt: new Date() } });
      });
  }
}
