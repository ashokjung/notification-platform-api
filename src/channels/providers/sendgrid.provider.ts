import { z } from 'zod';
import type { AppConfig } from '../../config/config';
import { callProvider } from '../http';
import {
  ProviderError,
  type ChannelProvider,
  type OutboundMessage,
  type Receipt,
  type ReceiptSource,
  type WebhookRequest,
} from '../provider';
import { checkFreshness, verifyEcdsa } from '../signatures';

const eventSchema = z.array(
  z.looseObject({
    event: z.string(),
    sg_event_id: z.string().optional(),
    sg_message_id: z.string().optional(),
    timestamp: z.number(),
    type: z.string().optional(),
  }),
);

/** SendGrid v3 Mail Send, with the signed Event Webhook for receipts. */
export class SendGridProvider implements ChannelProvider, ReceiptSource {
  readonly name = 'sendgrid';
  readonly channel = 'EMAIL';
  readonly reportsDelivery = true;

  constructor(private readonly config: AppConfig) {}

  async send(message: OutboundMessage, signal: AbortSignal): Promise<{ messageId: string }> {
    const res = await callProvider(`${this.config.SENDGRID_BASE_URL}/v3/mail/send`, {
      method: 'POST',
      signal,
      headers: {
        authorization: `Bearer ${this.config.SENDGRID_API_KEY}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        personalizations: [
          { to: [{ email: message.recipient }], custom_args: { notification_id: message.notificationId } },
        ],
        from: { email: this.config.SENDGRID_FROM },
        subject: message.subject,
        content: [{ type: 'text/html', value: message.body }],
      }),
    });
    const messageId = res.headers.get('x-message-id');
    if (!messageId) throw new ProviderError('ambiguous', 'NO_MESSAGE_ID', 'SendGrid returned no message id');
    return { messageId };
  }

  readReceipts({ rawBody, headers }: WebhookRequest): Receipt[] {
    const timestamp = headers['x-twilio-email-event-webhook-timestamp'];
    const signature = headers['x-twilio-email-event-webhook-signature'];
    verifyEcdsa(this.config.SENDGRID_WEBHOOK_PUBLIC_KEY!, rawBody, signature, timestamp);
    checkFreshness(Number(timestamp), this.config.WEBHOOK_TOLERANCE_SECONDS);

    return eventSchema.parse(JSON.parse(rawBody.toString())).flatMap((e) => {
      const outcome =
        e.event === 'delivered' ? 'delivered' : ['bounce', 'dropped'].includes(e.event) ? 'failed' : null;
      // Opens, clicks and deferrals say nothing final about delivery.
      if (!outcome || !e.sg_message_id || !e.sg_event_id) return [];
      return [
        {
          eventId: e.sg_event_id,
          // The webhook appends routing details after the id that the send call returned.
          messageId: e.sg_message_id.split('.')[0]!,
          outcome,
          ...(outcome === 'failed' && { errorCode: (e.type ?? e.event).toUpperCase().slice(0, 64) }),
          occurredAt: new Date(e.timestamp * 1000),
        },
      ];
    });
  }
}
