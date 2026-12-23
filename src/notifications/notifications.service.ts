import { Inject, Injectable } from '@nestjs/common';
import type { Channel, Notification, Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { badRequest, conflict, notFound, type FieldError } from '../common/errors';
import { metrics } from '../common/metrics';
import { pageArgs, toPage } from '../common/pagination';
import { correlationId } from '../common/request-context';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { PrismaService } from '../infra/prisma.service';
import { activeTraceparent, createEvent } from '../messaging/events';
import { appendEvents } from '../messaging/outbox';
import type { Principal } from '../security/principal';
import { render, type RenderedContent, type TemplateContent } from '../templates/render';
import { TemplatesService } from '../templates/templates.service';
import { AdmissionService } from './admission.service';
import {
  NotificationDto,
  type BulkAcceptedDto,
  type CreateBulkDto,
  type CreateNotificationDto,
  type ListNotificationsQuery,
  type NotificationPageDto,
  type RecipientDto,
} from './dto';
import { IdempotencyService, type IdempotentCall } from './idempotency.service';
import { transition } from './lifecycle';
import { recipientProblem } from './recipient';

export interface Accepted<T> {
  body: T;
  replayed: boolean;
}

type NewNotification = Prisma.NotificationCreateManyInput & { id: string };
const INSERT_CHUNK = 500;

@Injectable()
export class NotificationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly templates: TemplatesService,
    private readonly admission: AdmissionService,
    private readonly idempotency: IdempotencyService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async create(
    principal: Principal,
    dto: CreateNotificationDto,
    key?: string,
  ): Promise<Accepted<NotificationDto>> {
    const call = this.idempotency.describe(principal.tenantId, 'notifications.create', key, dto);
    return this.once(call, 1, async () => {
      const [row] = await this.build(principal, dto, [dto], null, () => '');
      const now = new Date();
      return {
        rows: [row!],
        body: NotificationDto.from({ ...EMPTY, ...row!, createdAt: now, updatedAt: now } as Notification),
      };
    });
  }

  async createBulk(
    principal: Principal,
    dto: CreateBulkDto,
    key?: string,
  ): Promise<Accepted<BulkAcceptedDto>> {
    if (dto.recipients.length > this.config.BULK_MAX_ITEMS)
      throw badRequest('BATCH_TOO_LARGE', `Send at most ${this.config.BULK_MAX_ITEMS} recipients per call.`);
    const call = this.idempotency.describe(principal.tenantId, 'notifications.bulk', key, dto);
    return this.once(call, dto.recipients.length, async () => {
      const batchId = randomUUID();
      const rows = await this.build(
        principal,
        { priority: 'BULK', ...dto },
        dto.recipients,
        batchId,
        (i) => `recipients.${i}.`,
      );
      return {
        rows,
        body: { batchId, accepted: rows.length, notificationIds: rows.map((r) => r.id) },
      };
    });
  }

  async list(principal: Principal, q: ListNotificationsQuery): Promise<NotificationPageDto> {
    const page = pageArgs(q);
    const found = await this.prisma.notification.findMany({
      ...page,
      where: {
        AND: [
          page.where,
          {
            tenantId: principal.tenantId,
            ...(q.status && { status: q.status }),
            ...(q.channel && { channel: q.channel }),
            ...(q.batchId && { batchId: q.batchId }),
            createdAt: {
              ...(q.from && { gte: new Date(q.from) }),
              ...(q.to && { lt: new Date(q.to) }),
            },
          },
        ],
      },
    });
    const { rows, nextCursor } = toPage(found, q.limit);
    return { items: rows.map((row) => NotificationDto.from(row)), nextCursor };
  }

  async get(principal: Principal, id: string): Promise<NotificationDto> {
    return NotificationDto.from(await this.load(principal, id));
  }

  /**
   * Releases a held or scheduled notification now, or resends a failed one.
   * It only marks the row as due: the dispatcher still applies fairness limits.
   */
  async send(principal: Principal, id: string): Promise<NotificationDto> {
    const n = await this.load(principal, id);
    switch (n.status) {
      case 'ACCEPTED':
      case 'SCHEDULED':
        await this.prisma.notification.updateMany({
          where: { id, tenantId: n.tenantId, status: { in: ['ACCEPTED', 'SCHEDULED'] } },
          data: { dueAt: new Date() },
        });
        break;
      case 'FAILED': {
        await this.admission.admit(n.tenantId, 1);
        await this.prisma.$transaction((tx) =>
          transition(tx, n, 'ACCEPTED', {
            detail: 'Resend requested',
            data: {
              dueAt: new Date(),
              expiresAt: null,
              lastErrorCode: null,
              lastErrorMessage: null,
              // The attempt counter keeps rising because it is also the fencing token.
              maxAttempts: n.attempts + this.config.MAX_ATTEMPTS,
            },
          }),
        );
        break;
      }
      case 'QUEUED':
      case 'PROCESSING':
      case 'RETRY_SCHEDULED':
        break; // Already on its way; repeating the call is harmless.
      default:
        throw conflict('INVALID_STATE', `A ${n.status} notification cannot be sent.`);
    }
    return this.get(principal, id);
  }

  async cancel(principal: Principal, id: string): Promise<NotificationDto> {
    const n = await this.load(principal, id);
    const cancelled = await this.prisma.$transaction(async (tx) => {
      if (!(await transition(tx, n, 'CANCELLED', { data: { nextAttemptAt: null } }))) return false;
      await appendEvents(tx, [
        createEvent('NotificationCancelled', n, {
          notificationId: n.id,
          channel: n.channel,
          priority: n.priority,
        }),
      ]);
      return true;
    });
    const after = await this.load(principal, id);
    if (!cancelled && after.status !== 'CANCELLED')
      throw conflict('INVALID_STATE', `A ${after.status} notification can no longer be cancelled.`);
    return NotificationDto.from(after);
  }

  private async load(principal: Principal, id: string): Promise<Notification> {
    const row = await this.prisma.notification.findFirst({ where: { id, tenantId: principal.tenantId } });
    if (!row) throw notFound('The notification');
    return row;
  }

  /** Replay check, then limits, then one transaction for key + rows + events. */
  private async once<T extends object>(
    call: IdempotentCall,
    cost: number,
    prepare: () => Promise<{ rows: NewNotification[]; body: T }>,
  ): Promise<Accepted<T>> {
    const previous = await this.idempotency.replay<T>(call);
    if (previous) return { body: previous, replayed: true };

    const { rows, body } = await prepare();
    await this.admission.admit(call.tenantId, cost);
    const won = await this.prisma.$transaction(async (tx) => {
      if (!(await this.idempotency.claim(tx, call, body))) return false;
      // Chunked statements keep parameter counts and lock times bounded.
      for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
        const chunk = rows.slice(i, i + INSERT_CHUNK);
        await tx.notification.createMany({ data: chunk });
        await tx.statusChange.createMany({
          data: chunk.map((r) => ({ tenantId: r.tenantId, notificationId: r.id, status: r.status })),
        });
        await appendEvents(
          tx,
          chunk.map((r) =>
            createEvent('NotificationRequested', r, {
              notificationId: r.id,
              channel: r.channel,
              priority: r.priority ?? 'NORMAL',
              batchId: r.batchId ?? null,
            }),
          ),
        );
      }
      return true;
    });
    if (won) {
      for (const r of rows) metrics.transitions.inc({ channel: r.channel, status: r.status });
      return { body, replayed: false };
    }
    const winner = await this.idempotency.replay<T>(call);
    if (!winner) throw conflict('IDEMPOTENCY_CONFLICT', 'A request with this key is in progress. Retry.');
    return { body: winner, replayed: true };
  }

  /**
   * Validates and renders everything up front. Content is stored rendered, so
   * editing a template never changes a notification that was already accepted.
   */
  private async build(
    principal: Principal,
    options: Omit<CreateNotificationDto, 'recipient' | 'variables'>,
    recipients: RecipientDto[],
    batchId: string | null,
    path: (index: number) => string,
  ): Promise<NewNotification[]> {
    const { channel } = options;
    const now = Date.now();
    const scheduledAt = options.scheduledAt ? new Date(options.scheduledAt) : null;
    const expiresAt = options.expiresAt ? new Date(options.expiresAt) : null;
    if (scheduledAt && options.hold)
      throw badRequest('INVALID_REQUEST', 'Use either hold or scheduledAt, not both.');
    if (expiresAt && expiresAt.getTime() <= Math.max(now, scheduledAt?.getTime() ?? 0))
      throw badRequest('INVALID_REQUEST', 'expiresAt must be after the send time.');

    const template = await this.content(principal, options);
    const isFuture = scheduledAt !== null && scheduledAt.getTime() > now;
    const errors: FieldError[] = [];
    const rows: NewNotification[] = [];
    recipients.forEach((r, i) => {
      const problem = recipientProblem(channel, r.recipient);
      if (problem) errors.push({ field: `${path(i)}recipient`, message: problem });
      const { content, missing } = render(channel, template, r.variables ?? {});
      for (const name of missing)
        errors.push({ field: `${path(i)}variables.${name}`, message: 'is required by the template' });
      const issue = contentProblem(channel, content);
      if (issue) errors.push({ field: `${path(i)}${issue.field}`, message: issue.message });
      rows.push({
        id: randomUUID(),
        tenantId: principal.tenantId,
        batchId,
        channel,
        priority: options.priority ?? 'NORMAL',
        status: isFuture ? 'SCHEDULED' : 'ACCEPTED',
        recipient: r.recipient,
        subject: content.subject,
        body: content.body,
        ...(options.data && { data: options.data as Prisma.InputJsonObject }),
        templateId: options.templateId ?? null,
        templateVersion: template.version ?? null,
        correlationId: correlationId(),
        traceparent: activeTraceparent() ?? null,
        createdBy: principal.subject,
        scheduledAt,
        dueAt: options.hold ? null : (scheduledAt ?? new Date(now)),
        expiresAt,
        maxAttempts: this.config.MAX_ATTEMPTS,
      });
    });
    // All or nothing: a partly accepted batch is hard for callers to retry safely.
    if (errors.length)
      throw badRequest('VALIDATION_FAILED', 'Some fields are not valid.', errors.slice(0, 50));
    return rows;
  }

  private async content(
    principal: Principal,
    o: { channel: Channel; templateId?: string; subject?: string; body?: string },
  ): Promise<TemplateContent> {
    if (!o.templateId) {
      if (!o.body) throw badRequest('INVALID_REQUEST', 'Send either templateId or body.');
      return { subject: o.subject ?? null, body: o.body, literal: true };
    }
    if (o.body !== undefined || o.subject !== undefined)
      throw badRequest('INVALID_REQUEST', 'Send either templateId or subject and body, not both.');
    const template = await this.templates.forSending(principal.tenantId, o.templateId);
    if (template.channel !== o.channel)
      throw badRequest('INVALID_REQUEST', `The template is for ${template.channel}, not ${o.channel}.`);
    return template;
  }
}

/** Column defaults, so an accepted row can be mapped to a DTO without reading it back. */
const EMPTY = {
  attempts: 0,
  lastErrorCode: null,
  nextAttemptAt: null,
  sentAt: null,
  deliveredAt: null,
};

function contentProblem(channel: Channel, c: RenderedContent): FieldError | undefined {
  if (channel === 'EMAIL' && !c.subject) return { field: 'subject', message: 'is required for email' };
  if (channel === 'SMS' && c.body.length > 1600)
    return { field: 'body', message: 'must be at most 1600 characters for SMS' };
  // FCM limits the whole payload to 4 KB.
  if (channel === 'PUSH' && Buffer.byteLength(c.body) > 3000)
    return { field: 'body', message: 'must be at most 3000 bytes for push' };
  return undefined;
}
