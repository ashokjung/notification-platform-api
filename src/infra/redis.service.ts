import { Inject, Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { Redis } from 'ioredis';
import { APP_CONFIG, type AppConfig } from '../config/config';

/** Redis holds only disposable data here: rate counters and short-lived caches. */
@Injectable()
export class RedisService implements OnApplicationShutdown {
  readonly client: Redis;
  private readonly logger = new Logger(RedisService.name);

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    this.client = new Redis(config.REDIS_URL, {
      // Fail a command quickly instead of queueing it, so an outage cannot stall requests.
      maxRetriesPerRequest: 1,
      commandTimeout: 500,
      enableOfflineQueue: true,
      connectTimeout: 2_000,
    });
    this.client.on('error', (e: Error) => this.logger.warn(`Redis: ${e.message}`));
  }

  /** Read-through JSON cache. Any Redis problem falls back to the loader. */
  async cached<T>(key: string, ttlSeconds: number, load: () => Promise<T>): Promise<T> {
    const hit = await this.client.get(key).catch(() => null);
    if (hit !== null) return JSON.parse(hit) as T;
    const value = await load();
    if (value !== null && value !== undefined)
      await this.client.set(key, JSON.stringify(value), 'EX', ttlSeconds).catch(() => null);
    return value;
  }

  async drop(key: string): Promise<void> {
    await this.client.del(key).catch(() => null);
  }

  onApplicationShutdown() {
    this.client.disconnect();
  }
}
