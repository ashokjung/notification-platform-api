import { Module } from '@nestjs/common';
import { TemplatesModule } from '../templates/templates.module';
import { AdmissionService } from './admission.service';
import { IdempotencyService } from './idempotency.service';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';

@Module({
  imports: [TemplatesModule],
  controllers: [NotificationsController],
  providers: [NotificationsService, AdmissionService, IdempotencyService],
})
export class NotificationsModule {}
