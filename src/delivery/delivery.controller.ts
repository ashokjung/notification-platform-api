import { Controller, Get, Param, ParseUUIDPipe } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiProperty, ApiTags } from '@nestjs/swagger';
import { AttemptOutcome, NotificationStatus } from '@prisma/client';
import { ApiProblems } from '../common/api-docs';
import { notFound } from '../common/errors';
import { PrismaService } from '../infra/prisma.service';
import { CurrentPrincipal, Roles } from '../security/decorators';
import type { Principal } from '../security/principal';

export class DeliveryAttemptDto {
  @ApiProperty() attempt!: number;
  @ApiProperty({ nullable: true, type: String }) provider!: string | null;
  @ApiProperty({ enum: AttemptOutcome }) outcome!: AttemptOutcome;
  @ApiProperty({ nullable: true, type: String }) errorCode!: string | null;
  @ApiProperty() durationMs!: number;
  @ApiProperty({ format: 'date-time' }) at!: string;
}

export class StatusChangeDto {
  @ApiProperty({ enum: NotificationStatus }) status!: NotificationStatus;
  @ApiProperty({ nullable: true, type: String }) detail!: string | null;
  @ApiProperty({ format: 'date-time' }) at!: string;
}

export class DeliveryDto {
  @ApiProperty({ format: 'uuid' }) notificationId!: string;
  @ApiProperty({ enum: NotificationStatus }) status!: NotificationStatus;
  @ApiProperty({ description: 'True only when a provider receipt confirmed delivery.' })
  deliveryConfirmed!: boolean;
  @ApiProperty({ type: [DeliveryAttemptDto] }) attempts!: DeliveryAttemptDto[];
  @ApiProperty({ type: [StatusChangeDto] }) timeline!: StatusChangeDto[];
}

@ApiTags('Delivery')
@ApiProblems(400, 401, 403, 404)
@Controller({ path: 'delivery', version: '1' })
export class DeliveryController {
  constructor(private readonly prisma: PrismaService) {}

  @Get(':id')
  @Roles('viewer')
  @ApiOperation({ summary: 'Attempts and status history for a notification ID' })
  @ApiOkResponse({ type: DeliveryDto })
  async get(
    @CurrentPrincipal() principal: Principal,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<DeliveryDto> {
    const n = await this.prisma.notification.findFirst({
      where: { id, tenantId: principal.tenantId },
      include: { attemptLog: { orderBy: { attempt: 'asc' } }, timeline: { orderBy: { id: 'asc' } } },
    });
    if (!n) throw notFound('The notification');
    return {
      notificationId: n.id,
      status: n.status,
      deliveryConfirmed: n.status === 'DELIVERED',
      attempts: n.attemptLog.map((a) => ({
        attempt: a.attempt,
        provider: a.provider,
        outcome: a.outcome,
        errorCode: a.errorCode,
        durationMs: a.durationMs,
        at: a.createdAt.toISOString(),
      })),
      timeline: n.timeline.map((t) => ({
        status: t.status,
        detail: t.detail,
        at: t.occurredAt.toISOString(),
      })),
    };
  }
}
