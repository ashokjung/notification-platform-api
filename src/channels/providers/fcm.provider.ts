import { SignJWT, importPKCS8 } from 'jose';
import { z } from 'zod';
import type { AppConfig } from '../../config/config';
import { callProvider } from '../http';
import { ProviderError, type ChannelProvider, type OutboundMessage } from '../provider';

const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';

/**
 * Firebase Cloud Messaging HTTP v1. FCM confirms that it accepted a message but
 * never that a device showed it, so push notifications stop at SENT.
 */
export class FcmProvider implements ChannelProvider {
  readonly name = 'fcm';
  readonly channel = 'PUSH';
  readonly reportsDelivery = false;
  private token?: { value: string; expiresAt: number };

  constructor(private readonly config: AppConfig) {}

  async send(message: OutboundMessage, signal: AbortSignal): Promise<{ messageId: string }> {
    const token = await this.accessToken(signal);
    try {
      const res = await callProvider(
        `${this.config.FCM_BASE_URL}/v1/projects/${this.config.FCM_PROJECT_ID}/messages:send`,
        {
          method: 'POST',
          signal,
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            message: {
              token: message.recipient,
              notification: { ...(message.subject && { title: message.subject }), body: message.body },
              data: { ...message.data, notification_id: message.notificationId },
            },
          }),
        },
      );
      return { messageId: z.object({ name: z.string() }).parse(await res.json()).name };
    } catch (error) {
      if (error instanceof ProviderError && error.code === 'HTTP_404')
        throw new ProviderError('permanent', 'UNREGISTERED_DEVICE', 'The device token is no longer valid');
      if (error instanceof ProviderError && error.code === 'PROVIDER_AUTH') delete this.token;
      throw error;
    }
  }

  private async accessToken(signal: AbortSignal): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value;
    // Environment variables usually carry the PEM with escaped line breaks.
    const key = await importPKCS8(this.config.FCM_PRIVATE_KEY!.replace(/\\n/g, '\n'), 'RS256');
    const assertion = await new SignJWT({ scope: SCOPE })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
      .setIssuer(this.config.FCM_CLIENT_EMAIL!)
      .setAudience(this.config.FCM_TOKEN_URL)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(key);
    let res: Response;
    try {
      res = await callProvider(this.config.FCM_TOKEN_URL, {
        method: 'POST',
        signal,
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion,
        }),
      });
    } catch (error) {
      // Whatever went wrong here, the message itself has not been sent yet.
      throw new ProviderError('transient', 'PROVIDER_AUTH', (error as Error).message);
    }
    const grant = z.object({ access_token: z.string(), expires_in: z.number() }).parse(await res.json());
    this.token = { value: grant.access_token, expiresAt: Date.now() + grant.expires_in * 1000 };
    return grant.access_token;
  }
}
