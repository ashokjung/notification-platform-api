import { randomUUID } from 'node:crypto';
import {
  PoisonMessageError,
  createEvent,
  parseEnvelope,
  routingKey,
  type EventData,
  type EventType,
} from '../../src/messaging/events';

const base = {
  notificationId: '6f0c5b1e-7d0f-4c55-9f43-0d4d5f6b1a11',
  channel: 'EMAIL',
  priority: 'HIGH',
} as const;

/** One valid example per event. Changing a contract must break this file. */
const EXAMPLES: { [T in EventType]: { data: EventData<T>; key: string } } = {
  NotificationRequested: { data: { ...base, batchId: null }, key: 'notification.requested.email.high' },
  NotificationQueued: { data: { ...base, attempt: 1 }, key: 'notification.queued.email.high' },
  NotificationProcessingStarted: {
    data: { ...base, attempt: 1 },
    key: 'notification.processing-started.email.high',
  },
  NotificationSent: { data: { ...base, attempt: 1, provider: 'p' }, key: 'notification.sent.email.high' },
  NotificationDelivered: { data: { ...base, provider: 'p' }, key: 'notification.delivered.email.high' },
  NotificationFailed: { data: { ...base, errorCode: 'X' }, key: 'notification.failed.email.high' },
  NotificationRetryScheduled: {
    data: { ...base, attempt: 2, delayMs: 10_000, errorCode: 'X' },
    key: 'notification.retry-scheduled.email.high.10000',
  },
  NotificationCancelled: { data: base, key: 'notification.cancelled.email.high' },
};
const meta = { tenantId: 'acme', correlationId: 'c-1' };
const parse = (value: unknown) => parseEnvelope(Buffer.from(JSON.stringify(value)));

describe('event contracts', () => {
  it.each(Object.entries(EXAMPLES))(
    '%s survives the wire and has a stable routing key',
    (type, { data, key }) => {
      const event = createEvent(type as EventType, meta, data);
      expect(parse(event)).toEqual(event);
      expect(event).toMatchObject({ version: 1, ...meta });
      expect(routingKey(event)).toBe(key);
    },
  );

  it('accepts optional fields added by a newer producer', () => {
    const event = createEvent('NotificationQueued', meta, EXAMPLES.NotificationQueued.data);
    expect(parse({ ...event, region: 'eu', data: { ...event.data, hint: 1 } })).toMatchObject({
      id: event.id,
    });
  });

  const valid = createEvent('NotificationQueued', meta, EXAMPLES.NotificationQueued.data);
  it.each([
    ['not JSON', 'oops'],
    ['an unknown type', { ...valid, type: 'NotificationExploded' }],
    ['an unsupported version', { ...valid, version: 2 }],
    ['a missing tenant', { ...valid, tenantId: undefined }],
    ['data that breaks the contract', { ...valid, data: { ...valid.data, attempt: 0 } }],
    ['a bad id', { ...valid, id: '1' }],
  ])('treats %s as poison', (_, value) => {
    const content = Buffer.from(typeof value === 'string' ? value : JSON.stringify(value));
    expect(() => parseEnvelope(content)).toThrow(PoisonMessageError);
  });

  it('continues the trace of the original request', () => {
    const traceparent = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
    const event = createEvent(
      'NotificationQueued',
      { ...meta, traceparent },
      EXAMPLES.NotificationQueued.data,
    );
    expect(parse(event).traceparent).toBe(traceparent);
  });

  it('refuses to create an invalid event', () => {
    expect(() =>
      createEvent('NotificationQueued', meta, { ...base, notificationId: 'x', attempt: 1 }),
    ).toThrow();
    expect(() =>
      createEvent('NotificationSent', meta, { ...base, notificationId: randomUUID(), attempt: 1 } as never),
    ).toThrow();
  });
});
