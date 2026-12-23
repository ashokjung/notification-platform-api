# Build guide

How to build this project yourself in 14 steps. Each step says what to write, which decision matters most,
and how to prove it works before you go on. The finished code is in this repository, so you can compare as
you go or copy one step at a time.

A good rhythm is one commit, or one pull request, per step.

| Steps      | Brief                                                     |
| ---------- | --------------------------------------------------------- |
| 1 to 3     | Prompts 1 and 2: domain, architecture, foundations        |
| 4 to 6     | Prompts 3 and 7: security and the REST API                |
| 7 to 10    | Prompts 4, 5 and 6: events, providers, delivery, webhooks |
| 11 to 14   | Prompts 6, 7 and 8: tests, load, Docker, CI, Kubernetes   |
| Afterwards | Prompt 9: [review.md](review.md)                          |

## Before you start

Install Node.js 24.11 or later, Docker, Git and, for the last step, Helm and kind. Read
[architecture.md](architecture.md) first; ten minutes there saves hours later.

---

## Step 1. Scaffold the project

**Write:** `package.json`, `tsconfig.json`, `tsconfig.build.json`, `eslint.config.mjs`, `.prettierrc.json`,
`jest.config.js`, `.gitignore`.

```bash
mkdir notification-platform-api && cd notification-platform-api && git init -b main && npm init -y
npm i @nestjs/common @nestjs/core @nestjs/platform-express @nestjs/swagger reflect-metadata rxjs \
  class-validator class-transformer @prisma/client@7 @prisma/adapter-pg@7 pg amqplib ioredis jose opossum \
  pino @prometheus-io/client helmet zod @opentelemetry/api @opentelemetry/sdk-node \
  @opentelemetry/auto-instrumentations-node @opentelemetry/exporter-trace-otlp-http
npm i -D prisma@7 typescript@~6.0 @types/node@24 @types/express @types/pg @types/opossum @types/supertest \
  @types/jest @nestjs/testing jest ts-jest jest-junit supertest eslint @eslint/js globals typescript-eslint prettier
```

**Decide:** turn on every strict option now, including `noUncheckedIndexedAccess`. It is painful to add
later. Also enable the `no-floating-promises` lint rule, because a forgotten `await` in a queue consumer
loses errors silently.

**Watch out for:**

- NestJS 12 is published as ES modules. Jest loads it only with `node --experimental-vm-modules`, which is
  why the test scripts start Jest that way.
- TypeScript stays on 6.0 because `ts-jest` and `typescript-eslint` do not support 7 yet.
- Prisma stays on 7. Version 8 is a different product with a different API.

**Check:** `npx tsc --noEmit && npx eslint .`

## Step 2. Model the domain

**Write:** `prisma/schema.prisma`, `prisma.config.ts`, the first migration, `src/cli/migrate.ts`,
`src/notifications/lifecycle.ts`.

**Decide:** the states, before any endpoint. The rule everything rests on is that ACCEPTED, QUEUED, SENT and
DELIVERED are four different promises. `lifecycle.ts` lists the allowed moves, and `transition()` is the only
function that performs one. It is a single `UPDATE ... WHERE status IN (allowed sources)`, so two workers can
never both win.

```bash
docker compose up -d --wait postgres rabbitmq redis
cp .env.example .env
npx prisma generate
npm run db:new-migration -- --name init   # creates the SQL; read it before applying
npm run build && npm run db:migrate
```

`migrate.ts` applies the same files and uses Prisma's own bookkeeping table, so the production image does
not need the Prisma CLI.

**Check:** run `npm run db:migrate` twice. The second run prints `Database is up to date`.

## Step 3. Lay the foundations

**Write:** `src/config/config.ts`, everything in `src/common/` and `src/infra/`.

| File                             | Job                                                                     |
| -------------------------------- | ----------------------------------------------------------------------- |
| `config.ts`                      | Validates all settings at start-up and refuses unsafe production values |
| `errors.ts`, `problem.filter.ts` | One error shape for every endpoint                                      |
| `request-context.ts`             | Correlation ID, carried by `AsyncLocalStorage`                          |
| `logger.ts`, `pii.ts`            | JSON logs with recipients masked                                        |
| `pagination.ts`                  | Cursor pagination                                                       |
| `interval.ts`                    | A background loop that never overlaps itself and drains on stop         |

