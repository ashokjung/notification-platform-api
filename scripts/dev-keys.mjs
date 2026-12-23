// Creates a throwaway signing key for local development. Never use it anywhere else.
import { exportJWK, exportPKCS8, generateKeyPair } from 'jose';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';

if (existsSync('.dev/jwks.json')) {
  console.log('.dev/jwks.json already exists');
} else {
  const { publicKey, privateKey } = await generateKeyPair('ES256', { extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), kid: 'dev', alg: 'ES256', use: 'sig' };
  mkdirSync('.dev', { recursive: true });
  writeFileSync('.dev/jwks.json', JSON.stringify({ keys: [jwk] }));
  writeFileSync('.dev/private.pem', await exportPKCS8(privateKey), { mode: 0o600 });
  console.log('Wrote .dev/jwks.json and .dev/private.pem');
}
