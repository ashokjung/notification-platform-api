import { Controller, HttpCode, Logger, Module, Post, Query, Req, type RawBodyRequest } from '@nestjs/common';
import { ApiBody, ApiNoContentResponse, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { WebhookAuthError, type Receipt } from '../channels/provider';
import { ChannelsModule } from '../channels/channels.module';
import { ProviderRegistry } from '../channels/provider.registry';
import { ApiProblems } from '../common/api-docs';
import { AppError, badRequest, notFound } from '../common/errors';
import { metrics } from '../common/metrics';
import { DeliveryModule } from '../delivery/delivery.module';
import { ReceiptsService } from '../delivery/receipts.service';
import { Public } from '../security/decorators';

@ApiTags('Webhooks')
@ApiProblems(400, 401, 404, 429)
@Controller({ path: 'webhooks', version: '1' })
export class WebhooksController {
  private readonly logger = new Logger(WebhooksController.name);

  constructor(
    private readonly registry: ProviderRegistry,
    private readonly receipts: ReceiptsService,
  ) {}

  /** Public because providers hold no token. Each request is authenticated by its signature. */
  @Post()
  @Public()
  @HttpCode(204)
  @ApiOperation({
    summary: 'Delivery receipts from providers',
    description: 'Needs no token. The provider signs the request, in the headers it defines.',
  })
  @ApiQuery({ name: 'provider', example: 'sendgrid' })
  @ApiBody({
    description: 'The payload exactly as the provider sends it. The format depends on the provider.',
    schema: { oneOf: [{ type: 'object' }, { type: 'array', items: { type: 'object' } }] },
  })
  @ApiNoContentResponse({ description: 'Stored. Repeats are ignored.' })
  async receive(@Query('provider') provider: string, @Req() req: RawBodyRequest<Request>): Promise<void> {
    const source = typeof provider === 'string' ? this.registry.receiptSource(provider) : undefined;
    if (!source) throw notFound('The webhook provider');

    let receipts: Receipt[];
    try {
      receipts = source.readReceipts({ rawBody: req.rawBody ?? Buffer.alloc(0), headers: req.headers });
    } catch (error) {
      if (error instanceof WebhookAuthError) {
        metrics.webhooks.inc({ provider, result: 'rejected' });
        this.logger.warn(`Rejected ${provider} webhook: ${error.message}`);
        throw new AppError(401, 'INVALID_SIGNATURE', 'The webhook could not be authenticated.');
      }
      metrics.webhooks.inc({ provider, result: 'malformed' });
      throw badRequest('MALFORMED_WEBHOOK', 'The webhook payload was not understood.');
    }
    await this.receipts.ingest(provider, receipts);
    metrics.webhooks.inc({ provider, result: 'accepted' });
  }
}

@Module({ imports: [ChannelsModule, DeliveryModule], controllers: [WebhooksController] })
export class WebhooksModule {}
