import { Inject, Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import type { Channel } from '@prisma/client';
import CircuitBreaker from 'opossum';
import { metrics } from '../common/metrics';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { ProviderError, type ChannelProvider, type OutboundMessage } from './provider';
import { ProviderRegistry } from './provider.registry';

export interface SendSuccess {
  provider: string;
  messageId: string;
}

/** The final failure after every allowed provider, with the provider that caused it. */
export class SendFailure extends Error {
  constructor(
    readonly provider: string | null,
    override readonly cause: ProviderError,
  ) {
    super(cause.message);
  }
}

type SendFn = [OutboundMessage];

/**
 * Sends through the first healthy provider. There are no in-process retries:
 * retrying belongs to the queues, and doing it in both places multiplies load
 * on a provider that is already struggling.
 */
@Injectable()
export class ChannelRouter implements OnApplicationShutdown {
  private readonly logger = new Logger(ChannelRouter.name);
  private readonly breakers = new Map<string, CircuitBreaker<SendFn, { messageId: string }>>();

  constructor(
    private readonly registry: ProviderRegistry,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async send(channel: Channel, message: OutboundMessage): Promise<SendSuccess> {
    let failure: SendFailure | undefined;
    for (const provider of this.registry.forChannel(channel)) {
      const stop = metrics.providerDuration.startTimer({ provider: provider.name });
      try {
        const { messageId } = await this.breaker(provider).fire(message);
        stop({ outcome: 'accepted' });
        return { provider: provider.name, messageId };
      } catch (error) {
        const cause = asProviderError(error);
        stop({ outcome: cause.code === 'CIRCUIT_OPEN' ? 'circuit_open' : cause.kind });
        failure = new SendFailure(provider.name, cause);
        // Fall back only when this provider definitely did not take the message.
        // After a timeout it might have, and a second provider would duplicate it.
        if (cause.kind !== 'transient') throw failure;
        this.logger.warn(`${provider.name} failed with ${cause.code}`);
      }
    }
    throw (
      failure ??
      new SendFailure(null, new ProviderError('permanent', 'NO_PROVIDER', `No provider for ${channel}`))
    );
  }

  private breaker(provider: ChannelProvider) {
    let breaker = this.breakers.get(provider.name);
    if (!breaker) {
      const timeout = this.config.PROVIDER_TIMEOUT_MS;
      breaker = new CircuitBreaker(
        (message: OutboundMessage) => provider.send(message, AbortSignal.timeout(timeout)),
        {
          name: provider.name,
          timeout: false, // the abort signal above also cancels the HTTP call
          errorThresholdPercentage: this.config.BREAKER_ERROR_PERCENT,
          volumeThreshold: this.config.BREAKER_MIN_CALLS,
          resetTimeout: this.config.BREAKER_RESET_MS,
          // A refused recipient is a healthy answer and must not open the circuit.
          errorFilter: (error: unknown) => error instanceof ProviderError && error.kind === 'permanent',
        },
      );
      const labels = { provider: provider.name };
      metrics.breakerOpen.set(labels, 0);
      breaker.on('open', () => {
        metrics.breakerOpen.set(labels, 1);
        this.logger.error(`Circuit opened for ${provider.name}`);
      });
      breaker.on('close', () => {
        metrics.breakerOpen.set(labels, 0);
        this.logger.log(`Circuit closed for ${provider.name}`);
      });
      this.breakers.set(provider.name, breaker);
    }
    return breaker;
  }

  onApplicationShutdown() {
    for (const breaker of this.breakers.values()) breaker.shutdown();
  }
}

function asProviderError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  if ((error as { code?: string }).code === 'EOPENBREAKER')
    return new ProviderError('transient', 'CIRCUIT_OPEN', 'The provider circuit is open');
  // For example an unreadable success response: the message may have gone out.
  return new ProviderError('ambiguous', 'UNEXPECTED', (error as Error).message);
}
