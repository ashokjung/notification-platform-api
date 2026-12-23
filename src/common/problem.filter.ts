import { Catch, HttpException, Logger, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import type { Response } from 'express';
import { STATUS_CODES } from 'node:http';
import { AppError, type FieldError } from './errors';
import { correlationId } from './request-context';

export class FieldErrorDto implements FieldError {
  @ApiProperty() field!: string;
  @ApiProperty() message!: string;
}

/** RFC 9457 problem details: the one error shape every endpoint returns. */
export class ProblemDto {
  @ApiProperty({ example: 'about:blank' }) type!: string;
  @ApiProperty({ example: 'Conflict' }) title!: string;
  @ApiProperty({ example: 409 }) status!: number;
  @ApiProperty({ example: 'INVALID_STATE' }) code!: string;
  @ApiProperty() detail!: string;
  @ApiProperty() correlationId!: string;
  @ApiPropertyOptional({ type: [FieldErrorDto] }) errors?: FieldErrorDto[];
}

@Catch()
export class ProblemFilter implements ExceptionFilter {
  private readonly logger = new Logger(ProblemFilter.name);

  catch(error: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    const appError = this.normalise(error);
    if (appError.status >= 500) this.logger.error(error);
    if (appError.extra.retryAfterSeconds)
      res.setHeader('Retry-After', String(appError.extra.retryAfterSeconds));
    if (appError.status === 401) res.setHeader('WWW-Authenticate', 'Bearer');

    const problem: ProblemDto = {
      type: 'about:blank',
      title: STATUS_CODES[appError.status] ?? 'Error',
      status: appError.status,
      code: appError.code,
      detail: appError.message,
      correlationId: String(res.getHeader('X-Correlation-ID') ?? correlationId()),
      ...(appError.extra.errors && { errors: appError.extra.errors }),
    };
    res.status(appError.status).type('application/problem+json').send(JSON.stringify(problem));
  }

  private normalise(error: unknown): AppError {
    if (error instanceof AppError) return error;
    if (error instanceof HttpException) {
      const status = error.getStatus();
      const code = (STATUS_CODES[status] ?? 'ERROR').toUpperCase().replace(/[^A-Z]+/g, '_');
      return new AppError(status, code, error.message);
    }
    // body-parser errors: malformed JSON, payload too large.
    const status = (error as { status?: unknown } | null)?.status;
    if (status === 413) return new AppError(413, 'PAYLOAD_TOO_LARGE', 'The request body is too large.');
    if (status === 400) return new AppError(400, 'MALFORMED_BODY', 'The request body could not be parsed.');
    return new AppError(500, 'INTERNAL_ERROR', 'Something went wrong on our side.');
  }
}
