import { createHmac, createPublicKey, timingSafeEqual, verify } from 'node:crypto';
import { WebhookAuthError } from './provider';

const equal = (a: Buffer, b: Buffer) => a.length === b.length && timingSafeEqual(a, b);

/** Rejects old or future timestamps, which limits how long a captured request stays usable. */
export function checkFreshness(unixSeconds: number, toleranceSeconds: number, now = Date.now()): void {
  if (!Number.isFinite(unixSeconds) || Math.abs(now / 1000 - unixSeconds) > toleranceSeconds)
    throw new WebhookAuthError('Webhook timestamp is missing or outside the allowed window');
}

export const hmacHeader = (secret: string, body: Buffer | string, unixSeconds: number): string =>
  `t=${unixSeconds},v1=${createHmac('sha256', secret).update(`${unixSeconds}.`).update(body).digest('hex')}`;

/** `t=<unix>,v1=<hex HMAC-SHA256 of "t.body">` */
export function verifyHmacHeader(secret: string, body: Buffer, header: unknown, tolerance: number): void {
  const match = typeof header === 'string' && /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(header);
  if (!match) throw new WebhookAuthError('Webhook signature is missing or malformed');
  const time = Number(match[1]);
  if (!equal(Buffer.from(hmacHeader(secret, body, time)), Buffer.from(header as string)))
    throw new WebhookAuthError('Webhook signature does not match');
  checkFreshness(time, tolerance);
}

/** SendGrid: ECDSA over timestamp + raw body, with a base64 DER public key. */
export function verifyEcdsa(publicKey: string, body: Buffer, signature: unknown, timestamp: unknown): void {
  if (typeof signature !== 'string' || typeof timestamp !== 'string')
    throw new WebhookAuthError('Webhook signature is missing');
  const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' });
  const signed = Buffer.concat([Buffer.from(timestamp), body]);
  if (!verify('sha256', signed, key, Buffer.from(signature, 'base64')))
    throw new WebhookAuthError('Webhook signature does not match');
}

/** Twilio's scheme: HMAC-SHA1 over the public URL plus the sorted form fields. */
export function twilioSignature(authToken: string, url: string, params: URLSearchParams): string {
  const fields = [...params].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHmac('sha1', authToken)
    .update(url + fields.map(([k, v]) => k + v).join(''))
    .digest('base64');
}

export function verifyTwilio(token: string, url: string, params: URLSearchParams, header: unknown): void {
  const expected = Buffer.from(twilioSignature(token, url, params));
  if (typeof header !== 'string' || !equal(expected, Buffer.from(header)))
    throw new WebhookAuthError('Webhook signature does not match');
}
