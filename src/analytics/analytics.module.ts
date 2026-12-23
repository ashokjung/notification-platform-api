import { Controller, Get, Module, Query } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Channel } from '@prisma/client';
import { IsEnum, IsOptional, Matches } from 'class-validator';
import { ApiProblems } from '../common/api-docs';
import { badRequest } from '../common/errors';
import { PrismaService } from '../infra/prisma.service';
import { CurrentPrincipal, Roles } from '../security/decorators';
import type { Principal } from '../security/principal';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DAYS = 92;

export class AnalyticsQuery {
  @ApiPropertyOptional({
    example: '2026-12-01',
    description: 'First day, UTC. Default: 29 days before `to`.',
  })
  @IsOptional()
  @Matches(DAY, { message: 'from must be YYYY-MM-DD' })
  from?: string;

  @ApiPropertyOptional({ example: '2026-12-31', description: 'Last day, UTC, inclusive. Default: today.' })
  @IsOptional()
  @Matches(DAY, { message: 'to must be YYYY-MM-DD' })
  to?: string;

  @ApiPropertyOptional({ enum: Channel })
  @IsOptional()
  @IsEnum(Channel)
  channel?: Channel;
}

export class CountsDto {
  @ApiProperty() accepted!: number;
  @ApiProperty() sent!: number;
  @ApiProperty() delivered!: number;
  @ApiProperty() failed!: number;
  @ApiProperty() retried!: number;
  @ApiProperty() cancelled!: number;
}

export class ChannelTotalsDto extends CountsDto {
  @ApiProperty({ enum: Channel }) channel!: Channel;
  @ApiProperty({
    nullable: true,
    type: Number,
    description: 'delivered / sent. Stays 0 for providers that send no receipts, such as FCM.',
  })
  deliveryRate!: number | null;
}

export class DailyCountsDto extends CountsDto {
  @ApiProperty({ example: '2026-12-23' }) day!: string;
  @ApiProperty({ enum: Channel }) channel!: Channel;
}

export class AnalyticsDto {
  @ApiProperty() from!: string;
  @ApiProperty() to!: string;
  @ApiProperty({ type: [ChannelTotalsDto] }) channels!: ChannelTotalsDto[];
  @ApiProperty({ type: [DailyCountsDto] }) daily!: DailyCountsDto[];
}

const zero = (): CountsDto => ({ accepted: 0, sent: 0, delivered: 0, failed: 0, retried: 0, cancelled: 0 });
const isoDay = (d: Date) => d.toISOString().slice(0, 10);

@ApiTags('Analytics')
@ApiProblems(400, 401, 403)
@Controller({ path: 'analytics', version: '1' })
export class AnalyticsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  @Roles('viewer')
  @ApiOperation({ summary: 'Daily counts per channel. Usually a few seconds behind.' })
  @ApiOkResponse({ type: AnalyticsDto })
  async get(@CurrentPrincipal() principal: Principal, @Query() q: AnalyticsQuery): Promise<AnalyticsDto> {
    const to = parseDay(q.to ?? isoDay(new Date()), 'to');
    const from = q.from ? parseDay(q.from, 'from') : new Date(to.getTime() - 29 * 86_400_000);
    const days = (to.getTime() - from.getTime()) / 86_400_000 + 1;
    if (days < 1 || days > MAX_DAYS)
      throw badRequest('INVALID_RANGE', `Choose a range of 1 to ${MAX_DAYS} days.`);

    const rows = await this.prisma.dailyStat.findMany({
      where: {
        tenantId: principal.tenantId,
        day: { gte: from, lte: to },
        ...(q.channel && { channel: q.channel }),
      },
      orderBy: [{ day: 'asc' }, { channel: 'asc' }],
    });
    const daily = new Map<string, DailyCountsDto>();
    const channels = new Map<Channel, ChannelTotalsDto>();
    for (const row of rows) {
      const metric = row.metric as keyof CountsDto;
      const day = isoDay(row.day);
      const key = `${day}|${row.channel}`;
      const byDay = daily.get(key) ?? { day, channel: row.channel, ...zero() };
      const total = channels.get(row.channel) ?? { channel: row.channel, ...zero(), deliveryRate: null };
      byDay[metric] += Number(row.count);
      total[metric] += Number(row.count);
      daily.set(key, byDay);
      channels.set(row.channel, total);
    }
    for (const t of channels.values())
      t.deliveryRate = t.sent === 0 ? null : Math.round((t.delivered / t.sent) * 10_000) / 10_000;
    return {
      from: isoDay(from),
      to: isoDay(to),
      channels: [...channels.values()],
      daily: [...daily.values()],
    };
  }
}

function parseDay(value: string, field: string): Date {
  const date = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || isoDay(date) !== value)
    throw badRequest('INVALID_RANGE', `${field} is not a real date.`);
  return date;
}

@Module({ controllers: [AnalyticsController] })
export class AnalyticsModule {}
