import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AuthGuard, RequestLimitGuard } from './guards';
import { TokenVerifier } from './token-verifier';

@Module({
  providers: [
    TokenVerifier,
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_GUARD, useClass: RequestLimitGuard }, // after AuthGuard: it uses the tenant
  ],
})
export class SecurityModule {}
