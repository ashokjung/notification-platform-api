import { Inject, Injectable, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { metrics } from '../common/metrics';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { IntervalLoop } from '../infra/interval';
import { PrismaService } from '../infra/prisma.service';
import { RabbitService } from './rabbit.service';

interface OutboxRow {
  seq: bigint;
  event_id: string;
  routing_key: string;
  envelope: unknown;
}

/**
 * Moves committed events to RabbitMQ. A crash between the broker's confirm and
 * our commit publishes the event again, so delivery is at least once and every
 * consumer has to tolerate duplicates.
 */
@Injectable()
export class OutboxRelay implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly loop: IntervalLoop;

  constructor(
    private readonly prisma: PrismaService,
    private readonly rabbit: RabbitService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {
    this.loop = new IntervalLoop('Outbox relay', config.OUTBOX_INTERVAL_MS, () => this.relayOnce());
  }

  onApplicationBootstrap() {
    this.loop.start();
  }

  onModuleDestroy() {
    return this.loop.stop();
  }

  /** Publishes one batch. Returns true when a full batch suggests more is waiting. */
  async relayOnce(): Promise<boolean> {
    if (!this.rabbit.connected) return false;
    return this.prisma.$transaction(async (tx) => {
      // SKIP LOCKED lets several workers relay in parallel without overlapping.
      const rows = await tx.$queryRaw<OutboxRow[]>`
        SELECT seq, event_id, routing_key, envelope FROM outbox_events
        WHERE published_at IS NULL ORDER BY seq
        LIMIT ${this.config.OUTBOX_BATCH_SIZE} FOR UPDATE SKIP LOCKED`;
      if (rows.length === 0) return false;
      const confirmed = new Set(
        await this.rabbit.publish(
          rows.map((r) => ({ id: r.event_id, routingKey: r.routing_key, envelope: r.envelope })),
        ),
      );
      const seqs = rows.filter((r) => confirmed.has(r.event_id)).map((r) => r.seq);
      await tx.outboxEvent.updateMany({
        where: { seq: { in: seqs } },
        data: { publishedAt: new Date() },
      });
      metrics.outboxPublished.inc(seqs.length);
      return seqs.length === this.config.OUTBOX_BATCH_SIZE;
    });
  }
}
