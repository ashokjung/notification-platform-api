import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { metrics } from '../common/metrics';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { IntervalLoop } from '../infra/interval';
import { PrismaService } from '../infra/prisma.service';
import { createEvent } from '../messaging/events';
import { appendEvents } from '../messaging/outbox';
import { RabbitService } from '../messaging/rabbit.service';
import { DeliveryOutcomes, identity } from './delivery.outcomes';
import { ReceiptsService } from './receipts.service';

const BATCH = 200;

/** Repairs what crashes leave behind, applies retention and refreshes gauges. */
@Injectable()
export class ReconcilerService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(ReconcilerService.name);
  private readonly loop: IntervalLoop;

  constructor(
    private readonly prisma: PrismaService,
    private readonly rabbit: RabbitService,
    private readonly outcomes: DeliveryOutcomes,
    private readonly receipts: ReceiptsService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {
    this.loop = new IntervalLoop('Reconciler', config.RECONCILE_INTERVAL_MS, async () => {
      await this.recoverExpiredLeases();
      await this.requeueStale();
      await this.applyWaitingReceipts();
      await this.purge();
      await this.refreshGauges();
    });
  }

  onApplicationBootstrap() {
    this.loop.start();
  }

  onModuleDestroy() {
    return this.loop.stop();
  }

  /** A worker died mid-attempt. We cannot know whether the provider got it, so it is retried. */
  async recoverExpiredLeases(): Promise<number> {
    const stuck = await this.prisma.notification.findMany({
      where: { status: 'PROCESSING', leaseUntil: { lt: new Date() } },
      take: BATCH,
    });
    let recovered = 0;
    for (const n of stuck) {
      const applied = await this.prisma.$transaction((tx) =>
        this.outcomes.failed(tx, n, {
          provider: null,
          outcome: 'UNKNOWN',
          code: 'WORKER_LOST',
          message: 'The worker stopped before recording a result',
          durationMs: this.config.LEASE_MS,
        }),
      );
      if (applied) recovered++;
    }
    if (recovered) this.logger.warn(`Recovered ${recovered} notifications from lost workers`);
    return recovered;
  }

  /** The broker lost a message (or dead-lettered it). The fencing token makes re-emitting safe. */
  async requeueStale(): Promise<number> {
    const before = new Date(Date.now() - this.config.STALE_MESSAGE_MS);
    const stale = await this.prisma.notification.findMany({
      where: {
        updatedAt: { lt: before },
        OR: [{ status: 'QUEUED' }, { status: 'RETRY_SCHEDULED', nextAttemptAt: { lt: before } }],
      },
      take: BATCH,
    });
    for (const n of stale)
      await this.prisma.$transaction(async (tx) => {
        const { count } = await tx.notification.updateMany({
          where: { id: n.id, status: n.status, updatedAt: n.updatedAt },
          data: { updatedAt: new Date() },
        });
        if (count)
          await appendEvents(tx, [
            createEvent('NotificationQueued', n, { ...identity(n), attempt: n.attempts + 1 }),
          ]);
      });
    if (stale.length) this.logger.warn(`Re-emitted ${stale.length} stale notifications`);
    return stale.length;
  }

  /** Covers the race where a receipt and its send were being committed at the same moment. */
  async applyWaitingReceipts(): Promise<void> {
    const waiting = await this.prisma.webhookReceipt.findMany({
      where: { appliedAt: null, receivedAt: { gt: new Date(Date.now() - 3_600_000) } },
      distinct: ['provider', 'providerMessageId'],
      take: BATCH,
    });
    for (const r of waiting) await this.receipts.applyPending(r.provider, r.providerMessageId);
  }

  /** Bounded deletes keep locks and WAL small. Notifications themselves are kept. */
  async purge(): Promise<void> {
    const cutoff = new Date(Date.now() - this.config.RETENTION_DAYS * 86_400_000);
    await this.prisma.$executeRaw`DELETE FROM outbox_events WHERE seq IN (
      SELECT seq FROM outbox_events WHERE published_at < ${cutoff} LIMIT 5000)`;
    await this.prisma.$executeRaw`DELETE FROM processed_events WHERE ctid IN (
      SELECT ctid FROM processed_events WHERE processed_at < ${cutoff} LIMIT 5000)`;
    await this.prisma.$executeRaw`DELETE FROM idempotency_records WHERE ctid IN (
      SELECT ctid FROM idempotency_records WHERE expires_at < now() LIMIT 5000)`;
    await this.prisma.$executeRaw`DELETE FROM webhook_receipts WHERE id IN (
      SELECT id FROM webhook_receipts WHERE received_at < ${cutoff} LIMIT 5000)`;
  }

  async refreshGauges(): Promise<void> {
    const [outbox] = await this.prisma.$queryRaw<{ pending: number; age: number }[]>`
      SELECT count(*)::int AS pending,
             COALESCE(EXTRACT(EPOCH FROM now() - min(created_at)), 0)::float AS age
      FROM outbox_events WHERE published_at IS NULL`;
    metrics.outboxPending.set(outbox?.pending ?? 0);
    metrics.outboxAge.set(outbox?.age ?? 0);

    const active = ['ACCEPTED', 'SCHEDULED', 'QUEUED', 'PROCESSING', 'RETRY_SCHEDULED'] as const;
    const groups = await this.prisma.notification.groupBy({
      by: ['status'],
      where: { status: { in: [...active] } },
      _count: true,
    });
    for (const status of active)
      metrics.backlog.set({ status }, groups.find((g) => g.status === status)?._count ?? 0);
    for (const [queue, depth] of Object.entries(await this.rabbit.queueDepths()))
      metrics.queueDepth.set({ queue }, depth);
  }
}
