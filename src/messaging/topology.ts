import type { Channel as DeliveryChannel, Priority } from '@prisma/client';
import type { Channel } from 'amqplib';

export const EVENTS_EXCHANGE = 'notifications.events';
/** Expired retry messages are dead-lettered here, which routes them back to work queues. */
export const WORK_EXCHANGE = 'notifications.work';
export const DEAD_LETTER_EXCHANGE = 'notifications.dlx';
export const DEAD_LETTER_QUEUE = 'notifications.dlq';
export const ANALYTICS_QUEUE = 'notifications.analytics';

export const CHANNELS: readonly DeliveryChannel[] = ['EMAIL', 'SMS', 'PUSH'];
export const PRIORITIES: readonly Priority[] = ['HIGH', 'NORMAL', 'BULK'];
export const DELIVERY_LIMIT = 10;

export const workQueue = (channel: DeliveryChannel, priority: Priority) =>
  `notifications.work.${channel}.${priority}`.toLowerCase();
export const retryQueue = (delayMs: number) => `notifications.retry.${delayMs}`;

export const allQueues = (retryDelays: readonly number[]): string[] => [
  ...CHANNELS.flatMap((c) => PRIORITIES.map((p) => workQueue(c, p))),
  ...retryDelays.map(retryQueue),
  ANALYTICS_QUEUE,
  DEAD_LETTER_QUEUE,
];

/** Dead-lettering that waits for the target queue's confirm before dropping the source copy. */
const deadLetterTo = (exchange: string) => ({
  'x-queue-type': 'quorum',
  'x-dead-letter-exchange': exchange,
  'x-dead-letter-strategy': 'at-least-once',
  'x-overflow': 'reject-publish',
});

/** Idempotent. Runs on every (re)connection, so a wiped broker heals itself. */
export async function assertTopology(ch: Channel, retryDelays: readonly number[]): Promise<void> {
  for (const name of [EVENTS_EXCHANGE, WORK_EXCHANGE, DEAD_LETTER_EXCHANGE])
    await ch.assertExchange(name, 'topic', { durable: true });

  await ch.assertQueue(DEAD_LETTER_QUEUE, { durable: true, arguments: { 'x-queue-type': 'quorum' } });
  await ch.bindQueue(DEAD_LETTER_QUEUE, DEAD_LETTER_EXCHANGE, '#');

  for (const channel of CHANNELS)
    for (const priority of PRIORITIES) {
      const queue = workQueue(channel, priority);
      const suffix = `${channel}.${priority}`.toLowerCase();
      await ch.assertQueue(queue, {
        durable: true,
        arguments: { ...deadLetterTo(DEAD_LETTER_EXCHANGE), 'x-delivery-limit': DELIVERY_LIMIT },
      });
      await ch.bindQueue(queue, EVENTS_EXCHANGE, `notification.queued.${suffix}`);
      await ch.bindQueue(queue, WORK_EXCHANGE, `notification.retry-scheduled.${suffix}.*`);
    }

  // One queue per delay. A single queue with per-message TTLs would let a
  // 30-minute message at the head block a 10-second one behind it.
  for (const delay of retryDelays) {
    await ch.assertQueue(retryQueue(delay), {
      durable: true,
      arguments: { ...deadLetterTo(WORK_EXCHANGE), 'x-message-ttl': delay },
    });
    await ch.bindQueue(retryQueue(delay), EVENTS_EXCHANGE, `notification.retry-scheduled.*.*.${delay}`);
  }

  await ch.assertQueue(ANALYTICS_QUEUE, {
    durable: true,
    arguments: { ...deadLetterTo(DEAD_LETTER_EXCHANGE), 'x-delivery-limit': DELIVERY_LIMIT },
  });
  // Bound to the events it counts, not to everything.
  for (const topic of ['requested', 'sent', 'delivered', 'failed', 'retry-scheduled', 'cancelled'])
    await ch.bindQueue(ANALYTICS_QUEUE, EVENTS_EXCHANGE, `notification.${topic}.#`);
}
