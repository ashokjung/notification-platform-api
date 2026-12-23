import { Inject, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { badRequest, unprocessable } from '../common/errors';
import { metrics } from '../common/metrics';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { PrismaService, type Tx } from '../infra/prisma.service';

/** JSON with sorted keys, so `{a,b}` and `{b,a}` count as the same request. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}

export interface IdempotentCall {
  tenantId: string;
  operation: string;
  key: string;
  hash: string;
}

@Injectable()
export class IdempotencyService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  describe(tenantId: string, operation: string, key: string | undefined, body: unknown): IdempotentCall {
    if (!key || !/^[\x21-\x7e]{1,128}$/.test(key))
      throw badRequest(
        'IDEMPOTENCY_KEY_REQUIRED',
        'Send an Idempotency-Key header of 1 to 128 visible ASCII characters.',
      );
    const hash = createHash('sha256').update(canonical(body)).digest('hex');
    return { tenantId, operation, key, hash };
  }

  /** Returns the stored response for a repeat, or null for a first request. */
  async replay<T>(call: IdempotentCall): Promise<T | null> {
    const { tenantId, operation, key } = call;
    const row = await this.prisma.idempotencyRecord.findUnique({
      where: { tenantId_operation_key: { tenantId, operation, key } },
    });
    if (!row || row.expiresAt < new Date()) return null;
    if (row.requestHash !== call.hash)
      throw unprocessable(
        'IDEMPOTENCY_KEY_REUSED',
        'This Idempotency-Key was already used with a different request.',
      );
    metrics.duplicates.inc({ source: 'request' });
    return row.response as T;
  }

  /**
   * Claims the key inside the caller's transaction. When two identical requests
   * race, the second INSERT waits for the first to commit and then claims
   * nothing, so the caller rolls back and replays the winner's response.
   */
  async claim(tx: Tx, call: IdempotentCall, response: object): Promise<boolean> {
    const expiresAt = new Date(Date.now() + this.config.IDEMPOTENCY_TTL_HOURS * 3_600_000);
    const count = await tx.$executeRaw`
      INSERT INTO idempotency_records (tenant_id, operation, key, request_hash, response, expires_at)
      VALUES (${call.tenantId}, ${call.operation}, ${call.key}, ${call.hash},
              ${JSON.stringify(response)}::jsonb, ${expiresAt})
      ON CONFLICT (tenant_id, operation, key) DO UPDATE
        SET request_hash = EXCLUDED.request_hash, response = EXCLUDED.response,
            expires_at = EXCLUDED.expires_at
        WHERE idempotency_records.expires_at < now()`;
    return count === 1;
  }
}
