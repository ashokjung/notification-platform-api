import { Counter, Gauge, Histogram, collectDefaultMetrics, register } from '@prometheus-io/client';

/** Labels stay low-cardinality on purpose: never tenant, recipient or notification id. */
export const metrics = {
  httpDuration: new Histogram({
    name: 'http_request_duration_seconds',
    help: 'API request duration',
    labelNames: ['method', 'route', 'status'],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  }),
  transitions: new Counter({
    name: 'notification_transitions_total',
    help: 'Notification state transitions',
    labelNames: ['channel', 'status'],
  }),
  duplicates: new Counter({
    name: 'notification_duplicates_total',
    help: 'Duplicate requests, messages and receipts that were safely ignored',
    labelNames: ['source'],
  }),
  providerDuration: new Histogram({
    name: 'provider_request_duration_seconds',
    help: 'Provider call duration',
    labelNames: ['provider', 'outcome'],
    buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  }),
  breakerOpen: new Gauge({
    name: 'provider_circuit_open',
    help: '1 while the provider circuit breaker is open',
    labelNames: ['provider'],
  }),
  outboxPending: new Gauge({ name: 'outbox_pending_events', help: 'Events not yet published' }),
  outboxAge: new Gauge({ name: 'outbox_oldest_age_seconds', help: 'Age of the oldest unpublished event' }),
  outboxPublished: new Counter({ name: 'outbox_published_total', help: 'Events confirmed by the broker' }),
  queueDepth: new Gauge({
    name: 'queue_messages_ready',
    help: 'Messages waiting in a queue',
    labelNames: ['queue'],
  }),
  consumerInFlight: new Gauge({
    name: 'consumer_in_flight',
    help: 'Messages being processed by this worker',
    labelNames: ['queue'],
  }),
  consumed: new Counter({
    name: 'consumer_messages_total',
    help: 'Messages handled',
    labelNames: ['queue', 'result'],
  }),
  backlog: new Gauge({
    name: 'notification_backlog',
    help: 'Notifications by non-terminal status',
    labelNames: ['status'],
  }),
  webhooks: new Counter({
    name: 'webhook_receipts_total',
    help: 'Webhook calls by result',
    labelNames: ['provider', 'result'],
  }),
  limiterErrors: new Counter({ name: 'rate_limiter_errors_total', help: 'Rate limiter failed open' }),
  limited: new Counter({
    name: 'requests_limited_total',
    help: 'Requests refused by a limit',
    labelNames: ['limit'],
  }),
};

export const startDefaultMetrics = () => collectDefaultMetrics({ register });
export { register };
