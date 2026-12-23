import { Global, Module, type DynamicModule } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { PrismaService } from './prisma.service';
import { RedisService } from './redis.service';

@Global()
@Module({})
export class InfraModule {
  static forRoot(config: AppConfig): DynamicModule {
    return {
      module: InfraModule,
      providers: [{ provide: APP_CONFIG, useValue: config }, PrismaService, RedisService],
      exports: [APP_CONFIG, PrismaService, RedisService],
    };
  }
}
