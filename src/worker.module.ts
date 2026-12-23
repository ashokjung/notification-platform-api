import { Module, type DynamicModule } from '@nestjs/common';
import { AnalyticsProjector } from './analytics/analytics.projector';
import { ChannelsModule } from './channels/channels.module';
import type { AppConfig } from './config/config';
import { DeliveryOutcomes } from './delivery/delivery.outcomes';
import { DeliveryProcessor } from './delivery/delivery.processor';
import { ReceiptsService } from './delivery/receipts.service';
import { ReconcilerService } from './delivery/reconciler.service';
import { WorkerHealthModule } from './health/health.module';
import { InfraModule } from './infra/infra.module';
import { MessagingModule } from './messaging/messaging.module';
import { DispatcherService } from './notifications/dispatcher.service';

/** Everything that runs in the background. Safe to run as many replicas as needed. */
@Module({})
export class WorkerModule {
  static forRoot(config: AppConfig): DynamicModule {
    return {
      module: WorkerModule,
      imports: [InfraModule.forRoot(config), MessagingModule, ChannelsModule, WorkerHealthModule],
      providers: [
        DispatcherService,
        DeliveryProcessor,
        DeliveryOutcomes,
        ReceiptsService,
        ReconcilerService,
        AnalyticsProjector,
      ],
    };
  }
}
