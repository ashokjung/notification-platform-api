process.env['APP_ROLE'] ??= 'worker';
import { sdk } from './tracing';
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { PinoNestLogger, createLogger } from './common/logger';
import { startDefaultMetrics } from './common/metrics';
import { loadConfig } from './config/config';
import { closeOnSignal } from './shutdown';
import { WorkerModule } from './worker.module';

async function main(): Promise<void> {
  const config = loadConfig();
  // The HTTP listener serves only health probes and metrics.
  const app = await NestFactory.create(WorkerModule.forRoot(config), {
    logger: new PinoNestLogger(createLogger(config.LOG_LEVEL)),
    abortOnError: false,
  });
  closeOnSignal(app, sdk);
  startDefaultMetrics();
  await app.listen(config.PORT);
}

main().catch(async (error: Error) => {
  createLogger('error').fatal({ err: error }, `Worker failed to start: ${error.message}`);
  await sdk?.shutdown().catch(() => undefined);
  process.exit(1);
});
