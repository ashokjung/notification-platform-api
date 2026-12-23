import { HttpException, Logger, type ArgumentsHost } from '@nestjs/common';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Logger as Pino } from 'pino';
import { AppError, tooMany } from '../../src/common/errors';
import { PinoNestLogger, createLogger } from '../../src/common/logger';
import { decodeCursor, encodeCursor, pageArgs, toPage } from '../../src/common/pagination';
import { maskRecipient, scrubText } from '../../src/common/pii';
import { ProblemFilter } from '../../src/common/problem.filter';
import {
  correlationId,
  correlationMiddleware,
  currentContext,
  runInContext,
} from '../../src/common/request-context';
import { loadConfig } from '../../src/config/config';
import { retryDelay } from '../../src/delivery/retry-policy';
import { IntervalLoop } from '../../src/infra/interval';
import { TRANSITIONS, sourcesOf } from '../../src/notifications/lifecycle';
import { recipientProblem } from '../../src/notifications/recipient';
import { hasRole, type Role } from '../../src/security/principal';
import { TokenVerifier } from '../../src/security/token-verifier';
import { render, variablesOf } from '../../src/templates/render';
import { testConfig, testEnv } from '../support/env';
import { HttpStub } from '../support/http-stub';
import { TestIssuer } from '../support/tokens';
import { readFileSync } from 'node:fs';

describe('configuration', () => {
  const production = {
    ...testEnv(),
    APP_ENV: 'production',
    JWT_JWKS_URI: 'https://id.example.com/jwks',
    EMAIL_PROVIDERS: 'sendgrid',
    SMS_PROVIDERS: 'twilio',
    PUSH_PROVIDERS: 'fcm',
    SENDGRID_API_KEY: 'a',
    SENDGRID_FROM: 'b',
    SENDGRID_WEBHOOK_PUBLIC_KEY: 'c',
    TWILIO_ACCOUNT_SID: 'a',
    TWILIO_AUTH_TOKEN: 'super-secret',
    TWILIO_FROM: 'c',
    TWILIO_STATUS_CALLBACK_URL: 'd',
    FCM_PROJECT_ID: 'a',
    FCM_CLIENT_EMAIL: 'b',
    FCM_PRIVATE_KEY: 'c',
  };

  it('accepts a complete production environment and freezes it', () => {
    const config = loadConfig(production);
    expect(config.RETRY_DELAYS_MS).toEqual([100, 200]);
    expect(Object.isFrozen(config)).toBe(true);
  });

  it.each([
    ['mock providers', { SMS_PROVIDERS: 'mock-sms' }, 'mock providers are not allowed'],
    ['a plain-text JWKS address', { JWT_JWKS_URI: 'http://id/jwks' }, 'must use https'],
    ['a JWKS file', { JWT_JWKS_FILE: '/x' }, 'not allowed in production'],
    ['no JWKS at all', { JWT_JWKS_URI: '' }, 'set JWT_JWKS_URI'],
    ['a missing provider credential', { TWILIO_FROM: '' }, 'TWILIO_FROM: required by provider "twilio"'],
    ['a lease shorter than the sends it covers', { LEASE_MS: '500' }, 'LEASE_MS'],
    ['a retry delay that is not a number', { RETRY_DELAYS_MS: '10,x' }, 'RETRY_DELAYS_MS'],
  ])('refuses production with %s', (_, override, message) => {
    expect(() => loadConfig({ ...production, ...override })).toThrow(message);
  });

  it('never prints values', () => {
    expect(() => loadConfig({ ...production, PORT: 'super-secret' })).toThrow(
      /^(?!.*super-secret)[\s\S]*PORT/,
    );
  });

  it('reads mounted secrets through NAME_FILE', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'secret-')), 'token');
    writeFileSync(file, 'from-file\n');
    const { TWILIO_AUTH_TOKEN: _, ...rest } = production;
    expect(loadConfig({ ...rest, TWILIO_AUTH_TOKEN_FILE: file }).TWILIO_AUTH_TOKEN).toBe('from-file');
  });
});

