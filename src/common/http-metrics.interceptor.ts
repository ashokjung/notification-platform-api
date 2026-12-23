import { Injectable, type CallHandler, type ExecutionContext, type NestInterceptor } from '@nestjs/common';
import type { Request, Response } from 'express';
import type { Observable } from 'rxjs';
import { metrics } from './metrics';

@Injectable()
export class HttpMetricsInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest<Request>();
    const res = context.switchToHttp().getResponse<Response>();
    const stop = metrics.httpDuration.startTimer({ method: req.method });
    // `finish` fires after the exception filter, so the recorded status is the real one.
    res.once('finish', () => {
      const route = (req.route as { path?: string } | undefined)?.path ?? 'unknown';
      stop({ route, status: String(res.statusCode) });
    });
    return next.handle();
  }
}
