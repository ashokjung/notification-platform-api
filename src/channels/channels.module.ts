import { Module } from '@nestjs/common';
import { ChannelRouter } from './channel-router';
import { ProviderRegistry } from './provider.registry';

@Module({ providers: [ProviderRegistry, ChannelRouter], exports: [ProviderRegistry, ChannelRouter] })
export class ChannelsModule {}
