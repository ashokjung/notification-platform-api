import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { NodeSDK } from '@opentelemetry/sdk-node';

/**
 * Must be the first import of an entry point: instrumentation patches modules
 * as they load. Off unless the standard OTEL_EXPORTER_OTLP_ENDPOINT is set.
 */
// Metrics go to Prometheus and logs to stdout, so only traces use OTLP.
process.env['OTEL_METRICS_EXPORTER'] ??= 'none';
process.env['OTEL_LOGS_EXPORTER'] ??= 'none';

export const sdk = process.env['OTEL_EXPORTER_OTLP_ENDPOINT']
  ? new NodeSDK({
      serviceName: process.env['OTEL_SERVICE_NAME'] ?? 'notification-platform-api',
      traceExporter: new OTLPTraceExporter(),
      instrumentations: [
        getNodeAutoInstrumentations({
          '@opentelemetry/instrumentation-fs': { enabled: false },
          '@opentelemetry/instrumentation-net': { enabled: false },
          '@opentelemetry/instrumentation-dns': { enabled: false },
          '@opentelemetry/instrumentation-http': {
            ignoreIncomingRequestHook: (req) => /^\/(health|metrics)/.test(req.url ?? ''),
          },
        }),
      ],
    })
  : undefined;

sdk?.start();
