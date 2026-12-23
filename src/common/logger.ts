import type { LoggerService } from '@nestjs/common';
import { trace } from '@opentelemetry/api';
import { pino, type Logger } from 'pino';
import { currentContext } from './request-context';

export const createLogger = (level: string): Logger =>
  pino({
    level,
    base: { service: 'notification-platform-api', role: process.env['APP_ROLE'] ?? 'api' },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label) => ({ level: label }) },
    // Second line of defence: callers should never log these in the first place.
    redact: {
      paths: ['recipient', 'body', 'subject', 'authorization', '*.recipient', '*.body', '*.authorization'],
      censor: '[redacted]',
    },
    mixin: () => {
      const ctx = currentContext();
      const span = trace.getActiveSpan()?.spanContext();
      return {
        ...(ctx && { correlationId: ctx.correlationId, tenantId: ctx.tenantId }),
        ...(span && { traceId: span.traceId, spanId: span.spanId }),
      };
    },
  });

/** Routes Nest's own log lines and `new Logger(X)` calls through pino as JSON. */
export class PinoNestLogger implements LoggerService {
  constructor(private readonly logger: Logger) {}

  log(message: unknown, ...rest: unknown[]) {
    this.write('info', message, rest);
  }
  error(message: unknown, ...rest: unknown[]) {
    this.write('error', message, rest);
  }
  warn(message: unknown, ...rest: unknown[]) {
    this.write('warn', message, rest);
  }
  debug(message: unknown, ...rest: unknown[]) {
    this.write('debug', message, rest);
  }
  fatal(message: unknown, ...rest: unknown[]) {
    this.write('fatal', message, rest);
  }

  private write(level: 'info' | 'error' | 'warn' | 'debug' | 'fatal', message: unknown, rest: unknown[]) {
    const context = typeof rest.at(-1) === 'string' ? (rest.pop() as string) : undefined;
    const err = [message, ...rest].find((v) => v instanceof Error);
    const stack = typeof rest[0] === 'string' ? rest[0] : undefined;
    if (typeof message === 'object' && message !== null && !(message instanceof Error))
      this.logger[level]({ context, err, ...message });
    else
      this.logger[level](
        { context, err, stack },
        message instanceof Error ? message.message : String(message),
      );
  }
}
