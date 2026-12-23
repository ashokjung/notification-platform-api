import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBody,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { ApiProblems } from '../common/api-docs';
import { CurrentPrincipal, Roles } from '../security/decorators';
import type { Principal } from '../security/principal';
import { bulkExamples, notificationExamples } from './api-examples';
import {
  BulkAcceptedDto,
  CreateBulkDto,
  CreateNotificationDto,
  ListNotificationsQuery,
  NotificationDto,
  NotificationPageDto,
} from './dto';
import { NotificationsService, type Accepted } from './notifications.service';

const IdempotencyHeader = () =>
  ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description: 'Unique per logical request. Repeats return the original response.',
  });

@ApiTags('Notifications')
@ApiProblems(400, 401, 403, 429)
@Controller({ path: 'notifications', version: '1' })
export class NotificationsController {
  constructor(private readonly service: NotificationsService) {}

  @Post()
  @HttpCode(202)
  @Roles('sender')
  @IdempotencyHeader()
  @ApiProblems(422)
  @ApiOperation({ summary: 'Accept one notification for sending' })
  @ApiBody({ type: CreateNotificationDto, examples: notificationExamples })
  @ApiAcceptedResponse({
    type: NotificationDto,
    description: 'Stored and guaranteed to be processed. Not yet sent.',
  })
  async create(
    @CurrentPrincipal() principal: Principal,
    @Body() dto: CreateNotificationDto,
    @Res({ passthrough: true }) res: Response,
    @Headers('idempotency-key') key?: string,
  ): Promise<NotificationDto> {
    const result = await this.service.create(principal, dto, key);
    res.location(`/api/v1/notifications/${result.body.id}`);
    return reply(res, result);
  }

  @Post('bulk')
  @HttpCode(202)
  @Roles('sender')
  @IdempotencyHeader()
  @ApiProblems(422)
  @ApiOperation({ summary: 'Accept the same message for many recipients' })
  @ApiBody({ type: CreateBulkDto, examples: bulkExamples })
  @ApiAcceptedResponse({ type: BulkAcceptedDto })
  async createBulk(
    @CurrentPrincipal() principal: Principal,
    @Body() dto: CreateBulkDto,
    @Res({ passthrough: true }) res: Response,
    @Headers('idempotency-key') key?: string,
  ): Promise<BulkAcceptedDto> {
    const result = await this.service.createBulk(principal, dto, key);
    res.location(`/api/v1/notifications?batchId=${result.body.batchId}`);
    return reply(res, result);
  }

  @Get()
  @Roles('viewer')
  @ApiOperation({ summary: 'List notifications, newest first' })
  @ApiOkResponse({ type: NotificationPageDto })
  list(
    @CurrentPrincipal() principal: Principal,
    @Query() query: ListNotificationsQuery,
  ): Promise<NotificationPageDto> {
    return this.service.list(principal, query);
  }

  @Get(':id')
  @Roles('viewer')
  @ApiProblems(404)
  @ApiOperation({ summary: 'Get one notification' })
  @ApiOkResponse({ type: NotificationDto })
  get(
    @CurrentPrincipal() principal: Principal,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<NotificationDto> {
    return this.service.get(principal, id);
  }

  @Post(':id/send')
  @HttpCode(202)
  @Roles('sender')
  @ApiProblems(404, 409)
  @ApiOperation({ summary: 'Release a held or scheduled notification now, or resend a failed one' })
  @ApiAcceptedResponse({ type: NotificationDto })
  send(
    @CurrentPrincipal() principal: Principal,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<NotificationDto> {
    return this.service.send(principal, id);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @Roles('sender')
  @ApiProblems(404, 409)
  @ApiOperation({ summary: 'Cancel a notification that no worker has picked up' })
  @ApiOkResponse({ type: NotificationDto })
  cancel(
    @CurrentPrincipal() principal: Principal,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<NotificationDto> {
    return this.service.cancel(principal, id);
  }
}

function reply<T>(res: Response, result: Accepted<T>): T {
  if (result.replayed) res.setHeader('Idempotent-Replayed', 'true');
  return result.body;
}