describe('state machine', () => {
  it('never leaves DELIVERED or CANCELLED', () => {
    expect(TRANSITIONS.DELIVERED).toEqual([]);
    expect(TRANSITIONS.CANCELLED).toEqual([]);
  });

  it('reaches DELIVERED only from SENT, and SENT only from PROCESSING', () => {
    expect(sourcesOf('DELIVERED')).toEqual(['SENT']);
    expect(sourcesOf('SENT')).toEqual(['PROCESSING']);
    expect(sourcesOf('CANCELLED')).toEqual(['ACCEPTED', 'SCHEDULED', 'QUEUED', 'RETRY_SCHEDULED']);
  });
});

describe('retry delays', () => {
  const delays = [300, 100, 1000];
  it.each([
    [1, 0, 100],
    [2, 0, 300],
    [3, 0, 1000],
    [9, 0, 1000],
    [1, 250, 300], // Retry-After moves it up
    [1, 5000, 1000], // but never past the longest queue
    [3, 50, 1000],
  ])('attempt %i with Retry-After %i waits %i', (attempt, retryAfter, expected) => {
    expect(retryDelay(attempt, delays, retryAfter)).toBe(expected);
  });
});

describe('templates', () => {
  it('escapes HTML in email bodies but not in text channels', () => {
    const template = { subject: 'Hi {{ name }}', body: 'Hello {{name}}' };
    const variables = { name: '<b>"A" & \'B\'</b>' };
    expect(render('EMAIL', template, variables).content.body).toBe(
      'Hello &lt;b&gt;&quot;A&quot; &amp; &#39;B&#39;&lt;/b&gt;',
    );
    expect(render('SMS', template, variables).content.body).toBe(`Hello ${variables.name}`);
  });

  it('cannot inject email headers through the subject', () => {
    const { content } = render(
      'EMAIL',
      { subject: 'Hi {{n}}', body: 'x' },
      { n: 'a\r\nBcc: evil@example.com' },
    );
    expect(content.subject).toBe('Hi a Bcc: evil@example.com');
  });

  it('reports missing and unusable variables, and ignores inherited ones', () => {
    const template = { subject: null, body: '{{a}} {{b}} {{constructor}}' };
    expect(render('SMS', template, { a: 1, b: { x: 1 } }).missing).toEqual(['b', 'constructor']);
  });

  it('leaves ad-hoc content alone and does not expand values twice', () => {
    expect(render('SMS', { subject: null, body: '{{a}}', literal: true }, { a: 1 }).content.body).toBe(
      '{{a}}',
    );
    expect(render('SMS', { subject: null, body: '{{a}}' }, { a: '{{b}}', b: 'no' }).content.body).toBe(
      '{{b}}',
    );
    expect(variablesOf('{{b}}', '{{a}} {{b}}', null)).toEqual(['a', 'b']);
  });
});

describe('recipients', () => {
  it.each([
    ['EMAIL', 'a@example.com', true],
    ['EMAIL', 'a@', false],
    ['SMS', '+919812345678', true],
    ['SMS', '919812345678', false],
    ['SMS', '+0123456789', false],
    ['PUSH', 'x'.repeat(30), true],
    ['PUSH', 'short', false],
    ['PUSH', 'has space '.repeat(4), false],
  ] as const)('%s %s valid=%s', (channel, value, valid) => {
    expect(recipientProblem(channel, value) === undefined).toBe(valid);
  });
});

describe('PII masking', () => {
  it.each([
    ['asha@example.com', 'a***@example.com'],
    ['+919812345678', '***5678'],
    ['fcm-token-abcdefgh', 'fcm-***efgh'],
    ['short', '***'],
  ])('%s becomes %s', (value, masked) => expect(maskRecipient(value)).toBe(masked));

  it('scrubs free text', () => {
    expect(scrubText('to asha@example.com or +919812345678')).toBe('to a***@example.com or ***5678');
    expect(scrubText('x'.repeat(900))).toHaveLength(500);
    expect(scrubText('a@x.com-b@y.com')).toBe('a***@x.com-***@y.com');
  });

  it('scrubs long text without an address in linear time', () => {
    const start = performance.now();
    scrubText('a'.repeat(100_000));
    expect(performance.now() - start).toBeLessThan(1_000); // about 9 s without the length limits
  });
});

