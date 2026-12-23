import { Inject, Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AppError, tooMany } from '../common/errors';
import { metrics } from '../common/metrics';
import { currentContext } from '../common/request-context';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { RedisService } from '../infra/redis.service';
import { PUBLIC, ROLE, type AuthenticatedRequest } from './decorators';
import { hasRole, type Role } from './principal';
import { TokenVerifier } from './token-verifier';

/** Global: every route needs a token and a declared role unless marked @Public(). */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly tokens: TokenVerifier,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC, targets)) return true;

    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const token = /^Bearer (\S+)$/i.exec(req.header('authorization') ?? '')?.[1];
    if (!token) throw new AppError(401, 'UNAUTHORIZED', 'Send a bearer access token.');
    const principal = await this.tokens.verify(token);

    const required = this.reflector.getAllAndOverride<Role | undefined>(ROLE, targets);
    // Deny by default: a route that forgot to declare a role is unreachable, not open.
    if (!required || !hasRole(principal, required))
      throw new AppError(403, 'FORBIDDEN', `This needs the "${required ?? 'undeclared'}" role.`);

    req.principal = principal;
    const ctx = currentContext();
    if (ctx) ctx.tenantId = principal.tenantId;
    return true;
  }
}

/** Global: caps HTTP requests per tenant, or per client IP on public routes. */
@Injectable()
export class RequestLimitGuard implements CanActivate {
  constructor(
    private readonly redis: RedisService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    if (req.path.startsWith('/health') || req.path === '/metrics') return true;
    const [who, limit] = req.principal
      ? [`tenant:${req.principal.tenantId}`, this.config.API_REQUESTS_PER_MINUTE]
      : [`ip:${req.ip}`, this.config.WEBHOOK_REQUESTS_PER_MINUTE];
    const key = `requests:${who}:${Math.floor(Date.now() / 60_000)}`;
    try {
      const results = await this.redis.client.multi().incr(key).expire(key, 60).exec();
      if (Number(results?.[0]?.[1] ?? 0) <= limit) return true;
    } catch {
      metrics.limiterErrors.inc();
      return true; // Fail open, as in AdmissionService.
    }
    metrics.limited.inc({ limit: 'REQUESTS' });
    throw tooMany(
      'TOO_MANY_REQUESTS',
      `The limit is ${limit} requests per minute.`,
      60 - new Date().getUTCSeconds(),
    );
  }
}
