import type { Tx } from '../infra/prisma.service';
import { routingKey, type EventEnvelope } from './events';

/**
 * Records events in the caller's transaction. The state change and its events
 * commit together or not at all; OutboxRelay publishes them afterwards.
 */
export async function appendEvents(tx: Tx, events: EventEnvelope[]): Promise<void> {
  if (events.length === 0) return;
  await tx.outboxEvent.createMany({
    data: events.map((e) => ({
      eventId: e.id,
      routingKey: routingKey(e),
      envelope: JSON.parse(JSON.stringify(e)) as object,
    })),
  });
}
