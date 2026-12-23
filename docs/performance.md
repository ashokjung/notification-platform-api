# Performance

## How load is bounded

```
client -> rate, quota, backlog -> PostgreSQL -> in-flight cap -> RabbitMQ -> prefetch -> provider
          429                     holds the backlog              small        concurrency   circuit breaker
```

When providers slow down, workers hold their messages, the in-flight window stays full, the dispatcher stops
admitting, the backlog grows in PostgreSQL, and callers finally get 429. No stage grows without limit.

**Large batches.** A bulk call is capped at 1,000 recipients and 2 MB and is inserted in chunks of 500. Send
a million messages as 1,000 calls, each with its own idempotency key. Nothing loads a whole batch again: the
dispatcher takes up to 200 rows per tenant per tick, and each worker holds only its prefetch window.

**Fairness and priority.** Each tick serves every tenant that has room, so a large backlog cannot delay a
small tenant. Within a tenant, HIGH goes first, then NORMAL, then BULK. That order is strict, so constant HIGH
traffic at a tenant's cap would starve its own BULK traffic.

## Settings that matter

| Setting                             | Default               | Raise it when                                          |
| ----------------------------------- | --------------------- | ------------------------------------------------------ |
| Worker replicas                     | 2                     | `queue_messages_ready` stays high                      |
| `PREFETCH_HIGH`, `_NORMAL`, `_BULK` | 20, 10, 5 per channel | Providers are slow and worker CPU is low               |
| `tenants.max_in_flight`             | 500                   | One tenant needs more throughput                       |
| `DISPATCH_INTERVAL_MS`              | 500                   | _Lower_ it when one tenant needs more than about 400/s |
| `DATABASE_POOL_MAX`                 | 10 per process        | Requests wait for connections and PostgreSQL has room  |

Keep `replicas x DATABASE_POOL_MAX` below PostgreSQL's `max_connections`. With many replicas, put PgBouncer
in between.

**Indexes.** `(tenant_id, status, priority, due_at)` serves the dispatcher, `(tenant_id, created_at, id)` the
list endpoint, `(status, updated_at)` the reconciler and `(published_at, seq)` the outbox.

**Redis caching** covers only what is read on every request and rarely changes: templates and tenant limits
(60 s), and the backlog count (5 s). Template updates clear their entry immediately.

## Load test

`load/notifications.js` runs three scenarios together: steady single requests, bulk calls, and one-time
passcodes whose time to SENT is measured while the bulk job drains.

```bash
k6 run -e TOKEN=$(npm run -s dev:token) -e RATE=100 -e API_P95_MS=300 load/notifications.js
```

Raise the limits for the test tenant first, or the test measures the rate limiter: set
`API_REQUESTS_PER_MINUTE`, `WEBHOOK_REQUESTS_PER_MINUTE` and `TENANT_RATE_PER_MINUTE` to a high value.

Targets are assumptions to replace with your own: API p95 below 300 ms, passcodes sent within 3 s at p95,
fewer than 1% errors, nothing lost and nothing sent twice.

### Measured

These come from one 2-vCPU machine that ran **everything at once**: PostgreSQL, RabbitMQ, Redis, one API, one
worker, mock providers posting receipts back, and k6 itself. CPU was at 100% in the mixed run. Use them to
compare changes, not to plan capacity.

| Run                                                | Result                                             |
| -------------------------------------------------- | -------------------------------------------------- |
| API only, 60 requests/s                            | median 9 ms, p95 146 ms                            |
| API only, 150 requests/s                           | median 23 ms, p95 294 ms                           |
| 50 requests/s, one bulk call of 500, full delivery | API median 497 ms, p95 1.2 s                       |
| 60 requests/s, 5,000 bulk messages, full delivery  | about 84 notifications/s end to end; API p95 4.1 s |
| Passcodes during that last run                     | sent within 1.0 s at p95                           |
| Lost, or attempted twice                           | 0                                                  |

**The 300 ms target was not met in the mixed runs on this machine**, because sending and receipts compete with
the API for two cores. Measure again on your own hardware, with the API and worker on separate nodes, before
you commit to a target.

### What the load test found

The first mixed runs stalled for about a minute. The dispatcher selected and updated rows in one SQL
statement. When statistics said "every row is already delivered" and a burst arrived, PostgreSQL repeated the
selection once for every waiting row: 50 seconds in place of 10 milliseconds. Selecting first and then
updating by primary key leaves only one sensible plan. The test _dispatches quickly from a deep backlog even
when table statistics are out of date_ recreates those conditions and fails on the old query.
