import { ValidationPipe, VersioningType, type ValidationError } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from '@nestjs/swagger';
import helmet from 'helmet';
import { badRequest, type FieldError } from './common/errors';
import { HttpMetricsInterceptor } from './common/http-metrics.interceptor';
import { ProblemFilter } from './common/problem.filter';
import { correlationMiddleware } from './common/request-context';
import type { AppConfig } from './config/config';

function flatten(errors: ValidationError[], prefix = ''): FieldError[] {
  return errors.flatMap((e) => [
    ...Object.values(e.constraints ?? {}).map((message) => ({ field: prefix + e.property, message })),
    ...flatten(e.children ?? [], `${prefix}${e.property}.`),
  ]);
}

/** Shared by main.ts and the API tests, so tests exercise the real HTTP pipeline. */
export function configureApi(app: NestExpressApplication, config: AppConfig): void {
  app.set('trust proxy', config.TRUST_PROXY_HOPS);
  app.disable('x-powered-by');
  app.use(helmet());
  app.use(correlationMiddleware);
  // Webhook signatures are computed over the exact bytes; `rawBody: true` keeps them.
  app.useBodyParser('json', { limit: config.BODY_LIMIT });
  app.useBodyParser('urlencoded', { limit: config.BODY_LIMIT, extended: false });
  app.setGlobalPrefix('api', { exclude: ['health/live', 'health/ready', 'metrics'] });
  app.enableVersioning({ type: VersioningType.URI });
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true, // unknown fields are usually typos; say so
      transform: true,
      exceptionFactory: (errors) =>
        badRequest('VALIDATION_FAILED', 'Some fields are not valid.', flatten(errors).slice(0, 50)),
    }),
  );
  app.useGlobalFilters(new ProblemFilter());
  app.useGlobalInterceptors(new HttpMetricsInterceptor());
  if (config.SWAGGER_ENABLED) {
    SwaggerModule.setup('api/docs', app, buildOpenApi(app), {
      customSiteTitle: 'Notification Platform API',
      // Keeps the token across page reloads, in the browser's local storage.
      swaggerOptions: { persistAuthorization: true, displayRequestDuration: true },
    });
  }
}

export function buildOpenApi(app: NestExpressApplication): OpenAPIObject {
  const options = new DocumentBuilder()
    .setTitle('Notification Platform API')
    .setDescription('Accepts email, SMS and push notifications and tracks their delivery.')
    .setVersion('1.0.0')
    .addBearerAuth({
      type: 'http',
      scheme: 'bearer',
      bearerFormat: 'JWT',
      description: 'Access token with tenant_id and roles claims. For local development: `make token`.',
    })
    .addTag('Notifications', 'Accept, list, release and cancel notifications')
    .addTag('Templates', 'Reusable content with {{placeholders}}')
    .addTag('Delivery', 'Attempts and status history')
    .addTag('Webhooks', 'Signed delivery receipts from providers')
    .addTag('Analytics', 'Daily counts per channel')
    .build();
  return SwaggerModule.createDocument(app, options);
}
