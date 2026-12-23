import type { Channel } from '@prisma/client';
import type { IncomingHttpHeaders } from 'node:http';

export interface OutboundMessage {
  notificationId: string;
  recipient: string;
  subject: string | null;
  body: string;
  data: Record<string, string>;
}

/**
 * The port every provider adapter implements. Delivery logic depends on this
 * and never on a vendor, so providers can be swapped by configuration.
 */
export interface ChannelProvider {
  readonly name: string;
  readonly channel: Channel;
  /** False when the provider never reports delivery. Such messages stay SENT. */
  readonly reportsDelivery: boolean;
  /** Resolves only once the provider has accepted the message; otherwise throws ProviderError. */
  send(message: OutboundMessage, signal: AbortSignal): Promise<{ messageId: string }>;
}

export type FailureKind =
  /** Definitely not accepted, and trying again may work. */
  | 'transient'
  /** Definitely not accepted, and trying again cannot work. */
  | 'permanent'
  /** No usable answer: the provider may have accepted it. Never fall back on this. */
  | 'ambiguous';

export class ProviderError extends Error {
  constructor(
    readonly kind: FailureKind,
    readonly code: string,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

export interface WebhookRequest {
  rawBody: Buffer;
  headers: IncomingHttpHeaders;
}

export interface Receipt {
  /** Unique per provider event; makes replays harmless. */
  eventId: string;
  messageId: string;
  outcome: 'delivered' | 'failed';
  errorCode?: string;
  occurredAt: Date;
}

/** Implemented by providers that send delivery receipts to our webhook. */
export interface ReceiptSource {
  /** Must authenticate the request before parsing, and throw WebhookAuthError if it cannot. */
  readReceipts(request: WebhookRequest): Receipt[];
}

export class WebhookAuthError extends Error {}

export const isReceiptSource = (p: ChannelProvider): p is ChannelProvider & ReceiptSource =>
  typeof (p as Partial<ReceiptSource>).readReceipts === 'function';