**Decide:** fail at start-up, never at the first request. Error messages name the variable and never print
its value.

**Check:** `npm test -- core`

## Step 4. Secure it before adding features

**Write:** `src/security/`.

**Decide:** deny by default. `AuthGuard` is global. A route without `@Roles()` answers 403 and a route
without a token answers 401, so forgetting a decorator closes a door and never opens one. The tenant is read
from the verified token only. If the identity provider is unreachable the answer is 503, because the caller
did nothing wrong.

**Check:** `npm test -- core -t "TokenVerifier|roles"`

## Step 5. Templates

**Write:** `src/templates/`.

**Decide:** substitution only, with no expressions, so a template can never run code. Values are HTML-escaped
in email bodies, and line breaks are removed from subjects to prevent header injection. Updates need the
`version` the caller read; otherwise two editors silently overwrite each other.

**Check:** `npm test -- core -t templates`

## Step 6. The notifications API

**Write:** the rest of `src/notifications/` except the dispatcher, then `src/bootstrap.ts`,
`src/app.module.ts`, `src/main.ts` and `src/messaging/{events,outbox}.ts`.

A request goes through these in order:

1. **DTO validation.** Unknown fields are refused, because they are usually typos.
2. **Idempotency replay.** A repeat returns the first response and uses no quota.
3. **Rendering.** Content is stored rendered, so editing a template never changes accepted messages.
4. **Admission.** Backlog, per-minute rate and daily quota. A bulk call costs its size.
5. **One transaction** writes the idempotency key, the notification, its history and the
   `NotificationRequested` event.

**Decide:** answer 202, not 201. The platform has promised to process the message, not that it was sent.

**Check:**

```bash
docker compose -f compose.test.yml up -d --wait
npm run test:integration -- api
```

The most valuable test here fires 12 identical requests at once and expects exactly one notification.

## Step 7. Messaging

**Write:** `src/messaging/{topology,rabbit.service,outbox.relay}.ts`.

**Decide:**

- **Outbox.** Writing to PostgreSQL and publishing to RabbitMQ cannot be made atomic. So write the event to
  a table in the same transaction and publish it afterwards, marking it only after the broker confirms.
- **One retry queue per delay.** With a single queue, a 30-minute message at the head blocks a 10-second one
  behind it.
- **Poison and failure are different.** A message that can never work goes to the dead-letter queue at once.
  A message that failed because the database was down goes back to its queue after a pause.

**Check:** `npm test -- events`

## Step 8. Providers

**Write:** `src/channels/`. Start with `provider.ts`, then the mock, then the router, then real providers.

**Decide:** how failures are classified. This matters more than anything else in the adapters.

| Kind        | Meaning                                 | Retry | Try the next provider                  |
| ----------- | --------------------------------------- | ----- | -------------------------------------- |
| `transient` | Definitely not accepted                 | Yes   | Yes                                    |
| `permanent` | Never will be accepted                  | No    | No                                     |
| `ambiguous` | No answer, so it may have been accepted | Yes   | **No**, or the person may get it twice |

Do not retry inside the adapter. The queues already do that, and doing both multiplies the load on a
provider that is struggling.

**Check:** `npm test -- providers channel-router`. One shared contract test runs against every adapter; add
yours to that list.

## Step 9. Delivery

**Write:** `src/notifications/dispatcher.service.ts`, `src/delivery/`, `src/worker.module.ts`,
`src/worker.ts`.

**Decide:** how duplicates are stopped. A queue message authorises _attempt N_, and the worker claims it only
if the row is at attempt N-1. Any further copy finds N and does nothing. The same number stops a slow worker
from overwriting the result of the one that replaced it.

Then add the dispatcher (fairness and scheduling), the retry policy, and last the reconciler, which repairs
whatever a crash leaves behind.

