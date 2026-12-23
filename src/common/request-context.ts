import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

export interface RequestContext {
  correlationId: string;
  tenantId?: string;
}

const storage = new AsyncLocalStorage<RequestContext>();

export const currentContext = (): RequestContext | undefined => storage.getStore();
export const correlationId = (): string => storage.getStore()?.correlationId ?? randomUUID();
export const runInContext = <T>(ctx: RequestContext, fn: () => T): T => storage.run(ctx, fn);

const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** Accepts the caller's X-Correlation-ID when it is safe to log, otherwise creates one. */
export function correlationMiddleware(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.header('x-correlation-id');
  const id = incoming && SAFE_ID.test(incoming) ? incoming : randomUUID();
  res.setHeader('X-Correlation-ID', id);
  storage.run({ correlationId: id }, next);
}
