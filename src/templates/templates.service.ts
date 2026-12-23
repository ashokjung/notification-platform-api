import { Injectable } from '@nestjs/common';
import { Prisma, type Channel } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { badRequest, conflict, notFound } from '../common/errors';
import { pageArgs, toPage } from '../common/pagination';
import { PrismaService } from '../infra/prisma.service';
import { RedisService } from '../infra/redis.service';
import {
  TemplateDto,
  type CreateTemplateDto,
  type ListTemplatesQuery,
  type TemplatePageDto,
  type UpdateTemplateDto,
} from './dto';
import type { TemplateContent } from './render';

const CACHE_SECONDS = 60;
const cacheKey = (tenantId: string, id: string) => `template:${tenantId}:${id}`;

@Injectable()
export class TemplatesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  async create(tenantId: string, dto: CreateTemplateDto): Promise<TemplateDto> {
    requireSubject(dto.channel, dto.subject);
    try {
      const row = await this.prisma.template.create({
        data: { ...dto, subject: dto.subject ?? null, id: randomUUID(), tenantId },
      });
      return TemplateDto.from(row);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
        throw conflict('TEMPLATE_EXISTS', `A ${dto.channel} template named "${dto.name}" already exists.`);
      throw error;
    }
  }

  async list(tenantId: string, q: ListTemplatesQuery): Promise<TemplatePageDto> {
    const page = pageArgs(q);
    const found = await this.prisma.template.findMany({
      ...page,
      where: { AND: [page.where, { tenantId, ...(q.channel && { channel: q.channel }) }] },
    });
    const { rows, nextCursor } = toPage(found, q.limit);
    return { items: rows.map((row) => TemplateDto.from(row)), nextCursor };
  }

  async update(tenantId: string, id: string, dto: UpdateTemplateDto): Promise<TemplateDto> {
    const existing = await this.prisma.template.findFirst({ where: { id, tenantId } });
    if (!existing) throw notFound('The template');
    requireSubject(existing.channel, dto.subject);
    const { count } = await this.prisma.template.updateMany({
      where: { id, tenantId, version: dto.version },
      data: { subject: dto.subject ?? null, body: dto.body, version: { increment: 1 } },
    });
    if (count === 0)
      throw conflict('VERSION_CONFLICT', 'The template changed since you read it. Fetch it and try again.');
    await this.redis.drop(cacheKey(tenantId, id));
    return TemplateDto.from(await this.prisma.template.findFirstOrThrow({ where: { id, tenantId } }));
  }

  /** Cached because every templated request reads it and templates rarely change. */
  async forSending(tenantId: string, id: string): Promise<TemplateContent & { channel: Channel }> {
    const template = await this.redis.cached(cacheKey(tenantId, id), CACHE_SECONDS, () =>
      this.prisma.template.findFirst({
        where: { id, tenantId },
        select: { channel: true, subject: true, body: true, version: true },
      }),
    );
    if (!template) throw notFound('The template');
    return template;
  }
}

function requireSubject(channel: Channel, subject: string | undefined): void {
  if (channel === 'EMAIL' && !subject)
    throw badRequest('VALIDATION_FAILED', 'Some fields are not valid.', [
      { field: 'subject', message: 'is required for email' },
    ]);
}
