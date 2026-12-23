import { context, propagation } from '@opentelemetry/api';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';

/**
 * Event contracts. Rules for changing them:
 *  - adding an optional field is compatible and keeps the version;
 *  - anything else gets a new version, published next to the old one until
 *    every consumer has moved;
 *  - events carry identifiers, never recipients or message content.
 */
export const EVENT_VERSION = 1;

const channel = z.enum(['EMAIL', 'SMS', 'PUSH']);
const priority = z.enum(['HIGH', 'NORMAL', 'BULK']);
const base = z.object({ notificationId: z.uuid(), channel, priority });
const attempt = z.number().int().min(1);

const dataSchemas = {
  NotificationRequested: base.extend({ batchId: z.uuid().nullable() }),
  /** `attempt` is the attempt this message authorises. See DeliveryProcessor. */
  NotificationQueued: base.extend({ attempt }),
  NotificationProcessingStarted: base.extend({ attempt }),
  /** A provider accepted the message. Not the same as NotificationDelivered. */
  NotificationSent: base.extend({ attempt, provider: z.string() }),
  NotificationDelivered: base.extend({ provider: z.string() }),
  NotificationFailed: base.extend({ errorCode: z.string() }),
  NotificationRetryScheduled: base.extend({
    attempt,
    delayMs: z.number().int().positive(),
    errorCode: z.string(),
  }),
  NotificationCancelled: base,
} as const;

export type EventType = keyof typeof dataSchemas;
export type EventData<T extends EventType> = z.infer<(typeof dataSchemas)[T]>;

export interface EventEnvelope<T extends EventType = EventType> {
  id: string;
  type: T;
  version: number;
  occurredAt: string;
  tenantId: string;
  correlationId: string;
  traceparent?: string | undefined;
  data: EventData<T>;
}

const envelopeSchema = z.object({
  id: z.uuid(),
  type: z.enum(Object.keys(dataSchemas) as [EventType, ...EventType[]]),
  version: z.literal(EVENT_VERSION),
  occurredAt: z.iso.datetime(),
  tenantId: z.string().min(1),
  correlationId: z.string().min(1),
  traceparent: z.string().optional(),
  data: z.unknown(),
});

/** Thrown for messages that can never succeed; the consumer dead-letters them. */
export class PoisonMessageError extends Error {}

export function parseEnvelope(content: Buffer): EventEnvelope {
  try {
    const envelope = envelopeSchema.parse(JSON.parse(content.toString('utf8')));
    return { ...envelope, data: dataSchemas[envelope.type].parse(envelope.data) } as EventEnvelope;
  } catch (error) {
    throw new PoisonMessageError(`Unreadable event: ${(error as Error).message.slice(0, 300)}`);
  }
}

export function activeTraceparent(): string | undefined {
  const carrier: { traceparent?: string } = {};
  propagation.inject(context.active(), carrier);
  return carrier.traceparent;
}

export function createEvent<T extends EventType>(
  type: T,
  meta: { tenantId: string; correlationId: string; traceparent?: string | null | undefined },
  data: EventData<T>,
): EventEnvelope<T> {
  const traceparent = meta.traceparent ?? activeTraceparent();
  return {
    id: randomUUID(),
    type,
    version: EVENT_VERSION,
    occurredAt: new Date().toISOString(),
    tenantId: meta.tenantId,
    correlationId: meta.correlationId,
    ...(traceparent && { traceparent }),
    data: dataSchemas[type].parse(data) as EventData<T>,
  };
}

const TOPIC: Record<EventType, string> = {
  NotificationRequested: 'requested',
  NotificationQueued: 'queued',
  NotificationProcessingStarted: 'processing-started',
  NotificationSent: 'sent',
  NotificationDelivered: 'delivered',
  NotificationFailed: 'failed',
  NotificationRetryScheduled: 'retry-scheduled',
  NotificationCancelled: 'cancelled',
};

/** `notification.<event>.<channel>.<priority>`, plus the delay for retries. */
export function routingKey(event: EventEnvelope): string {
  const parts = ['notification', TOPIC[event.type], event.data.channel, event.data.priority];
  if (event.type === 'NotificationRetryScheduled')
    parts.push(String((event.data as EventData<'NotificationRetryScheduled'>).delayMs));
  return parts.join('.').toLowerCase();
}
