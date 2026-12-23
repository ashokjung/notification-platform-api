import { createSign, generateKeyPairSync, sign } from 'node:crypto';
import { jwtVerify } from 'jose';
import {
  ProviderError,
  WebhookAuthError,
  type ChannelProvider,
  type OutboundMessage,
} from '../../src/channels/provider';
import { FcmProvider } from '../../src/channels/providers/fcm.provider';
import { MockProvider } from '../../src/channels/providers/mock.provider';
import { SendGridProvider } from '../../src/channels/providers/sendgrid.provider';
import { TwilioProvider } from '../../src/channels/providers/twilio.provider';
import { hmacHeader, twilioSignature } from '../../src/channels/signatures';
import { testConfig } from '../support/env';
import { HttpStub } from '../support/http-stub';

const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const CALLBACK = 'https://notify.example.com/api/v1/webhooks?provider=twilio';
const message: OutboundMessage = {
  notificationId: '6f0c5b1e-7d0f-4c55-9f43-0d4d5f6b1a11',
  recipient: 'asha@example.com',
  subject: 'Hello',
  body: 'Hi',
  data: { orderId: '42' },
};

describe('provider adapters', () => {
  let http: HttpStub;
  let sendgrid: SendGridProvider;
  let twilio: TwilioProvider;
  let fcm: FcmProvider;
  const soon = () => AbortSignal.timeout(300);

  beforeAll(async () => {
    http = await HttpStub.start();
  });
  afterAll(() => http.stop());
  beforeEach(() => {
    http.reset();
    const config = testConfig({
      SENDGRID_BASE_URL: http.url,
      SENDGRID_API_KEY: 'sg-key',
      SENDGRID_FROM: 'no-reply@example.com',
      SENDGRID_WEBHOOK_PUBLIC_KEY: ec.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
      TWILIO_BASE_URL: http.url,
      TWILIO_ACCOUNT_SID: 'AC1',
      TWILIO_AUTH_TOKEN: 'tw-token',
      TWILIO_FROM: '+15550001111',
      TWILIO_STATUS_CALLBACK_URL: CALLBACK,
      FCM_BASE_URL: http.url,
      FCM_TOKEN_URL: `${http.url}/token`,
      FCM_PROJECT_ID: 'proj',
      FCM_CLIENT_EMAIL: 'svc@proj.iam',
      FCM_PRIVATE_KEY: rsa.privateKey
        .export({ format: 'pem', type: 'pkcs8' })
        .toString()
        .replace(/\n/g, '\\n'),
    });
    sendgrid = new SendGridProvider(config);
    twilio = new TwilioProvider(config);
    fcm = new FcmProvider(config);
  });

  /** Every adapter must classify the same failures the same way. */
  describe.each([
    ['sendgrid', () => sendgrid, 0],
    ['twilio', () => twilio, 0],
    ['fcm', () => fcm, 1],
  ] as [string, () => ChannelProvider, number][])('%s contract', (_, provider, warmups) => {
    const prepare = () => {
      for (let i = 0; i < warmups; i++) http.next({ body: { access_token: 't', expires_in: 3600 } });
    };
    it.each([
      [{ status: 400, body: 'bad asha@example.com' }, 'permanent', 'HTTP_400'],
      [{ status: 401 }, 'transient', 'PROVIDER_AUTH'],
      [{ status: 429, headers: { 'retry-after': '7' } }, 'transient', 'PROVIDER_RATE_LIMITED'],
      [{ status: 500 }, 'ambiguous', 'HTTP_500'],
      [{ status: 503 }, 'transient', 'PROVIDER_UNAVAILABLE'],
      [{ mode: 'hang' as const }, 'ambiguous', 'TIMEOUT'],
      [{ mode: 'reset' as const }, 'ambiguous', expect.any(String)],
    ])('classifies %j as %s', async (reply, kind, code) => {
      prepare();
      http.next(reply);
      const error = await provider()
        .send(message, soon())
        .catch((e: unknown) => e as ProviderError);
      expect(error).toBeInstanceOf(ProviderError);
      expect(error).toMatchObject({ kind, code });
      expect((error as ProviderError).message).not.toContain('asha@');
      if (code === 'PROVIDER_RATE_LIMITED') expect(error).toMatchObject({ retryAfterMs: 7000 });
    });
  });

  it('reports a refused connection as not sent', async () => {
    const closed = await HttpStub.start();
    closed.stop();
    const config = testConfig({ TWILIO_BASE_URL: closed.url });
    await expect(new TwilioProvider(config).send(message, soon())).rejects.toMatchObject({
      kind: 'transient',
      code: 'ECONNREFUSED',
    });
  });

  describe('SendGrid', () => {
    it('sends the documented request and returns the message id', async () => {
      http.next({ status: 202, headers: { 'x-message-id': 'sg1' }, body: '' });
      expect(await sendgrid.send(message, soon())).toEqual({ messageId: 'sg1' });
      const [req] = http.requests;
      expect(req).toMatchObject({ method: 'POST', path: '/v3/mail/send' });
      expect(req!.headers.authorization).toBe('Bearer sg-key');
      expect(JSON.parse(req!.body)).toMatchObject({
        personalizations: [{ to: [{ email: 'asha@example.com' }] }],
        from: { email: 'no-reply@example.com' },
        subject: 'Hello',
        content: [{ type: 'text/html', value: 'Hi' }],
      });
    });

    it('treats a success without an id as ambiguous', async () => {
      http.next({ status: 202 });
      await expect(sendgrid.send(message, soon())).rejects.toMatchObject({ kind: 'ambiguous' });
    });

    const now = () => Math.floor(Date.now() / 1000);
    const signed = (events: object[], time = now()) => {
      const rawBody = Buffer.from(JSON.stringify(events));
      return {
        rawBody,
        headers: {
          'x-twilio-email-event-webhook-timestamp': String(time),
          'x-twilio-email-event-webhook-signature': createSign('sha256')
            .update(String(time))
            .update(rawBody)
            .sign(ec.privateKey, 'base64'),
        },
      };
    };

    it('reads final events and ignores the rest', () => {
      const at = now();
      const base = { timestamp: at, sg_message_id: 'sg1.filter-01.abc' };
      const receipts = sendgrid.readReceipts(
        signed([
          { ...base, event: 'delivered', sg_event_id: 'e1' },
          { ...base, event: 'bounce', type: 'blocked', sg_event_id: 'e2' },
          { ...base, event: 'open', sg_event_id: 'e3' },
          { event: 'delivered', timestamp: at },
        ]),
      );
      expect(receipts).toEqual([
        { eventId: 'e1', messageId: 'sg1', outcome: 'delivered', occurredAt: new Date(at * 1000) },
        {
          eventId: 'e2',
          messageId: 'sg1',
          outcome: 'failed',
          errorCode: 'BLOCKED',
          occurredAt: new Date(at * 1000),
        },
      ]);
    });

    it('rejects tampering, stale timestamps and missing headers', () => {
      const good = signed([]);
      expect(() => sendgrid.readReceipts({ ...good, rawBody: Buffer.from('[{}]') })).toThrow(
        WebhookAuthError,
      );
      expect(() => sendgrid.readReceipts(signed([], now() - 3600))).toThrow(WebhookAuthError);
      expect(() => sendgrid.readReceipts({ ...good, headers: {} })).toThrow(WebhookAuthError);
    });
  });

  describe('Twilio', () => {
    it('sends form fields with basic authentication', async () => {
      http.next({ status: 201, body: { sid: 'SM1' } });
      expect(await twilio.send({ ...message, recipient: '+919812345678' }, soon())).toEqual({
        messageId: 'SM1',
      });
      const [req] = http.requests;
      expect(req!.path).toBe('/2010-04-01/Accounts/AC1/Messages.json');
      expect(req!.headers.authorization).toBe(`Basic ${Buffer.from('AC1:tw-token').toString('base64')}`);
      expect(Object.fromEntries(new URLSearchParams(req!.body))).toEqual({
        To: '+919812345678',
        From: '+15550001111',
        Body: 'Hi',
        StatusCallback: CALLBACK,
      });
    });

    it('matches the worked example in Twilio’s documentation', () => {
      const params = new URLSearchParams({
        CallSid: 'CA1234567890ABCDE',
        Caller: '+14158675310',
        Digits: '1234',
        From: '+14158675310',
        To: '+18005551212',
      });
      const url = 'https://example.com/myapp.php?foo=1&bar=2';
      expect(twilioSignature('12345', url, params)).toBe('L/OH5YylLD5NRKLltdqwSvS0BnU=');
    });

    const callback = (fields: Record<string, string>, token = 'tw-token') => {
      const params = new URLSearchParams(fields);
      return {
        rawBody: Buffer.from(params.toString()),
        headers: { 'x-twilio-signature': twilioSignature(token, CALLBACK, params) },
      };
    };

    it('maps final statuses and builds a stable replay key', () => {
      const read = (status: string, extra = {}) =>
        twilio.readReceipts(callback({ MessageSid: 'SM1', MessageStatus: status, ...extra }));
      expect(read('delivered')).toMatchObject([{ eventId: 'SM1:delivered', outcome: 'delivered' }]);
      expect(read('undelivered', { ErrorCode: '30005' })).toMatchObject([
        { outcome: 'failed', errorCode: 'TWILIO_30005' },
      ]);
      expect(read('queued')).toEqual([]);
    });

    it('rejects a bad signature', () => {
      const forged = callback({ MessageSid: 'SM1', MessageStatus: 'delivered' }, 'guess');
      expect(() => twilio.readReceipts(forged)).toThrow(WebhookAuthError);
    });
  });

  describe('FCM', () => {
    it('exchanges a signed assertion once and reuses the access token', async () => {
      http.next(
        { body: { access_token: 'at', expires_in: 3600 } },
        { body: { name: 'projects/proj/messages/1' } },
        { body: { name: 'projects/proj/messages/2' } },
      );
      expect((await fcm.send(message, soon())).messageId).toBe('projects/proj/messages/1');
      await fcm.send(message, soon());
      expect(http.requests.map((r) => r.path)).toEqual([
        '/token',
        '/v1/projects/proj/messages:send',
        '/v1/projects/proj/messages:send',
      ]);
      const assertion = new URLSearchParams(http.requests[0]!.body).get('assertion')!;
      const { payload } = await jwtVerify(assertion, rsa.publicKey, { issuer: 'svc@proj.iam' });
      expect(payload['scope']).toContain('firebase.messaging');
      expect(http.requests[1]!.headers.authorization).toBe('Bearer at');
      expect(JSON.parse(http.requests[1]!.body).message).toEqual({
        token: 'asha@example.com',
        notification: { title: 'Hello', body: 'Hi' },
        data: { orderId: '42', notification_id: message.notificationId },
      });
    });

    it('reports a dead device token as permanent, and gets a new access token after a 401', async () => {
      http.next({ body: { access_token: 'a', expires_in: 3600 } }, { status: 404 }, { status: 401 });
      await expect(fcm.send(message, soon())).rejects.toMatchObject({
        kind: 'permanent',
        code: 'UNREGISTERED_DEVICE',
      });
      await expect(fcm.send(message, soon())).rejects.toMatchObject({ code: 'PROVIDER_AUTH' });
      http.next({ body: { access_token: 'b', expires_in: 3600 } }, { body: { name: 'n' } });
      await fcm.send(message, soon());
      expect(http.requests.at(-1)!.headers.authorization).toBe('Bearer b');
    });

    it('treats a failed token exchange as not sent', async () => {
      http.next({ status: 400 });
      await expect(fcm.send(message, soon())).rejects.toMatchObject({
        kind: 'transient',
        code: 'PROVIDER_AUTH',
      });
    });

    it('does not claim to report delivery', () => {
      expect(fcm.reportsDelivery).toBe(false);
      expect('readReceipts' in fcm).toBe(false);
    });
  });

  describe('mock provider', () => {
    const mock = (channel: 'EMAIL' | 'SMS', callback?: string) =>
      new MockProvider(`mock-${channel.toLowerCase()}`, channel, 's', 300, callback);

    it.each([
      ['permanent@example.com', 'permanent'],
      ['transient@example.com', 'transient'],
      ['primary-down@example.com', 'transient'],
    ])('%s fails as %s', async (recipient, kind) => {
      await expect(mock('EMAIL').send({ ...message, recipient }, soon())).rejects.toMatchObject({ kind });
    });

    it('posts a signed receipt when a callback is configured', async () => {
      await mock('SMS', `${http.url}/hook`).send({ ...message, recipient: '+919812340004' }, soon());
      while (http.requests.length === 0) await new Promise((r) => setTimeout(r, 20));
      const [req] = http.requests;
      const receipts = mock('SMS').readReceipts({ rawBody: Buffer.from(req!.body), headers: req!.headers });
      expect(req!.path).toBe('/hook?provider=mock-sms');
      expect(receipts).toMatchObject([{ outcome: 'failed', errorCode: 'BOUNCED' }]);
    });

    it('rejects malformed, altered and future signatures', () => {
      const read = (header?: string) =>
        mock('EMAIL').readReceipts({ rawBody: Buffer.from('[]'), headers: { 'x-mock-signature': header } });
      const time = Math.floor(Date.now() / 1000);
      expect(read(hmacHeader('s', '[]', time))).toEqual([]);
      for (const bad of [undefined, 'x', hmacHeader('other', '[]', time), hmacHeader('s', '[]', time + 9999)])
        expect(() => read(bad)).toThrow(WebhookAuthError);
    });
  });
  // Guards against accidentally accepting signatures made with another key type.
  it('uses ECDSA signatures that differ from RSA ones', () => {
    const rawBody = Buffer.from('[]');
    const time = String(Math.floor(Date.now() / 1000));
    const headers = {
      'x-twilio-email-event-webhook-timestamp': time,
      'x-twilio-email-event-webhook-signature': sign(
        'sha256',
        Buffer.from(time + '[]'),
        rsa.privateKey,
      ).toString('base64'),
    };
    expect(() => sendgrid.readReceipts({ rawBody, headers })).toThrow();
  });
});
