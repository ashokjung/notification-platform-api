import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { writeFileSync } from 'node:fs';
import { AppModule } from '../app.module';
import { buildOpenApi, configureApi } from '../bootstrap';
import { loadConfig } from '../config/config';

/** Writes docs/openapi.json from the code. It connects to nothing. */
async function main(): Promise<void> {
  const config = loadConfig({
    APP_ENV: 'local',
    DATABASE_URL: 'postgresql://unused',
    REDIS_URL: 'redis://127.0.0.1:1',
    RABBITMQ_URL: 'amqps://unused',
    JWT_ISSUER: 'unused',
    JWT_AUDIENCE: 'unused',
    JWT_JWKS_URI: 'https://unused',
    EMAIL_PROVIDERS: 'mock-email',
    SMS_PROVIDERS: 'mock-sms',
    PUSH_PROVIDERS: 'mock-push',
    MOCK_WEBHOOK_SECRET: 'unused',
  });
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(config), { logger: false });
  configureApi(app, config);
  writeFileSync('docs/openapi.json', `${JSON.stringify(buildOpenApi(app), null, 2)}\n`);
  process.exit(0);
}

void main();
