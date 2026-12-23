# Architecture

## Requirements

**Functional.** Send email, SMS and push notifications: one or many, now or later, from a template or ad-hoc
content. Hold, cancel and resend. Track every attempt. Accept provider receipts. Report daily counts.

**Non-functional**

| Quality      | Requirement                                        | How it is met                                   |
| ------------ | -------------------------------------------------- | ----------------------------------------------- |
| Durability   | An accepted notification is never lost             | One PostgreSQL transaction; outbox              |
| Availability | Keep accepting while RabbitMQ or Redis is down     | The API needs only PostgreSQL                   |
| Isolation    | One tenant can neither see nor starve another      | Tenant from the token; in-flight cap per tenant |
| Bounded load | Queues and concurrency have limits                 | Backlog, in-flight and prefetch limits          |
| Privacy      | No recipient or content in events, logs or metrics | Events carry IDs; masking in `pii.ts`           |

**Out of scope:** user preferences and unsubscribe lists, attachments, and an admin UI. Add an unsubscribe
check before sending marketing messages; many countries require one.

## Overview

```mermaid
flowchart LR
  client[Client] -->|JWT, Idempotency-Key| api[API]
  api -->|row + event, one transaction| pg[(PostgreSQL)]
  api -.->|limits, cache| redis[(Redis)]
  subgraph worker [Worker]
    dispatcher[Dispatcher]
    relay[Outbox relay]
    processor[Delivery processor]
    analytics[Analytics projector]
    reconciler[Reconciler]
  end
  pg --> dispatcher --> pg
  pg --> relay -->|confirmed publish| mq{{RabbitMQ}}
  mq --> processor --> router[Channel router] --> provider[Provider]
  mq --> analytics --> pg
  processor --> pg
  reconciler --> pg
  provider -->|signed receipt| api
```

One codebase and one image run as two processes. They scale separately, and a burst of sending cannot slow
down the API's event loop.

### Modules

| Module        | Owns                                                        | Depends on                        |
| ------------- | ----------------------------------------------------------- | --------------------------------- |
| Notifications | Accepting, listing, send and cancel, lifecycle, dispatching | Templates                         |
| Templates     | Storage, rendering, cache                                   |                                   |
| Channels      | Provider interface, adapters, routing, circuit breakers     |                                   |
| Delivery      | Sending, retries, receipts, repair, delivery endpoint       | Channels, Notifications lifecycle |
| Webhooks      | Authenticating provider requests                            | Channels, Delivery                |
| Analytics     | Event projection and reporting                              |                                   |
| Security      | Tokens, roles, request limits                               |                                   |
| Health        | Probes and metrics                                          |                                   |

Inside a module, `*.controller.ts` handles HTTP, `*.service.ts` handles use cases, and files such as
`lifecycle.ts`, `retry-policy.ts` and `render.ts` hold rules. Services use Prisma directly: a repository
layer would only repeat its API, and the integration tests use a real database anyway.

## States

```mermaid
stateDiagram-v2
  [*] --> ACCEPTED: 202
  [*] --> SCHEDULED: 202 with scheduledAt
  ACCEPTED --> QUEUED: dispatcher
  SCHEDULED --> QUEUED: due
  QUEUED --> PROCESSING: worker claims attempt N
  PROCESSING --> SENT: provider accepted
  PROCESSING --> RETRY_SCHEDULED: may work later
  RETRY_SCHEDULED --> PROCESSING: attempt N+1
  PROCESSING --> FAILED: permanent, exhausted or expired
  SENT --> DELIVERED: verified receipt
  SENT --> FAILED: verified bounce
  FAILED --> ACCEPTED: explicit resend
  ACCEPTED --> CANCELLED
  SCHEDULED --> CANCELLED
  QUEUED --> CANCELLED
  RETRY_SCHEDULED --> CANCELLED
```

| State                               | What you may tell a user                                   |
| ----------------------------------- | ---------------------------------------------------------- |
| ACCEPTED, SCHEDULED                 | We have it and will process it                             |
| QUEUED, PROCESSING, RETRY_SCHEDULED | It is on its way                                           |
| SENT                                | The provider took it. We do not know whether it arrived    |
| DELIVERED                           | The provider confirmed delivery                            |
| FAILED                              | It will not be retried automatically; `errorCode` says why |

FCM never reports delivery, so push notifications end at SENT. The platform does not pretend otherwise.

## Delivery guarantees

**At least once, from acceptance to provider.** Exactly once is impossible, because a provider can accept a
message and lose the connection before answering. The design keeps duplicates down to that one case.

| Duplicate source                     | What stops it                                                       |
| ------------------------------------ | ------------------------------------------------------------------- |
| Client retries a request             | `Idempotency-Key`, claimed in the same transaction as the insert    |
| Outbox publishes twice after a crash | The attempt number, see below                                       |
| RabbitMQ redelivers                  | The attempt number                                                  |
| Provider repeats a webhook           | Unique key on provider and event ID                                 |
| Event counted twice in analytics     | `processed_events`, written in the same statement as the counter    |
| Provider timed out                   | **Not preventable.** Retried on the same provider, never on another |

