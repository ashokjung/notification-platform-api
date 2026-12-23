import { Inject, Injectable } from '@nestjs/common';
import type { Channel } from '@prisma/client';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { isReceiptSource, type ChannelProvider, type ReceiptSource } from './provider';
import { FcmProvider } from './providers/fcm.provider';
import { MockProvider } from './providers/mock.provider';
import { SendGridProvider } from './providers/sendgrid.provider';
import { TwilioProvider } from './providers/twilio.provider';

type Factory = (config: AppConfig) => ChannelProvider;

const mock =
  (name: string, channel: Channel): Factory =>
  (c) =>
    new MockProvider(name, channel, c.MOCK_WEBHOOK_SECRET!, c.WEBHOOK_TOLERANCE_SECONDS, c.MOCK_CALLBACK_URL);

/** To add a provider, write an adapter and add one line here. */
const FACTORIES: Record<string, Factory> = {
  sendgrid: (c) => new SendGridProvider(c),
  twilio: (c) => new TwilioProvider(c),
  fcm: (c) => new FcmProvider(c),
  'mock-email': mock('mock-email', 'EMAIL'),
  'mock-email-backup': mock('mock-email-backup', 'EMAIL'),
  'mock-sms': mock('mock-sms', 'SMS'),
  'mock-sms-backup': mock('mock-sms-backup', 'SMS'),
  'mock-push': mock('mock-push', 'PUSH'),
};

/** Strategy selection: which providers serve a channel, in order of preference. */
@Injectable()
export class ProviderRegistry {
  private readonly byChannel: Record<Channel, ChannelProvider[]>;

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    const build = (channel: Channel, names: string[]) =>
      names.map((name) => {
        const provider = FACTORIES[name]?.(config);
        if (provider?.channel !== channel)
          throw new Error(`"${name}" is not a known ${channel} provider. Check ${channel}_PROVIDERS.`);
        return provider;
      });
    this.byChannel = {
      EMAIL: build('EMAIL', config.EMAIL_PROVIDERS),
      SMS: build('SMS', config.SMS_PROVIDERS),
      PUSH: build('PUSH', config.PUSH_PROVIDERS),
    };
  }

  forChannel(channel: Channel): readonly ChannelProvider[] {
    return this.byChannel[channel];
  }

  receiptSource(name: string): ReceiptSource | undefined {
    const provider = Object.values(this.byChannel)
      .flat()
      .find((p) => p.name === name);
    return provider && isReceiptSource(provider) ? provider : undefined;
  }
}
