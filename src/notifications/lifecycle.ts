import type { Channel, Notification, NotificationStatus, Prisma } from '@prisma/client';
import { metrics } from '../common/metrics';
import type { Tx } from '../infra/prisma.service';

/** The complete state machine. Any change not listed here is refused. */
export const TRANSITIONS: Readonly<Record<NotificationStatus, readonly NotificationStatus[]>> = {
  ACCEPTED: ['QUEUED', 'CANCELLED'],
  SCHEDULED: ['QUEUED', 'CANCELLED'],
  QUEUED: ['PROCESSING', 'CANCELLED'],
  PROCESSING: ['SENT', 'RETRY_SCHEDULED', 'FAILED'],
  RETRY_SCHEDULED: ['PROCESSING', 'CANCELLED'],
  SENT: ['DELIVERED', 'FAILED'], // FAILED here means a receipt reported a bounce
  FAILED: ['ACCEPTED'], // explicit resend by a caller
  DELIVERED: [],
  CANCELLED: [],
};

export const sourcesOf = (to: NotificationStatus): NotificationStatus[] =>
  (Object.keys(TRANSITIONS) as NotificationStatus[]).filter((from) => TRANSITIONS[from].includes(to));

export interface TransitionTarget {
  id: string;
  tenantId: string;
  channel: Channel;
}

/**
 * Moves a notification to `to` with a single conditional UPDATE, so concurrent
 * workers, cancels and webhooks cannot both win. Returns the updated row, or null
 * when it was no longer in a state that allows the move.
 */
export async function transition(
  tx: Tx,
  target: TransitionTarget,
  to: NotificationStatus,
  options: {
    data?: Prisma.NotificationUpdateManyMutationInput;
    detail?: string;
    where?: Prisma.NotificationWhereInput;
  } = {},
): Promise<Notification | null> {
  const [updated] = await tx.notification.updateManyAndReturn({
    where: {
      AND: [{ id: target.id, tenantId: target.tenantId, status: { in: sourcesOf(to) } }, options.where ?? {}],
    },
    data: { ...options.data, status: to },
  });
  if (!updated) return null;
  await tx.statusChange.create({
    data: {
      tenantId: target.tenantId,
      notificationId: target.id,
      status: to,
      detail: options.detail ?? null,
    },
  });
  metrics.transitions.inc({ channel: target.channel, status: to });
  return updated;
}
