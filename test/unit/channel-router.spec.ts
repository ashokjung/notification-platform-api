import type { ChannelProvider, OutboundMessage } from '../../src/channels/provider';
import { ProviderError } from '../../src/channels/provider';
import { ChannelRouter } from '../../src/channels/channel-router';
import { ProviderRegistry } from '../../src/channels/provider.registry';
import { testConfig } from '../support/env';

const message = {
  notificationId: 'n',
  recipient: 'r',
  subject: null,
  body: 'b',
  data: {},
} as OutboundMessage;
const fail = (kind: 'transient' | 'permanent' | 'ambiguous') =>
  new ProviderError(kind, kind.toUpperCase(), kind);

function setup(env: Record<string, string> = {}) {
  const make = (name: string) => ({
    name,
    channel: 'EMAIL' as const,
    reportsDelivery: true,
    send: jest
      .fn<Promise<{ messageId: string }>, Parameters<ChannelProvider['send']>>()
      .mockResolvedValue({ messageId: `${name}-1` }),
  });
  const [first, second] = [make('first'), make('second')];
  const registry = { forChannel: (c: string) => (c === 'EMAIL' ? [first, second] : []) };
  const router = new ChannelRouter(registry as unknown as ProviderRegistry, testConfig(env));
  return { router, first, second };
}

describe('ChannelRouter', () => {
  it('uses the first provider and leaves the fallback alone', async () => {
    const { router, first, second } = setup();
    expect(await router.send('EMAIL', message)).toEqual({ provider: 'first', messageId: 'first-1' });
    expect(first.send).toHaveBeenCalledTimes(1);
    expect(second.send).not.toHaveBeenCalled();
  });

  it('falls back after a definite failure only', async () => {
    const { router, first, second } = setup();
    first.send.mockRejectedValueOnce(fail('transient'));
    expect((await router.send('EMAIL', message)).provider).toBe('second');
    for (const kind of ['permanent', 'ambiguous'] as const) {
      first.send.mockRejectedValueOnce(fail(kind));
      await expect(router.send('EMAIL', message)).rejects.toMatchObject({
        provider: 'first',
        cause: { kind },
      });
    }
    expect(second.send).toHaveBeenCalledTimes(1);
  });

  it('treats an unexpected error as ambiguous', async () => {
    const { router, first } = setup();
    first.send.mockRejectedValueOnce(new TypeError('cannot read'));
    await expect(router.send('EMAIL', message)).rejects.toMatchObject({ cause: { kind: 'ambiguous' } });
  });

  it('opens the circuit, skips the provider, and closes again after it recovers', async () => {
    const { router, first } = setup({ BREAKER_MIN_CALLS: '4', BREAKER_RESET_MS: '100' });
    first.send.mockRejectedValue(fail('transient'));
    for (let i = 0; i < 5; i++) await router.send('EMAIL', message);
    const calls = first.send.mock.calls.length;
    for (let i = 0; i < 5; i++) expect((await router.send('EMAIL', message)).provider).toBe('second');
    expect(first.send).toHaveBeenCalledTimes(calls);

    first.send.mockResolvedValue({ messageId: 'ok' });
    await new Promise((r) => setTimeout(r, 150));
    expect((await router.send('EMAIL', message)).provider).toBe('first');
    router.onApplicationShutdown();
  });

  it('does not open the circuit because of bad recipients', async () => {
    const { router, first } = setup({ BREAKER_MIN_CALLS: '2' });
    first.send.mockRejectedValue(fail('permanent'));
    for (let i = 0; i < 10; i++) await router.send('EMAIL', message).catch(() => undefined);
    expect(first.send).toHaveBeenCalledTimes(10);
  });

  it('fails permanently when a channel has no provider', async () => {
    await expect(setup().router.send('SMS', message)).rejects.toMatchObject({
      cause: { code: 'NO_PROVIDER' },
    });
  });
});

describe('ProviderRegistry', () => {
  it('builds providers from configuration, in order', () => {
    const registry = new ProviderRegistry(testConfig());
    expect(registry.forChannel('EMAIL').map((p) => p.name)).toEqual(['mock-email', 'mock-email-backup']);
    expect(registry.receiptSource('mock-sms')).toBeDefined();
    expect(registry.receiptSource('sendgrid')).toBeUndefined(); // known, but not enabled
  });

  it.each([
    ['an unknown name', { EMAIL_PROVIDERS: 'carrier-pigeon' }],
    ['a provider for another channel', { EMAIL_PROVIDERS: 'mock-sms' }],
  ])('refuses %s', (_, env) => {
    expect(() => new ProviderRegistry(testConfig(env))).toThrow('Check EMAIL_PROVIDERS');
  });
});
