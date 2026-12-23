import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { Platform, email } from '../support/platform';

describe('REST API', () => {
  let p: Platform;
  beforeAll(async () => {
    p = await Platform.start({ worker: false, env: { SWAGGER_ENABLED: 'true', BULK_MAX_ITEMS: '1000' } });
  });
  afterAll(() => p.stop());
  beforeEach(() => p.reset());

  const http = () => request(p.api.getHttpServer());
  const post = (path: string, body: object, key: string = randomUUID(), who = {}) =>
    p.call('post', path, who, { body, headers: { 'Idempotency-Key': key } });

  describe('authentication and authorisation', () => {
    it.each([
      ['no token', undefined],
      ['a malformed token', 'Bearer nonsense'],
      ['another scheme', 'Basic abc'],
    ])('rejects %s with 401', async (_, header) => {
      const req = http().get('/api/v1/notifications');
      const res = await (header ? req.set('Authorization', header) : req);
      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toBe('Bearer');
      expect(res.body).toMatchObject({ status: 401, code: 'UNAUTHORIZED' });
    });

    it.each([
      ['wrong issuer', { issuer: 'https://evil.test' }],
      ['wrong audience', { audience: 'other-api' }],
      ['expired', { expiresIn: '-1m' }],
      ['no tenant', { tenant: null }],
      ['unsafe tenant', { tenant: "a' OR 1=1" }],
    ])('rejects a signed token with %s', async (_, options) => {
      expect((await p.call('get', '/api/v1/notifications', options)).status).toBe(401);
    });

    it.each([
      ['viewer', 'post', '/api/v1/notifications', 403],
      ['viewer', 'post', '/api/v1/templates', 403],
      ['sender', 'post', '/api/v1/templates', 403],
      ['template_admin', 'post', '/api/v1/notifications', 403],
      ['unknown-role', 'get', '/api/v1/notifications', 403],
      ['viewer', 'get', '/api/v1/notifications', 200],
      ['sender', 'get', '/api/v1/analytics', 200],
      ['admin', 'get', '/api/v1/templates', 200],
    ] as const)('%s: %s %s -> %i', async (role, method, path, status) => {
      expect((await p.call(method, path, { roles: [role] })).status).toBe(status);
    });

    it('hides everything that belongs to another tenant', async () => {
      const mine = await p.notify();
      const template = await post('/api/v1/templates', {
        name: 'welcome',
        channel: 'SMS',
        body: 'Hi',
      });
      const other = { tenant: 'globex' };
      for (const [method, path] of [
        ['get', `/api/v1/notifications/${mine.id}`],
        ['get', `/api/v1/delivery/${mine.id}`],
        ['post', `/api/v1/notifications/${mine.id}/send`],
        ['post', `/api/v1/notifications/${mine.id}/cancel`],
      ] as const)
        expect((await p.call(method, path, other)).status).toBe(404);
      const update = await p.call('put', `/api/v1/templates/${template.body.id}`, other, {
        body: { body: 'x', version: 1 },
      });
      expect(update.status).toBe(404);
      const use = await post(
        '/api/v1/notifications',
        { channel: 'SMS', recipient: '+919812345678', templateId: template.body.id },
        randomUUID(),
        other,
      );
      expect(use.status).toBe(404);
      expect((await p.call('get', '/api/v1/notifications', other)).body.items).toEqual([]);
      expect((await p.call('get', '/api/v1/templates', other)).body.items).toEqual([]);
    });
  });

  describe('POST /notifications', () => {
    it('accepts, masks the recipient and writes the row and its event together', async () => {
      const res = await p.call(
        'post',
        '/api/v1/notifications',
        {},
        {
          body: email(),
          headers: { 'Idempotency-Key': 'k1', 'X-Correlation-ID': 'order-42' },
        },
      );
      expect(res.status).toBe(202);
      expect(res.headers['x-correlation-id']).toBe('order-42');
      expect(res.headers['location']).toBe(`/api/v1/notifications/${res.body.id}`);
      expect(res.body).toMatchObject({ status: 'ACCEPTED', recipient: 'a***@example.com', sentAt: null });
      expect(res.body).not.toHaveProperty('tenantId');
      expect(res.body).not.toHaveProperty('body');

      const [event] = await p.db.outboxEvent.findMany();
      expect(event).toMatchObject({ routingKey: 'notification.requested.email.normal', publishedAt: null });
      expect(event!.envelope).toMatchObject({
        type: 'NotificationRequested',
        version: 1,
        tenantId: 'acme',
        correlationId: 'order-42',
        data: { notificationId: res.body.id },
      });
      expect(JSON.stringify(event!.envelope)).not.toContain('asha');
    });

    it.each([
      ['unknown field', { ...email(), typo: 1 }, 'typo'],
      ['bad channel', { ...email(), channel: 'FAX' }, 'channel'],
      ['bad address', { ...email(), recipient: 'nope' }, 'recipient'],
      ['national phone number', { channel: 'SMS', recipient: '9812345678', body: 'x' }, 'recipient'],
      ['email without subject', { channel: 'EMAIL', recipient: 'a@example.com', body: 'x' }, 'subject'],
      [
        'SMS that is too long',
        { channel: 'SMS', recipient: '+919812345678', body: 'x'.repeat(1601) },
        'body',
      ],
      [
        'push that is too big',
        { channel: 'PUSH', recipient: 'd'.repeat(40), body: 'é'.repeat(1600) },
        'body',
      ],
    ])('rejects %s and names the field', async (_, body, field) => {
      const res = await post('/api/v1/notifications', body);
      expect(res.status).toBe(400);
      expect(res.type).toBe('application/problem+json');
      expect(res.body.code).toBe('VALIDATION_FAILED');
      expect(res.body.errors.map((e: { field: string }) => e.field)).toContain(field);
    });

    it.each([
      ['no content', { channel: 'SMS', recipient: '+919812345678' }],
      ['hold with a schedule', { ...email(), hold: true, scheduledAt: '2099-01-01T00:00:00Z' }],
      ['expiry in the past', { ...email(), expiresAt: '2020-01-01T00:00:00Z' }],
      ['template and body', { ...email(), templateId: randomUUID() }],
    ])('rejects %s', async (_, body) => {
      expect(await post('/api/v1/notifications', body)).toMatchObject({
        status: 400,
        body: { code: 'INVALID_REQUEST' },
      });
    });

    it('answers malformed JSON and oversized bodies in the same error shape', async () => {
      const bad = await p.call(
        'post',
        '/api/v1/notifications',
        {},
        {
          body: '{"a":',
          headers: { 'Content-Type': 'application/json' },
        },
      );
      expect(bad).toMatchObject({ status: 400, type: 'application/problem+json' });
      const big = await post('/api/v1/notifications', { ...email(), body: 'x'.repeat(3_000_000) });
      expect(big).toMatchObject({ status: 413, body: { code: 'PAYLOAD_TOO_LARGE' } });
    });
  });

  describe('idempotency', () => {
    it('requires a key', async () => {
      const res = await p.call('post', '/api/v1/notifications', {}, { body: email() });
      expect(res).toMatchObject({ status: 400, body: { code: 'IDEMPOTENCY_KEY_REQUIRED' } });
    });

    it('replays the first response and creates nothing new', async () => {
      const first = await post('/api/v1/notifications', email(), 'same');
      const { channel, ...rest } = email();
      const second = await post('/api/v1/notifications', { ...rest, channel }, 'same'); // other key order
      expect(second.status).toBe(202);
      expect(second.headers['idempotent-replayed']).toBe('true');
      expect(second.body).toEqual(first.body);
      expect(await p.db.notification.count()).toBe(1);
      expect(await p.db.outboxEvent.count()).toBe(1);
    });

    it('refuses the same key with a different request', async () => {
      await post('/api/v1/notifications', email(), 'same');
      const res = await post('/api/v1/notifications', { ...email(), subject: 'Other' }, 'same');
      expect(res).toMatchObject({ status: 422, body: { code: 'IDEMPOTENCY_KEY_REUSED' } });
    });

    it('creates one notification when identical requests race', async () => {
      const all = await Promise.all(
        Array.from({ length: 12 }, () => post('/api/v1/notifications', email(), 'race')),
      );
      expect(all.map((r) => r.status)).toEqual(Array(12).fill(202));
      expect(new Set(all.map((r) => r.body.id)).size).toBe(1);
      expect(await p.db.notification.count()).toBe(1);
    });

    it('keeps keys separate per tenant and lets expired keys be reused', async () => {
      const a = await post('/api/v1/notifications', email(), 'k');
      const b = await post('/api/v1/notifications', email(), 'k', { tenant: 'globex' });
      expect(b.body.id).not.toBe(a.body.id);
      await p.db.idempotencyRecord.updateMany({ data: { expiresAt: new Date(0) } });
      const c = await post('/api/v1/notifications', { ...email(), subject: 'New' }, 'k');
      expect(c.status).toBe(202);
      expect(c.body.id).not.toBe(a.body.id);
    });
  });

  describe('POST /notifications/bulk', () => {
    const recipients = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        recipient: `user${i}@example.com`,
        variables: { name: `U${i}` },
      }));

    it('accepts the maximum size in one transaction', async () => {
      const template = await post('/api/v1/templates', {
        name: 'news',
        channel: 'EMAIL',
        subject: 'Hi {{name}}',
        body: '<p>{{name}}</p>',
      });
      const res = await post('/api/v1/notifications/bulk', {
        channel: 'EMAIL',
        templateId: template.body.id,
        recipients: recipients(1000),
      });
      expect(res.status).toBe(202);
      expect(res.body.accepted).toBe(1000);
      expect(await p.db.notification.count({ where: { batchId: res.body.batchId, priority: 'BULK' } })).toBe(
        1000,
      );
      expect(await p.db.outboxEvent.count()).toBe(1000);
      const last = await p.db.notification.findUniqueOrThrow({
        where: { id: res.body.notificationIds[999] },
      });
      expect(last).toMatchObject({
        recipient: 'user999@example.com',
        subject: 'Hi U999',
        templateVersion: 1,
      });
    });

    it('accepts all or nothing and points at the bad item', async () => {
      const list = recipients(3);
      list[1]!.recipient = 'broken';
      const res = await post('/api/v1/notifications/bulk', {
        ...email(),
        recipient: undefined,
        recipients: list,
      });
      expect(res.status).toBe(400);
      expect(res.body.errors).toEqual([
        { field: 'recipients.1.recipient', message: 'must be an email address' },
      ]);
      expect(await p.db.notification.count()).toBe(0);
    });

    it('refuses batches over the limit', async () => {
      const res = await post('/api/v1/notifications/bulk', {
        channel: 'EMAIL',
        subject: 's',
        body: 'b',
        recipients: recipients(1001),
      });
      expect(res).toMatchObject({ status: 400, body: { code: 'BATCH_TOO_LARGE' } });
    });
  });

  describe('limits', () => {
    const limitTenant = (data: object) => p.db.tenant.create({ data: { id: 'acme', ...data } });

    it('charges bulk requests for their size and says when to retry', async () => {
      await limitTenant({ ratePerMinute: 5 });
      const bulk = (n: number) =>
        post('/api/v1/notifications/bulk', {
          channel: 'EMAIL',
          subject: 's',
          body: 'b',
          recipients: Array.from({ length: n }, () => ({ recipient: 'a@example.com' })),
        });
      expect((await bulk(4)).status).toBe(202);
      const refused = await bulk(2);
      expect(refused).toMatchObject({ status: 429, body: { code: 'RATE_LIMITED' } });
      expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
      expect((await bulk(1)).status).toBe(202); // a refused call uses up nothing
      expect((await post('/api/v1/notifications', email(), randomUUID(), { tenant: 'globex' })).status).toBe(
        202,
      );
    });

    it('enforces the daily quota', async () => {
      await limitTenant({ dailyQuota: 1 });
      await p.notify();
      expect(await post('/api/v1/notifications', email())).toMatchObject({
        status: 429,
        body: { code: 'QUOTA_EXCEEDED' },
      });
    });

    it('replays an accepted request even when the tenant is over its limit', async () => {
      await limitTenant({ ratePerMinute: 1 });
      expect((await post('/api/v1/notifications', email(), 'k')).status).toBe(202);
      expect((await post('/api/v1/notifications', email(), 'k')).status).toBe(202);
    });
  });

  describe('reading', () => {
    it('pages through every row exactly once, newest first', async () => {
      const ids = [];
      for (let i = 0; i < 5; i++) ids.push((await p.notify()).id);
      const seen: string[] = [];
      let cursor: string | null = '';
      while (cursor !== null) {
        const res = await p.call('get', `/api/v1/notifications?limit=2${cursor && `&cursor=${cursor}`}`);
        seen.push(...res.body.items.map((n: { id: string }) => n.id));
        cursor = res.body.nextCursor;
      }
      expect(seen).toEqual(ids.reverse());
    });

    it('filters by channel, status and time', async () => {
      await p.notify();
      const sms = await p.notify({ channel: 'SMS', recipient: '+919812345678', subject: undefined });
      const find = async (q: string) =>
        (await p.call('get', `/api/v1/notifications?${q}`)).body.items.map((n: { id: string }) => n.id);
      expect(await find('channel=SMS&status=ACCEPTED&from=2020-01-01T00:00:00Z')).toEqual([sms.id]);
      expect(await find('status=DELIVERED')).toEqual([]);
      expect(await find('to=2020-01-01T00:00:00Z')).toEqual([]);
    });

    it.each(['limit=0', 'limit=101', 'cursor=garbage', 'status=NOPE', 'batchId=1'])(
      'rejects ?%s',
      async (q) => {
        expect((await p.call('get', `/api/v1/notifications?${q}`)).status).toBe(400);
      },
    );

    it('answers 404 for unknown ids and 400 for malformed ones', async () => {
      expect((await p.call('get', `/api/v1/notifications/${randomUUID()}`)).status).toBe(404);
      expect((await p.call('get', `/api/v1/delivery/${randomUUID()}`)).status).toBe(404);
      expect((await p.call('get', '/api/v1/notifications/123')).status).toBe(400);
    });
  });

  describe('send and cancel', () => {
    it('cancels once, stays cancelled, and cannot then be sent', async () => {
      const n = await p.notify({ hold: true });
      for (let i = 0; i < 2; i++)
        expect(await p.call('post', `/api/v1/notifications/${n.id}/cancel`)).toMatchObject({
          status: 200,
          body: { status: 'CANCELLED' },
        });
      expect(await p.db.outboxEvent.count({ where: { routingKey: { contains: 'cancelled' } } })).toBe(1);
      expect(await p.call('post', `/api/v1/notifications/${n.id}/send`)).toMatchObject({
        status: 409,
        body: { code: 'INVALID_STATE' },
      });
    });

    it('refuses to cancel something already sent', async () => {
      const n = await p.notify();
      await p.db.notification.update({ where: { id: n.id }, data: { status: 'SENT' } });
      expect((await p.call('post', `/api/v1/notifications/${n.id}/cancel`)).status).toBe(409);
    });
  });

  describe('templates', () => {
    const template = { name: 'otp', channel: 'SMS', body: 'Code {{code}}' };

    it('creates, lists and updates with optimistic locking', async () => {
      const created = await post('/api/v1/templates', template);
      expect(created).toMatchObject({ status: 201, body: { version: 1, variables: ['code'] } });
      expect((await post('/api/v1/templates', template)).status).toBe(409);
      const put = (version: number, body = 'New {{code}}') =>
        p.call('put', `/api/v1/templates/${created.body.id}`, {}, { body: { body, version } });
      expect(await put(1)).toMatchObject({ status: 200, body: { version: 2 } });
      expect(await put(1)).toMatchObject({ status: 409, body: { code: 'VERSION_CONFLICT' } });
      const listed = await p.call('get', '/api/v1/templates?channel=SMS');
      expect(listed.body.items).toHaveLength(1);
      expect(listed.body.items[0].body).toBe('New {{code}}');
    });

    it('uses the new version immediately, despite the cache', async () => {
      const { body } = await post('/api/v1/templates', template);
      const send = () =>
        p.notify({
          channel: 'SMS',
          recipient: '+919812345678',
          subject: undefined,
          body: undefined,
          templateId: body.id,
          variables: { code: 7 },
        });
      const first = await send();
      await p.call('put', `/api/v1/templates/${body.id}`, {}, { body: { body: 'V2 {{code}}', version: 1 } });
      const second = await send();
      const text = async (id: string) => (await p.db.notification.findUniqueOrThrow({ where: { id } })).body;
      expect(await text(first.id)).toBe('Code 7'); // accepted content never changes
      expect(await text(second.id)).toBe('V2 7');
    });

    it('requires a subject for email, the right channel and every variable', async () => {
      const noSubject = await post('/api/v1/templates', { name: 'xx', channel: 'EMAIL', body: 'b' });
      expect(noSubject.body.errors[0].field).toBe('subject');
      const { body } = await post('/api/v1/templates', template);
      const wrongChannel = await post('/api/v1/notifications', {
        channel: 'EMAIL',
        recipient: 'a@example.com',
        templateId: body.id,
      });
      expect(wrongChannel.status).toBe(400);
      const missing = await post('/api/v1/notifications', {
        channel: 'SMS',
        recipient: '+919812345678',
        templateId: body.id,
      });
      expect(missing.body.errors[0]).toMatchObject({ field: 'variables.code' });
    });
  });

  describe('analytics', () => {
    it.each(['from=2026-01-01&to=2026-12-31', 'from=2026-02-30', 'from=2026-01-02&to=2026-01-01', 'to=soon'])(
      'rejects ?%s',
      async (q) => {
        expect((await p.call('get', `/api/v1/analytics?${q}`)).status).toBe(400);
      },
    );
  });

  describe('operations', () => {
    it('reports liveness, readiness and metrics without a token', async () => {
      await http().get('/health/live').expect(200);
      const ready = await http().get('/health/ready').expect(200);
      expect(ready.body).toEqual({ status: 'up', checks: { database: 'up', redis: 'up' } });
      const metrics = await http().get('/metrics').expect(200);
      expect(metrics.text).toContain('http_request_duration_seconds_bucket');
    });

    it('documents every endpoint in the brief', async () => {
      const { body } = await http().get('/api/docs-json').expect(200);
      const operations = Object.entries(body.paths as Record<string, object>).flatMap(([path, methods]) =>
        Object.keys(methods).map((m) => `${m.toUpperCase()} ${path}`),
      );
      expect(operations.sort()).toEqual([
        'GET /api/v1/analytics',
        'GET /api/v1/delivery/{id}',
        'GET /api/v1/notifications',
        'GET /api/v1/notifications/{id}',
        'GET /api/v1/templates',
        'POST /api/v1/notifications',
        'POST /api/v1/notifications/bulk',
        'POST /api/v1/notifications/{id}/cancel',
        'POST /api/v1/notifications/{id}/send',
        'POST /api/v1/templates',
        'POST /api/v1/webhooks',
        'PUT /api/v1/templates/{id}',
      ]);
    });

    it('gives every operation a summary, and examples the API accepts', async () => {
      const { body } = await http().get('/api/docs-json').expect(200);
      const paths = body.paths as Record<string, Record<string, { summary?: string }>>;
      for (const operation of Object.values(paths).flatMap((methods) => Object.values(methods)))
        expect(operation.summary).toBeTruthy();

      for (const path of ['/api/v1/notifications', '/api/v1/notifications/bulk']) {
        const { examples } = body.paths[path].post.requestBody.content['application/json'];
        expect(Object.keys(examples).length).toBeGreaterThan(0);
        for (const { value } of Object.values(examples as Record<string, { value: object }>)) {
          const headers = { 'Idempotency-Key': randomUUID() };
          const res = await p.call('post', path, {}, { body: value, headers });
          expect(res.status).toBe(202);
        }
      }
    });
  });
});

describe('request limits', () => {
  it('caps requests per tenant and per webhook client', async () => {
    const p = await Platform.start({
      worker: false,
      env: { API_REQUESTS_PER_MINUTE: '3', WEBHOOK_REQUESTS_PER_MINUTE: '3' },
    });
    try {
      const statuses = [];
      for (let i = 0; i < 8; i++) statuses.push((await p.call('get', '/api/v1/templates')).status);
      expect(statuses).toContain(429); // the window may roll over mid-test, so do not count exactly
      expect((await p.call('get', '/api/v1/templates', { tenant: 'globex' })).status).toBe(200);
      const hooks = [];
      for (let i = 0; i < 8; i++) hooks.push((await p.receipt('mock-email', [])).status);
      expect(hooks).toContain(429);
    } finally {
      await p.stop();
    }
  });
});
