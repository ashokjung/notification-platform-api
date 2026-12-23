import { SetMetadata, applyDecorators, createParamDecorator, type ExecutionContext } from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import type { Request } from 'express';
import type { Principal, Role } from './principal';

export const PUBLIC = 'security:public';
export const ROLE = 'security:role';

/** Skips token authentication. Only for probes and endpoints that authenticate another way. */
export const Public = () => SetMetadata(PUBLIC, true);
export const Roles = (role: Role) => applyDecorators(SetMetadata(ROLE, role), ApiBearerAuth());

export type AuthenticatedRequest = Request & { principal?: Principal };

export const CurrentPrincipal = createParamDecorator(
  (_: unknown, ctx: ExecutionContext) => ctx.switchToHttp().getRequest<AuthenticatedRequest>().principal,
);
