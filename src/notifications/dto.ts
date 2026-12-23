import { ApiProperty, ApiPropertyOptional, PickType } from '@nestjs/swagger';
import { Channel, NotificationStatus, Priority, type Notification } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsISO8601,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { PageQuery } from '../common/pagination';
import { maskRecipient } from '../common/pii';

class MessageOptions {
  @ApiProperty({ enum: Channel })
  @IsEnum(Channel)
  channel!: Channel;

  @ApiPropertyOptional({ description: 'Use a stored template instead of subject and body.' })
  @IsOptional()
  @IsUUID()
  templateId?: string;

  @ApiPropertyOptional({ maxLength: 300, description: 'Email subject or push title.' })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  subject?: string;

  @ApiPropertyOptional({ maxLength: 100_000, description: 'HTML for email, plain text otherwise.' })
  @IsOptional()
  @IsString()
  @MaxLength(100_000)
  body?: string;

  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: { type: 'string' },
    description: 'String key/value payload delivered with a push message.',
  })
  @IsOptional()
  @IsObject()
  data?: Record<string, unknown>;

  @ApiPropertyOptional({ enum: Priority, default: 'NORMAL' })
  @IsOptional()
  @IsEnum(Priority)
  priority?: Priority;

  @ApiPropertyOptional({ format: 'date-time', description: 'Send at this time instead of now.' })
  @IsOptional()
  @IsISO8601({ strict: true })
  scheduledAt?: string;

  @ApiPropertyOptional({ format: 'date-time', description: 'Do not send after this time.' })
  @IsOptional()
  @IsISO8601({ strict: true })
  expiresAt?: string;

  @ApiPropertyOptional({
    default: false,
    description: 'Accept but do not send until POST /notifications/{id}/send is called.',
  })
  @IsOptional()
  @IsBoolean()
  hold?: boolean;
}

export class RecipientDto {
  @ApiProperty({ example: 'asha@example.com', description: 'Email address, E.164 number or device token.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(512)
  recipient!: string;

  @ApiPropertyOptional({ type: 'object', additionalProperties: true, description: 'Template variables.' })
  @IsOptional()
  @IsObject()
  variables?: Record<string, unknown>;
}

export class CreateNotificationDto extends MessageOptions {
  @ApiProperty({ example: 'asha@example.com', description: 'Email address, E.164 number or device token.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(512)
  recipient!: string;

  @ApiPropertyOptional({ type: 'object', additionalProperties: true, description: 'Template variables.' })
  @IsOptional()
  @IsObject()
  variables?: Record<string, unknown>;
}

export class CreateBulkDto extends PickType(MessageOptions, [
  'channel',
  'templateId',
  'subject',
  'body',
  'data',
  'priority',
  'scheduledAt',
  'expiresAt',
] as const) {
  @ApiProperty({ type: [RecipientDto], description: 'The maximum length is BULK_MAX_ITEMS (default 1000).' })
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => RecipientDto)
  recipients!: RecipientDto[];
}

export class ListNotificationsQuery extends PageQuery {
  @ApiPropertyOptional({ enum: NotificationStatus })
  @IsOptional()
  @IsEnum(NotificationStatus)
  status?: NotificationStatus;

  @ApiPropertyOptional({ enum: Channel })
  @IsOptional()
  @IsEnum(Channel)
  channel?: Channel;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  batchId?: string;

  @ApiPropertyOptional({ format: 'date-time', description: 'Created at or after.' })
  @IsOptional()
  @IsISO8601({ strict: true })
  from?: string;

  @ApiPropertyOptional({ format: 'date-time', description: 'Created before.' })
  @IsOptional()
  @IsISO8601({ strict: true })
  to?: string;
}

/** The public contract. Database rows never leave the service without this mapping. */
export class NotificationDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ nullable: true, type: String, format: 'uuid' }) batchId!: string | null;
  @ApiProperty({ enum: Channel }) channel!: Channel;
  @ApiProperty({ enum: Priority }) priority!: Priority;
  @ApiProperty({
    enum: NotificationStatus,
    description: 'SENT means a provider accepted it. Only DELIVERED confirms delivery.',
  })
  status!: NotificationStatus;
  @ApiProperty({ example: 'a***@example.com', description: 'Always masked.' }) recipient!: string;
  @ApiProperty({ nullable: true, type: String }) templateId!: string | null;
  @ApiProperty({ nullable: true, type: Number }) templateVersion!: number | null;
  @ApiProperty() attempts!: number;
  @ApiProperty({ nullable: true, type: String }) errorCode!: string | null;
  @ApiProperty({ nullable: true, type: String, format: 'date-time' }) scheduledAt!: string | null;
  @ApiProperty({ nullable: true, type: String, format: 'date-time' }) nextAttemptAt!: string | null;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiProperty({ nullable: true, type: String, format: 'date-time' }) sentAt!: string | null;
  @ApiProperty({ nullable: true, type: String, format: 'date-time' }) deliveredAt!: string | null;

  static from(n: Notification): NotificationDto {
    const iso = (d: Date | null) => d?.toISOString() ?? null;
    return {
      id: n.id,
      batchId: n.batchId,
      channel: n.channel,
      priority: n.priority,
      status: n.status,
      recipient: maskRecipient(n.recipient),
      templateId: n.templateId,
      templateVersion: n.templateVersion,
      attempts: n.attempts,
      errorCode: n.lastErrorCode,
      scheduledAt: iso(n.scheduledAt),
      nextAttemptAt: iso(n.nextAttemptAt),
      createdAt: n.createdAt.toISOString(),
      sentAt: iso(n.sentAt),
      deliveredAt: iso(n.deliveredAt),
    };
  }
}

export class NotificationPageDto {
  @ApiProperty({ type: [NotificationDto] }) items!: NotificationDto[];
  @ApiProperty({ nullable: true, type: String }) nextCursor!: string | null;
}

export class BulkAcceptedDto {
  @ApiProperty({ format: 'uuid' }) batchId!: string;
  @ApiProperty() accepted!: number;
  @ApiProperty({ type: [String], description: 'In the same order as the request’s recipients.' })
  notificationIds!: string[];
}
