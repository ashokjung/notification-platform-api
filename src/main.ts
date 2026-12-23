import { sdk } from './tracing';
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { configureApi } from './bootstrap';
import { PinoNestLogger, createLogger } from './common/logger';
import { startDefaultMetrics } from './common/metrics';
import { loadConfig } from './config/config';
import { closeOnSignal } from './shutdown';

async function main(): Promise<void> {
  const config = loadConfig();
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(config), {
    logger: new PinoNestLogger(createLogger(config.LOG_LEVEL)),
    rawBody: true,
    abortOnError: false,
  });
  configureApi(app, config);
  closeOnSignal(app, sdk);
  startDefaultMetrics();
  await app.listen(config.PORT);
}

main().catch(async (error: Error) => {
  createLogger('error').fatal({ err: error }, `API failed to start: ${error.message}`);
  await sdk?.shutdown().catch(() => undefined);
  process.exit(1);
});