**Check:** `npm run test:integration -- pipeline resilience`

## Step 10. Webhooks and analytics

**Write:** `src/webhooks/`, `src/analytics/`.

**Decide:**

- Verify the signature over the **raw bytes** before parsing anything. That is why `main.ts` sets
  `rawBody: true`.
- Store the receipt, then apply it. A receipt can arrive before the send that caused it has been committed.
- Never take the tenant from a webhook. Look it up through your own attempt record.
- Analytics records the event ID and increments the counter in one SQL statement, so a repeated event counts
  once.

**Check:** `npm run test:integration -- pipeline -t "webhooks|analytics"`

## Step 11. Observe it

**Write:** `src/common/metrics.ts`, `src/tracing.ts`, `src/health/`, `src/shutdown.ts`,
`deploy/observability/`, and the alerts and dashboard in the Helm chart's `files/` folder.

**Decide:** liveness never checks dependencies, because restarting pods does not repair a database. Metric
labels never include a tenant or notification ID, because each new value creates a new time series.

**Check:**

```bash
OTEL_ENDPOINT=http://jaeger:4318 docker compose --profile observability up -d --build
npm run smoke
```

In Jaeger, one trace should run from the HTTP request through the worker to the receipt.

## Step 12. Test the whole thing under load

```bash
npm run test:all            # fails in CI below 80% line coverage
k6 run -e TOKEN=$(npm run -s dev:token) load/notifications.js
```

Do not skip the load test. In this project it exposed a dispatcher query that took 50 seconds under a burst,
although every functional test passed. See [performance.md](performance.md).

## Step 13. Containers and CI

**Write:** `Dockerfile`, `.dockerignore`, `compose.yaml`, `compose.test.yml`, `.github/`.

1. Check the image locally: `docker compose up -d --build --wait && npm run smoke`
2. On Docker Hub, create a personal access token with **Read & Write** permission.
3. Create the repository and its secrets:

   ```bash
   gh repo create ashokjung/notification-platform-api --public --source . --push
   gh secret set DOCKERHUB_USERNAME
   gh secret set DOCKERHUB_TOKEN
   ```

   The first run starts before the secrets exist, so its `image` job fails. Re-run it once they are set.

4. Open a pull request. CI runs the checks and pushes `pr-<number>`. After the merge it pushes `main`,
   `latest` and `sha-<commit>`.
5. Protect `main`: require the CI jobs to pass before merging.

**Decide:** the integration tests are a job in this repository and not part of `nodejs-ci.yml`, because a
reusable workflow cannot be given service containers. The job still uses the platform's
`setup-node-project`, `test-report` and `coverage-gate` actions.

If a scan reports a vulnerability with no fix, record it in `.trivyignore` with a reason and a review date.

## Step 14. Kubernetes

**Write:** `deploy/helm/notification-platform/`, `deploy/k8s/local-dependencies.yaml`.

Follow _Kubernetes_ in the [README](../README.md#kubernetes) for a local cluster, then _Deploy_ in
[runbooks.md](runbooks.md#deploy) for a real one.

**Decide:** migrations run before the new pods start, while the old version is still serving. So every
migration must work with the previous release: add a column in one release, and remove the old one in the next.

---

## Definition of done

| Requirement                                                  | Where it is proven                                                             |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| Providers can be swapped without changing business workflows | `channel-router.spec.ts`; the contract tests in `providers.spec.ts`            |
| Accepted, queued, sent, delivered and failed are distinct    | `pipeline.spec.ts`, _states_                                                   |
| Duplicate requests and events are safe                       | `api.spec.ts`, _idempotency_; `pipeline.spec.ts`, _duplicates_                 |
| Queue throughput is bounded and observable                   | `resilience.spec.ts`, _fairness_; `queue_messages_ready`, `consumer_in_flight` |
| Webhooks are authenticated and replay-safe                   | `pipeline.spec.ts`, _webhooks_; `providers.spec.ts`                            |
| Security and integration tests pass                          | `npm run test:all`                                                             |
| Deployment instructions are reproducible                     | README, steps 13 and 14                                                        |
