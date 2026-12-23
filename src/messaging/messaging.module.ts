import { Module } from '@nestjs/common';
import { OutboxRelay } from './outbox.relay';
import { RabbitService } from './rabbit.service';

/** Imported by the worker only. The API writes to the outbox and never needs the broker. */
@Module({ providers: [RabbitService, OutboxRelay], exports: [RabbitService, OutboxRelay] })
export class MessagingModule {}
