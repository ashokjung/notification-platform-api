import { Inject, Injectable, Logger } from '@nestjs/common';
import { tooMany } from '../common/errors';
import { metrics } from '../common/metrics';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { PrismaService } from '../infra/prisma.service';
import { RedisService } from '../infra/redis.service';

// Checks both windows before counting against either, in one atomic step.
const CONSUME = `
local cost = tonumber(ARGV[1])
for i = 1, 2 do
  local used = tonumber(redis.call('GET', KEYS[i]) or '0')
  if used + cost > tonumber(ARGV[i + 1]) then
    return { i, redis.call('TTL', KEYS[i]) }
  end
end
for i = 1, 2 do
  if redis.call('INCRBY', KEYS[i], cost) == cost then
    redis.call('EXPIRE', KEYS[i], ARGV[i + 3])
  end
end
return { 0, 0 }`;

/** Decides whether a tenant may hand us more work right now. */
@Injectable()
export class AdmissionService {
  private readonly logger = new Logger(AdmissionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Each notification costs one unit, so a bulk call is charged for its size. */
  async admit(tenantId: string, cost: number): Promise<void> {
    const limits = await this.limits(tenantId);
    await this.checkBacklog(tenantId, cost);
    await this.consume(tenantId, cost, limits.ratePerMinute, limits.dailyQuota);
  }

  private async limits(tenantId: string): Promise<{ ratePerMinute: number; dailyQuota: number }> {
    const row = await this.redis.cached(`tenant:${tenantId}:limits`, 60, async () => {
      // Also registers the tenant, which is what the dispatcher iterates over.
      await this.prisma.tenant.createMany({ data: [{ id: tenantId }], skipDuplicates: true });
      return this.prisma.tenant.findUniqueOrThrow({
        where: { id: tenantId },
        select: { ratePerMinute: true, dailyQuota: true },
      });
    });
    return {
      ratePerMinute: row.ratePerMinute ?? this.config.TENANT_RATE_PER_MINUTE,
      dailyQuota: row.dailyQuota ?? this.config.TENANT_DAILY_QUOTA,
    };
  }

  private async consume(tenantId: string, cost: number, perMinute: number, perDay: number) {
    const now = new Date();
    const minute = Math.floor(now.getTime() / 60_000);
    const day = now.toISOString().slice(0, 10);
    let result: [number, number];
    try {
      result = (await this.redis.client.eval(
        CONSUME,
        2,
        `rate:{${tenantId}}:m:${minute}`,
        `rate:{${tenantId}}:d:${day}`,
        cost,
        perMinute,
        perDay,
        60,
        86_400,
      )) as [number, number];
    } catch (error) {
      // Fail open: losing the limiter briefly is better than refusing all traffic.
      // The backlog check and the dispatcher's in-flight cap still apply.
      metrics.limiterErrors.inc();
      this.logger.warn(`Rate limiter unavailable: ${(error as Error).message}`);
      return;
    }
    const [window, ttl] = result;
    if (window === 0) return;
    const name = window === 1 ? 'RATE_LIMITED' : 'QUOTA_EXCEEDED';
    const midnight = Math.ceil((Date.parse(`${day}T00:00:00Z`) + 86_400_000 - now.getTime()) / 1000);
    metrics.limited.inc({ limit: name });
    throw tooMany(
      name,
      window === 1
        ? `The limit is ${perMinute} notifications per minute.`
        : `The daily quota of ${perDay} notifications would be exceeded.`,
      window === 1 ? Math.max(1, Math.min(ttl, 60 - now.getUTCSeconds())) : midnight,
    );
  }

  /** Load shedding: refuse new work once a tenant has too much still waiting. */
  private async checkBacklog(tenantId: string, cost: number): Promise<void> {
    const max = this.config.TENANT_MAX_BACKLOG;
    const waiting = await this.redis.cached(`tenant:${tenantId}:backlog`, 5, async () => {
      const [row] = await this.prisma.$queryRaw<{ count: number }[]>`
        SELECT count(*)::int AS count FROM (
          SELECT 1 FROM notifications
          WHERE tenant_id = ${tenantId} AND status = 'ACCEPTED' LIMIT ${max}
        ) waiting`;
      return row?.count ?? 0;
    });
    if (waiting + cost <= max) return;
    metrics.limited.inc({ limit: 'BACKLOG_FULL' });
    throw tooMany('BACKLOG_FULL', 'Too many notifications are still waiting to be sent.', 30);
  }
}
