import { Controller, Get, Header, HttpCode, Module, Optional, Res, VERSION_NEUTRAL } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Response } from 'express';
import { register } from '../common/metrics';
import { PrismaService } from '../infra/prisma.service';
import { RedisService } from '../infra/redis.service';
import { MessagingModule } from '../messaging/messaging.module';
import { RabbitService } from '../messaging/rabbit.service';
import { Public } from '../security/decorators';

type Check = 'up' | 'down';

const within = <T>(work: Promise<T>, ms: number): Promise<T> =>
  Promise.race([
    work,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms).unref()),
  ]);
const check = (work: Promise<unknown>): Promise<Check> =>
  within(work, 2_000).then(
    () => 'up',
    () => 'down',
  );

@ApiExcludeController()
@Public()
@Controller({ version: VERSION_NEUTRAL })
export class HealthController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    @Optional() private readonly rabbit?: RabbitService,
  ) {}

  /** Liveness never checks dependencies: restarting pods does not fix a database. */
  @Get('health/live')
  @HttpCode(200)
  live() {
    return { status: 'up' };
  }

  @Get('health/ready')
  async ready(@Res({ passthrough: true }) res: Response) {
    const [database, redis] = await Promise.all([
      check(this.prisma.$queryRaw`SELECT 1`),
      check(this.redis.client.ping()),
    ]);
    const broker: Check | undefined = this.rabbit && (this.rabbit.connected ? 'up' : 'down');
    // Redis is reported but not required, because the service runs without it.
    const ready = database === 'up' && broker !== 'down';
    res.status(ready ? 200 : 503);
    return { status: ready ? 'up' : 'down', checks: { database, redis, ...(broker && { broker }) } };
  }

  @Get('metrics')
  @Header('Content-Type', register.contentType)
  metrics(): Promise<string> {
    return register.metrics();
  }
}

@Module({ controllers: [HealthController] })
export class HealthModule {}

/** The worker variant also needs the broker to be ready. */
@Module({ imports: [MessagingModule], controllers: [HealthController] })
export class WorkerHealthModule {}