describe('pagination', () => {
  const row = { createdAt: new Date('2026-01-02T03:04:05.678Z'), id: '6f0c5b1e-7d0f-4c55-9f43-0d4d5f6b1a11' };
  it('round-trips cursors and refuses tampered ones', () => {
    expect(decodeCursor(encodeCursor(row))).toEqual(row);
    for (const bad of ['', 'xx', Buffer.from('2026-01-01|nope').toString('base64url')])
      expect(() => decodeCursor(bad)).toThrow(AppError);
  });
  it('offers a next page only when there is one', () => {
    expect(toPage([row, row], 2).nextCursor).toBeNull();
    expect(toPage([row, row, row], 2)).toMatchObject({ rows: [row, row], nextCursor: encodeCursor(row) });
    expect(pageArgs({ limit: 2 })).toMatchObject({ take: 3, where: {} });
  });
});

describe('roles', () => {
  const can = (role: Role, needed: Role) => hasRole({ subject: 's', tenantId: 't', roles: [role] }, needed);
  it('grants read access to every role and everything to admin', () => {
    for (const role of ['viewer', 'sender', 'template_admin', 'admin'] as const)
      expect(can(role, 'viewer')).toBe(true);
    expect(can('admin', 'template_admin')).toBe(true);
    expect(can('sender', 'template_admin')).toBe(false);
    expect(can('sender', 'admin')).toBe(false);
  });
});

describe('TokenVerifier with a remote JWKS', () => {
  it('accepts valid tokens, and reports an outage as 503 rather than 401', async () => {
    const issuer = await TestIssuer.create();
    const http = await HttpStub.start();
    const verifier = () => new TokenVerifier(testConfig({ JWT_JWKS_URI: `${http.url}/jwks` }));
    try {
      http.next({ body: readFileSync(issuer.jwksFile, 'utf8') });
      const token = await issuer.token({ roles: ['sender', 'made-up'] });
      expect(await verifier().verify(token)).toEqual({
        subject: 'user-1',
        tenantId: 'acme',
        roles: ['sender'],
      });
      http.next({ status: 500 });
      await expect(verifier().verify(token)).rejects.toMatchObject({ status: 503 });
      const unreachable = new TokenVerifier(testConfig());
      await expect(unreachable.verify(token)).rejects.toMatchObject({ status: 503 });
      const stranger = await TestIssuer.create();
      http.next({ body: readFileSync(issuer.jwksFile, 'utf8') });
      await expect(verifier().verify(await stranger.token())).rejects.toMatchObject({ status: 401 });
    } finally {
      http.stop();
    }
  });
});

describe('ProblemFilter', () => {
  function handle(error: unknown) {
    const headers: Record<string, string> = { 'X-Correlation-ID': 'c-1' };
    const out: { status?: number; body?: Record<string, unknown> } = {};
    const res = {
      setHeader: (k: string, v: string) => (headers[k] = v),
      getHeader: (k: string) => headers[k],
      status: (s: number) => ((out.status = s), res),
      type: () => res,
      send: (b: string) => (out.body = JSON.parse(b) as Record<string, unknown>),
    };
    new ProblemFilter().catch(error, { switchToHttp: () => ({ getResponse: () => res }) } as ArgumentsHost);
    return { ...out, headers };
  }

  it('hides the cause of unexpected errors but logs it', () => {
    const log = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const { status, body } = handle(new Error('password=hunter2'));
    expect(status).toBe(500);
    expect(body).toMatchObject({ code: 'INTERNAL_ERROR', correlationId: 'c-1' });
    expect(JSON.stringify(body)).not.toContain('hunter2');
    expect(log).toHaveBeenCalled();
  });

  it('maps limits and framework errors', () => {
    expect(handle(tooMany('RATE_LIMITED', 'slow down', 9)).headers['Retry-After']).toBe('9');
    expect(handle(new HttpException('gone', 410)).body).toMatchObject({ status: 410, code: 'GONE' });
    expect(handle({ status: 400 }).body).toMatchObject({ code: 'MALFORMED_BODY' });
  });
});

