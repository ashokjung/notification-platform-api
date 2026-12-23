import { Inject, Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient } from '@prisma/client';
import { APP_CONFIG, type AppConfig } from '../config/config';

/** Either the client or an open transaction, so helpers can join the caller's transaction. */
export type Tx = Prisma.TransactionClient;

@Injectable()
export class PrismaService extends PrismaClient implements OnApplicationShutdown {
  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    super({
      adapter: new PrismaPg({
        connectionString: config.DATABASE_URL,
        max: config.DATABASE_POOL_MAX,
        connectionTimeoutMillis: 5_000,
        idleTimeoutMillis: 30_000,
        application_name: `notification-platform-${process.env['APP_ROLE'] ?? 'api'}`,
      }),
      transactionOptions: { maxWait: 5_000, timeout: 15_000 },
    });
  }

  async onApplicationShutdown() {
    await this.$disconnect();
  }
}
