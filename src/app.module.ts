import { Module, type DynamicModule } from '@nestjs/common';
import { AnalyticsModule } from './analytics/analytics.module';
import type { AppConfig } from './config/config';
import { DeliveryModule } from './delivery/delivery.module';
import { HealthModule } from './health/health.module';
import { InfraModule } from './infra/infra.module';
import { NotificationsModule } from './notifications/notifications.module';
import { SecurityModule } from './security/security.module';
import { TemplatesModule } from './templates/templates.module';
import { WebhooksModule } from './webhooks/webhooks.module';

/** The HTTP API. It writes to PostgreSQL only, so it keeps accepting work while RabbitMQ is down. */
@Module({})
export class AppModule {
  static forRoot(config: AppConfig): DynamicModule {
    return {
      module: AppModule,
      imports: [
        InfraModule.forRoot(config),
        SecurityModule,
        NotificationsModule,
        TemplatesModule,
        DeliveryModule,
        WebhooksModule,
        AnalyticsModule,
        HealthModule,
      ],
    };
  }
}
