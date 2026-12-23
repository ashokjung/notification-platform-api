import { SignJWT, exportJWK, generateKeyPair, type CryptoKey } from 'jose';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AUDIENCE, ISSUER } from './env';

export interface TokenOptions {
  tenant?: string | null;
  roles?: string[];
  issuer?: string;
  audience?: string;
  expiresIn?: string;
}

export class TestIssuer {
  private constructor(
    private readonly key: CryptoKey,
    readonly jwksFile: string,
  ) {}

  static async create(): Promise<TestIssuer> {
    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const file = join(mkdtempSync(join(tmpdir(), 'jwks-')), 'jwks.json');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'test', alg: 'ES256', use: 'sig' };
    writeFileSync(file, JSON.stringify({ keys: [jwk] }));
    return new TestIssuer(privateKey, file);
  }

  token({ tenant = 'acme', roles = ['admin'], ...o }: TokenOptions = {}): Promise<string> {
    return new SignJWT({ ...(tenant !== null && { tenant_id: tenant }), roles })
      .setProtectedHeader({ alg: 'ES256', kid: 'test' })
      .setSubject('user-1')
      .setIssuer(o.issuer ?? ISSUER)
      .setAudience(o.audience ?? AUDIENCE)
      .setIssuedAt()
      .setExpirationTime(o.expiresIn ?? '5m')
      .sign(this.key);
  }
}
