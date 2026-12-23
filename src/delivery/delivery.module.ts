import { Module } from '@nestjs/common';
import { DeliveryController } from './delivery.controller';
import { ReceiptsService } from './receipts.service';

/** The API side of delivery. Sending lives in WorkerModule. */
@Module({ controllers: [DeliveryController], providers: [ReceiptsService], exports: [ReceiptsService] })
export class DeliveryModule {}
