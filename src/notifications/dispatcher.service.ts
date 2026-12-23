import { Inject, Injectable, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import type { Channel, Priority } from '@prisma/client';
import { metrics } from '../common/metrics';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { IntervalLoop } from '../infra/interval';
import { PrismaService } from '../infra/prisma.service';
import { createEvent } from '../messaging/events';
import { appendEvents } from '../messaging/outbox';

interface QueuedRow {
  id: string;
  tenantId: string;
  channel: Channel;
  priority: Priority;
  attempts: number;
  correlationId: string;
  traceparent: string | null;
}

/** Most rows a tenant can move per tick, so one tick stays short. */
const PER_TICK = 200;
const LOCK_ID = 727_001;

/**
 * Admits accepted and due notifications to RabbitMQ.
 *
 * The backlog waits in PostgreSQL and only `maxInFlight` notifications per
 * tenant are in the broker at a time. That gives fairness (a tenant with a
 * million rows gets the same share of the queues as one with ten), scheduling
 * and backpressure in one place.
 */
@Injectable()
export class DispatcherService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly loop: IntervalLoop;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {
    this.loop = new IntervalLoop('Dispatcher', config.DISPATCH_INTERVAL_MS, async () => {
      await this.dispatchOnce();
    });
  }

  onApplicationBootstrap() {
    this.loop.start();
  }

  onModuleDestroy() {
    return this.loop.stop();
  }

  async dispatchOnce(): Promise<number> {
    return this.prisma.$transaction(async (tx) => {
      // One dispatcher at a time, or two could each fill a tenant's allowance.
      const [lock] = await tx.$queryRaw<{ ok: boolean }[]>`
        SELECT pg_try_advisory_xact_lock(${LOCK_ID}) AS ok`;
      if (!lock?.ok) return 0;

      // Equality on tenant, status and priority with a range on due_at matches
      // the index exactly, so a deep backlog costs the same as a shallow one.
      const due = await tx.$queryRaw<{ id: string }[]>`
        WITH room AS MATERIALIZED (
          SELECT t.id, GREATEST(0, LEAST(${PER_TICK},
            COALESCE(t.max_in_flight, ${this.config.TENANT_MAX_IN_FLIGHT})
            - (SELECT count(*) FROM notifications n
               WHERE n.tenant_id = t.id AND n.status IN ('QUEUED', 'PROCESSING'))))::int AS free
          FROM tenants t
        ), candidates AS (
          SELECT c.id, r.free,
                 row_number() OVER (PARTITION BY r.id ORDER BY c.priority, c.due_at) AS position
          FROM room r
          CROSS JOIN unnest(enum_range(NULL::"NotificationStatus")) AS s(status)
          CROSS JOIN unnest(enum_range(NULL::"Priority")) AS p(priority)
          CROSS JOIN LATERAL (
            SELECT n.id, n.priority, n.due_at FROM notifications n
            WHERE n.tenant_id = r.id AND n.status = s.status AND n.priority = p.priority
              AND n.due_at <= now()
            ORDER BY n.due_at LIMIT r.free
          ) c
          WHERE r.free > 0 AND s.status IN ('ACCEPTED', 'SCHEDULED')
        )
        SELECT id FROM candidates WHERE position <= free`;
      if (due.length === 0) return 0;

      // A separate statement on purpose. Joined to the selection above, stale table
      // statistics can make PostgreSQL repeat that selection for every waiting row.
      const rows = await tx.$queryRaw<QueuedRow[]>`
        UPDATE notifications n SET status = 'QUEUED', updated_at = now()
        WHERE n.id = ANY(${due.map((d) => d.id)}::uuid[]) AND n.status IN ('ACCEPTED', 'SCHEDULED')
        RETURNING n.id, n.tenant_id AS "tenantId", n.channel, n.priority, n.attempts,
                  n.correlation_id AS "correlationId", n.traceparent`;
      if (rows.length === 0) return 0;

      await tx.statusChange.createMany({
        data: rows.map((r) => ({ tenantId: r.tenantId, notificationId: r.id, status: 'QUEUED' })),
      });
      await appendEvents(
        tx,
        rows.map((r) =>
          createEvent('NotificationQueued', r, {
            notificationId: r.id,
            channel: r.channel,
            priority: r.priority,
            attempt: r.attempts + 1,
          }),
        ),
      );
      for (const r of rows) metrics.transitions.inc({ channel: r.channel, status: 'QUEUED' });
      return rows.length;
    });
  }
}