**The attempt number is a fencing token.** A work message says "run attempt N". The worker executes
`UPDATE ... SET attempts = N WHERE attempts = N-1 AND status IN (...)`. Only one copy can succeed. The final
write has the same condition, so a worker that stalled past its lease cannot overwrite newer state.

**Ordering.** None is promised between notifications. For one notification, the conditional updates make late
or out-of-order messages harmless. Analytics only adds numbers, so order does not matter there.

## Events

Contracts are in `src/messaging/events.ts` and checked when publishing and when consuming.

| Event                         | Published when                        | Routing key                                   |
| ----------------------------- | ------------------------------------- | --------------------------------------------- |
| NotificationRequested         | Accepted                              | `notification.requested.<channel>.<priority>` |
| NotificationQueued            | Dispatched. **A command to send**     | `notification.queued.<channel>.<priority>`    |
| NotificationProcessingStarted | A worker claimed it                   | `notification.processing-started.…`           |
| NotificationSent              | A provider accepted it                | `notification.sent.…`                         |
| NotificationDelivered         | A receipt confirmed it                | `notification.delivered.…`                    |
| NotificationFailed            | Terminal failure                      | `notification.failed.…`                       |
| NotificationRetryScheduled    | **A command to retry**, after a delay | `notification.retry-scheduled.….<delay ms>`   |
| NotificationCancelled         | Cancelled                             | `notification.cancelled.…`                    |

NotificationSent and NotificationCancelled are additions to the brief. Without the first, consumers could not
tell sent from delivered.

**Versioning.** Adding an optional field keeps the version. Any other change gets a new version, published
alongside the old one until every consumer has moved. Unknown versions go to the dead-letter queue, where
they can be replayed after an upgrade.

### Topology

```mermaid
flowchart LR
  relay[Outbox relay] --> ev{{notifications.events}}
  ev -->|queued.email.high| work[work.email.high ... nine queues]
  ev -->|retry-scheduled.#.10000| r1[retry.10000 ... one queue per delay]
  r1 -->|TTL expires| wx{{notifications.work}} --> work
  ev -->|six counted events| an[analytics]
  work -->|rejected| dlx{{notifications.dlx}} --> dlq[dlq]
  an -->|rejected| dlx
```

All queues are durable quorum queues, and dead-lettering waits for the target queue's confirmation. Commands
are published as _mandatory_: if no queue would receive one, it stays in the outbox and raises an alert. Other
events may have no subscriber, which is normal.

| Consumer sees                             | It does                                                    |
| ----------------------------------------- | ---------------------------------------------------------- |
| Unreadable, wrong version or wrong queue  | Reject to the dead-letter queue at once                    |
| A duplicate or outdated attempt           | Acknowledge and count it                                   |
| A provider failure                        | Record it, schedule a retry event, acknowledge             |
| An unexpected error, usually the database | Pause up to 15 s, requeue; dead-letter after 10 deliveries |

## Failure scenarios

| Failure                    | Behaviour                                                                | Test                     |
| -------------------------- | ------------------------------------------------------------------------ | ------------------------ |
| RabbitMQ down              | The API accepts; the outbox grows; sending resumes on reconnect          | `resilience.spec.ts`     |
| Redis down                 | Rate limits stop applying (fail open); backlog and in-flight caps remain | `resilience.spec.ts`     |
| PostgreSQL down            | API readiness fails; workers pause and requeue                           | requeue test             |
| Worker killed mid-send     | The lease expires, the attempt is marked UNKNOWN, then retried           | `resilience.spec.ts`     |
| Provider down              | Fallback provider, else delayed retries; the circuit opens               | `channel-router.spec.ts` |
| Receipt before our commit  | Stored, then applied by the worker or the reconciler                     | `resilience.spec.ts`     |
| Message lost by the broker | Re-emitted after `STALE_MESSAGE_MS`                                      | `resilience.spec.ts`     |

## Tenants and limits

| Limit                       | Setting                   | Default   | Enforced by     |
| --------------------------- | ------------------------- | --------- | --------------- |
| Notifications per minute    | `tenants.rate_per_minute` | 6,000     | Redis, 429      |
| Notifications per day (UTC) | `tenants.daily_quota`     | 1,000,000 | Redis, 429      |
| Waiting notifications       | `TENANT_MAX_BACKLOG`      | 200,000   | PostgreSQL, 429 |
| In the broker or sending    | `tenants.max_in_flight`   | 500       | Dispatcher      |
| HTTP requests per minute    | `API_REQUESTS_PER_MINUTE` | 3,000     | Redis, 429      |

Per-tenant values are read from the `tenants` table and cached for a minute.

## Decisions worth knowing

| Decision                                        | Alternative                 | Why                                                               |
| ----------------------------------------------- | --------------------------- | ----------------------------------------------------------------- |
| Backlog in PostgreSQL, small window in RabbitMQ | Publish everything at once  | Fairness and scheduling need reordering, which queues cannot do   |
| Queues per priority                             | RabbitMQ message priorities | Separate concurrency; quorum queues before 4.0 have no priorities |
| Own migration runner in production              | `prisma migrate deploy`     | No CLI or engine binary in the image; same files and same table   |
| Rate limiter fails open                         | Fail closed                 | A Redis outage should not stop one-time passcodes                 |
| Mock providers refused in production            | A flag                      | A silent mock in production loses every message                   |
