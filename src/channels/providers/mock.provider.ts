import type { Channel } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import {
  ProviderError,
  type ChannelProvider,
  type OutboundMessage,
  type Receipt,
  type ReceiptSource,
  type WebhookRequest,
} from '../provider';
import { hmacHeader, verifyHmacHeader } from '../signatures';

export const mockReceiptSchema = z.array(
  z.object({
    eventId: z.string().min(1).max(255),
    messageId: z.string().min(1).max(255),
    outcome: z.enum(['delivered', 'failed']),
    errorCode: z.string().max(64).optional(),
    occurredAt: z.iso.datetime(),
  }),
);

type Behaviour = 'permanent' | 'transient' | 'timeout' | 'bounce' | 'primary-down';
const SMS_ENDINGS: Record<string, Behaviour> = {
  '0001': 'permanent',
  '0002': 'transient',
  '0003': 'timeout',
  '0004': 'bounce',
  '0005': 'primary-down',
};

/**
 * Local stand-in for any channel. The recipient picks the outcome: put a
 * behaviour name in an email address or token (`bounce@example.com`), or end a
 * phone number with one of the codes above.
 */
export class MockProvider implements ChannelProvider, ReceiptSource {
  readonly reportsDelivery = true;
  readonly sent: OutboundMessage[] = [];

  constructor(
    readonly name: string,
    readonly channel: Channel,
    private readonly secret: string,
    private readonly tolerance: number,
    private readonly callbackUrl?: string,
  ) {}

  async send(message: OutboundMessage, signal: AbortSignal): Promise<{ messageId: string }> {
    const behaviour = this.behaviour(message.recipient);
    switch (behaviour) {
      case 'permanent':
        throw new ProviderError('permanent', 'INVALID_RECIPIENT', 'Mock: recipient refused');
      case 'transient':
        throw new ProviderError('transient', 'PROVIDER_UNAVAILABLE', 'Mock: unavailable');
      case 'timeout':
        await sleep(120_000, undefined, { signal }).catch(() => undefined);
        throw new ProviderError('ambiguous', 'TIMEOUT', 'Mock: no answer');
      case 'primary-down':
        if (!this.name.endsWith('-backup'))
          throw new ProviderError('transient', 'PROVIDER_UNAVAILABLE', 'Mock: primary is down');
    }
    this.sent.push(message);
    if (this.sent.length > 1000) this.sent.shift();
    const messageId = `${this.name}-${randomUUID()}`;
    if (this.callbackUrl) void this.sendReceipt(messageId, behaviour === 'bounce' ? 'failed' : 'delivered');
    return { messageId };
  }

  readReceipts({ rawBody, headers }: WebhookRequest): Receipt[] {
    verifyHmacHeader(this.secret, rawBody, headers['x-mock-signature'], this.tolerance);
    return mockReceiptSchema.parse(JSON.parse(rawBody.toString())).map(({ errorCode, ...r }) => ({
      ...r,
      ...(errorCode && { errorCode }),
      occurredAt: new Date(r.occurredAt),
    }));
  }

  private behaviour(recipient: string): Behaviour | undefined {
    if (this.channel === 'SMS') return SMS_ENDINGS[recipient.slice(-4)];
    return Object.values(SMS_ENDINGS).find((b) => recipient.includes(b));
  }

  private async sendReceipt(messageId: string, outcome: 'delivered' | 'failed'): Promise<void> {
    await sleep(300);
    const body = JSON.stringify([
      {
        eventId: randomUUID(),
        messageId,
        outcome,
        ...(outcome === 'failed' && { errorCode: 'BOUNCED' }),
        occurredAt: new Date().toISOString(),
      },
    ]);
    const url = `${this.callbackUrl}?provider=${this.name}`;
    const signature = hmacHeader(this.secret, body, Math.floor(Date.now() / 1000));
    await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-mock-signature': signature },
      body,
    }).catch(() => undefined);
  }
}