describe('request context', () => {
  const run = (header?: string) => {
    let seen = '';
    const res = { setHeader: jest.fn() };
    correlationMiddleware({ header: () => header } as never, res as never, () => (seen = correlationId()));
    return seen;
  };
  it('keeps a safe caller id and replaces an unsafe one', () => {
    expect(run('order-42')).toBe('order-42');
    expect(run('evil\ninjected log line')).toMatch(/^[0-9a-f-]{36}$/);
    expect(run()).toMatch(/^[0-9a-f-]{36}$/);
    expect(currentContext()).toBeUndefined();
  });
});

describe('logging', () => {
  it('adds the correlation id and redacts personal data', () => {
    const lines: string[] = [];
    const write = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const logger = createLogger('info');
    // Capture through pino's own stream rather than the console.
    const stream = Object.getOwnPropertySymbols(logger).map(
      (s) => Reflect.get(logger, s) as { write?: unknown },
    );
    const target = stream.find((s) => typeof s?.write === 'function') as { write: (l: string) => void };
    jest.spyOn(target, 'write').mockImplementation((l: string) => void lines.push(l));
    runInContext({ correlationId: 'c-9', tenantId: 'acme' }, () =>
      new PinoNestLogger(logger).log({ msg: 'hello', recipient: 'asha@example.com' }, 'Test'),
    );
    write.mockRestore();
    expect(JSON.parse(lines[0]!)).toMatchObject({
      level: 'info',
      correlationId: 'c-9',
      tenantId: 'acme',
      recipient: '[redacted]',
      context: 'Test',
    });
  });

  it('forwards every Nest level with its context and error', () => {
    const calls: unknown[][] = [];
    const levels = ['info', 'error', 'warn', 'debug', 'fatal'];
    const pino = Object.fromEntries(levels.map((l) => [l, (...a: unknown[]) => calls.push([l, ...a])]));
    const logger = new PinoNestLogger(pino as unknown as Pino);
    const error = new Error('boom');
    logger.log('a', 'Ctx');
    logger.error(error, 'Ctx');
    logger.error('failed', 'stack-trace', 'Ctx');
    logger.warn('w');
    logger.debug('d');
    logger.fatal('f');
    expect(calls[0]).toEqual(['info', expect.objectContaining({ context: 'Ctx' }), 'a']);
    expect(calls[1]).toEqual(['error', expect.objectContaining({ err: error }), 'boom']);
    expect(calls[2]).toEqual(['error', expect.objectContaining({ stack: 'stack-trace' }), 'failed']);
    expect(calls.map(([l]) => l)).toEqual(['info', 'error', 'error', 'warn', 'debug', 'fatal']);
  });
});

describe('IntervalLoop', () => {
  it('never overlaps, continues at once when there is more, survives errors and drains on stop', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    let active = 0;
    let peak = 0;
    let runs = 0;
    const loop = new IntervalLoop('test', 5, async () => {
      peak = Math.max(peak, ++active);
      await new Promise((r) => setTimeout(r, 10));
      active--;
      if (++runs === 2) throw new Error('one bad run');
      return runs < 4;
    });
    loop.start();
    await new Promise((r) => setTimeout(r, 150));
    await loop.stop();
    const after = runs;
    await new Promise((r) => setTimeout(r, 40));
    expect({ peak, active }).toEqual({ peak: 1, active: 0 });
    expect(after).toBeGreaterThan(4);
    expect(runs).toBe(after);
  });
});
