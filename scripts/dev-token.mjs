// Prints an access token: node scripts/dev-token.mjs [tenant] [role,role]
import { SignJWT, importPKCS8 } from 'jose';
import { readFileSync } from 'node:fs';

const [tenant = 'acme', roles = 'admin'] = process.argv.slice(2);
const key = await importPKCS8(readFileSync('.dev/private.pem', 'utf8'), 'ES256');
const token = await new SignJWT({ tenant_id: tenant, roles: roles.split(',') })
  .setProtectedHeader({ alg: 'ES256', kid: 'dev' })
  .setSubject('local-developer')
  .setIssuer(process.env.JWT_ISSUER ?? 'http://localhost/dev-issuer')
  .setAudience(process.env.JWT_AUDIENCE ?? 'notification-platform')
  .setIssuedAt()
  .setExpirationTime('8h')
  .sign(key);
console.log(token);
