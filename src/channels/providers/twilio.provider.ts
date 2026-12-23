import { z } from 'zod';
import type { AppConfig } from '../../config/config';
import { callProvider } from '../http';
import type { ChannelProvider, OutboundMessage, Receipt, ReceiptSource, WebhookRequest } from '../provider';
import { verifyTwilio } from '../signatures';

/** Twilio Programmable Messaging, with status callbacks for receipts. */
export class TwilioProvider implements ChannelProvider, ReceiptSource {
  readonly name = 'twilio';
  readonly channel = 'SMS';
  readonly reportsDelivery = true;

  constructor(private readonly config: AppConfig) {}

  async send(message: OutboundMessage, signal: AbortSignal): Promise<{ messageId: string }> {
    const { TWILIO_ACCOUNT_SID: sid, TWILIO_AUTH_TOKEN: token } = this.config;
    const res = await callProvider(
      `${this.config.TWILIO_BASE_URL}/2010-04-01/Accounts/${sid}/Messages.json`,
      {
        method: 'POST',
        signal,
        headers: { authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}` },
        body: new URLSearchParams({
          To: message.recipient,
          From: this.config.TWILIO_FROM!,
          Body: message.body,
          StatusCallback: this.config.TWILIO_STATUS_CALLBACK_URL!,
        }),
      },
    );
    return { messageId: z.object({ sid: z.string() }).parse(await res.json()).sid };
  }

  readReceipts({ rawBody, headers }: WebhookRequest): Receipt[] {
    const params = new URLSearchParams(rawBody.toString());
    verifyTwilio(
      this.config.TWILIO_AUTH_TOKEN!,
      this.config.TWILIO_STATUS_CALLBACK_URL!,
      params,
      headers['x-twilio-signature'],
    );
    const status = params.get('MessageStatus');
    const messageId = params.get('MessageSid');
    if (!messageId || !status || !['delivered', 'undelivered', 'failed'].includes(status)) return [];
    const code = params.get('ErrorCode');
    return [
      {
        // Twilio signs no timestamp, so this key is what stops replays.
        eventId: `${messageId}:${status}`,
        messageId,
        outcome: status === 'delivered' ? 'delivered' : 'failed',
        ...(code && { errorCode: `TWILIO_${code}`.slice(0, 64) }),
        occurredAt: new Date(),
      },
    ];
  }
}
