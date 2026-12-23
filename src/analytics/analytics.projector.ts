import { Inject, Injectable } from '@nestjs/common';
import { metrics } from '../common/metrics';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { PrismaService } from '../infra/prisma.service';
import type { EventEnvelope, EventType } from '../messaging/events';
import { RabbitService } from '../messaging/rabbit.service';
import { ANALYTICS_QUEUE } from '../messaging/topology';

export const METRIC: Partial<Record<EventType, string>> = {
  NotificationRequested: 'accepted',
  NotificationSent: 'sent',
  NotificationDelivered: 'delivered',
  NotificationFailed: 'failed',
  NotificationRetryScheduled: 'retried',
  NotificationCancelled: 'cancelled',
};

/** Builds daily counters from events. Addition is order-independent, so ordering does not matter. */
@Injectable()
export class AnalyticsProjector {
  constructor(
    rabbit: RabbitService,
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) config: AppConfig,
  ) {
    rabbit.subscribe(ANALYTICS_QUEUE, config.PREFETCH_ANALYTICS, (e) => this.handle(e));
  }

  async handle(event: EventEnvelope): Promise<void> {
    const metric = METRIC[event.type];
    if (!metric) return;
    // One statement records the event and counts it. A duplicate inserts nothing
    // into processed_events, so nothing reaches the counter.
    const counted = await this.prisma.$executeRaw`
      WITH fresh AS (
        INSERT INTO processed_events (consumer, event_id) VALUES ('analytics', ${event.id}::uuid)
        ON CONFLICT DO NOTHING RETURNING 1
      )
      INSERT INTO daily_stats (tenant_id, day, channel, metric, count)
      SELECT ${event.tenantId}, (${event.occurredAt}::timestamptz AT TIME ZONE 'UTC')::date,
             ${event.data.channel}::"Channel", ${metric}, 1
      FROM fresh
      ON CONFLICT (tenant_id, day, channel, metric) DO UPDATE SET count = daily_stats.count + 1`;
    if (counted === 0) metrics.duplicates.inc({ source: 'event' });
  }
}
