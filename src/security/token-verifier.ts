import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  createLocalJWKSet,
  createRemoteJWKSet,
  errors,
  jwtVerify,
  type JSONWebKeySet,
  type JWTVerifyGetKey,
} from 'jose';
import { readFileSync } from 'node:fs';
import { AppError } from '../common/errors';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { ROLES, type Principal, type Role } from './principal';

const unauthorized = (message: string) => new AppError(401, 'UNAUTHORIZED', message);

/** Verifies OIDC access tokens against the identity provider's published keys. */
@Injectable()
export class TokenVerifier {
  private readonly logger = new Logger(TokenVerifier.name);
  private readonly keys: JWTVerifyGetKey;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    this.keys = config.JWT_JWKS_FILE
      ? createLocalJWKSet(JSON.parse(readFileSync(config.JWT_JWKS_FILE, 'utf8')) as JSONWebKeySet)
      : createRemoteJWKSet(new URL(config.JWT_JWKS_URI!), { timeoutDuration: 3_000 });
  }

  async verify(token: string): Promise<Principal> {
    let claims: Record<string, unknown>;
    try {
      const { payload } = await jwtVerify(token, this.keys, {
        issuer: this.config.JWT_ISSUER,
        audience: this.config.JWT_AUDIENCE,
        // Asymmetric algorithms only, which rules out `none` and HMAC confusion.
        algorithms: ['RS256', 'PS256', 'ES256'],
        requiredClaims: ['exp', 'sub'],
        clockTolerance: 5,
      });
      claims = payload;
    } catch (error) {
      const keysUnavailable =
        !(error instanceof errors.JOSEError) ||
        error instanceof errors.JWKSTimeout ||
        error.code === 'ERR_JOSE_GENERIC'; // the JWKS endpoint did not answer 200 with JSON
      if (keysUnavailable) {
        // Our dependency failed, not the caller's token.
        this.logger.error('Could not load signing keys', (error as Error).stack);
        throw new AppError(503, 'AUTH_UNAVAILABLE', 'Tokens cannot be verified right now.');
      }
      this.logger.debug(`Token rejected: ${error.code}`);
      throw unauthorized('The access token is not valid.');
    }

    const tenantId = claims[this.config.JWT_TENANT_CLAIM];
    if (typeof tenantId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(tenantId))
      throw unauthorized('The access token has no valid tenant.');
    const claimed = claims[this.config.JWT_ROLES_CLAIM];
    const roles = Array.isArray(claimed) ? ROLES.filter((r): r is Role => claimed.includes(r)) : [];
    return { subject: String(claims['sub']).slice(0, 255), tenantId, roles };
  }
}
