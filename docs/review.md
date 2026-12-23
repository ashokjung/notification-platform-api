# Principal engineer review

Review of version 1.0.0 against the brief. Scores and severities are judgements; the evidence is linked so you
can disagree with them.

## Found and fixed during the build

| Severity | Finding                                                                                    | Impact                                | Fix                                           | Regression test                                           |
| -------- | ------------------------------------------------------------------------------------------ | ------------------------------------- | --------------------------------------------- | --------------------------------------------------------- |
| Critical | The dispatcher query could run for 50 s after a burst, because of stale planner statistics | All sending stops, passcodes included | Select first, then update by primary key      | `resilience.spec.ts`: _deep backlog_                      |
| High     | An event with no subscriber counted as unpublished and was retried forever                 | The outbox grows and blocks real work | Only commands must be routable                | `resilience.spec.ts`: _insists that work reaches a queue_ |
| Medium   | Shutdown could hang on a half-dead broker connection                                       | Pods are killed mid-send              | Time limit on broker calls while closing      | Not covered by its own test                               |
| Medium   | Delivery started a new trace                                                               | Incidents are hard to follow          | Trace context is stored with the notification | `events.spec.ts`: _continues the trace_                   |

## Open findings

### 1. A provider timeout can lead to a duplicate message (High, accepted)

**Evidence:** `ambiguous` failures are retried in `delivery.outcomes.ts`. None of the three adapters sends a
provider idempotency key.
**Impact:** someone may receive the same message twice. For passcodes that is harmless; for some messages it
is not.
**Remediation:** add an "at most once" option per notification that turns ambiguous results into FAILED.
**Regression test:** a timeout with that option set makes exactly one provider call.

### 2. Recipients and content are stored unencrypted and kept forever (High)

**Evidence:** `recipient` and `body` are plain columns; `purge()` never deletes notifications.
**Impact:** a database leak exposes personal data and passcodes, and privacy law usually requires a retention
limit.
**Remediation:** agree on a retention period and clear `recipient`, `subject`, `body` and `data` after it.
Consider column encryption with a managed key.
**Regression test:** after the period, the fields are empty and analytics are unchanged.

### 3. Tenant isolation depends on application code (Medium)

**Evidence:** every query filters by tenant and tests cover every endpoint, but the database does not enforce it.
**Impact:** one forgotten filter in future code would leak another tenant's data.
**Remediation:** PostgreSQL row-level security with the tenant set per transaction.
**Regression test:** a query without a filter returns no rows.

### 4. The real provider adapters have not been used with live accounts (Medium)

**Evidence:** SendGrid, Twilio and FCM are tested against a local HTTP server, and Twilio's signature against
the example in its documentation.
**Impact:** a difference from the real service would only appear in production.
**Remediation:** a manual staging check per provider, including one signed webhook, before launch.
**Regression test:** a nightly job that uses the providers' sandbox modes.

### 5. Retries can arrive in waves (Medium)

**Evidence:** retry delays are fixed per queue, so everything that failed together returns together.
**Impact:** a recovering provider gets a burst. Prefetch and the circuit breaker limit it, but each worker has
its own breaker.
**Remediation:** two or three queues per delay with slightly different times, chosen at random.
**Regression test:** 1,000 simultaneous failures spread over more than one delay.

### 6. History tables grow without limit (Medium)

**Evidence:** `status_changes` and `delivery_attempts` gain about five rows per notification.
**Impact:** slower maintenance, and larger backups after tens of millions of notifications.
**Remediation:** partition by month and drop old partitions, together with finding 2.
**Regression test:** the list and delivery endpoints stay within target at 50 million rows.

### 7. RabbitMQ 3.13 is an old release line (Medium)

**Evidence:** `compose.yaml`. Local tests ran on 3.12.
**Impact:** no community security fixes.
**Remediation:** run the integration tests on 4.x, set a delivery limit on the dead-letter queue, then upgrade.
**Regression test:** a CI matrix with both versions.

### 8. Rate limits stop applying when Redis is down (Low, accepted)

**Evidence:** `AdmissionService` fails open.
**Impact:** a tenant can exceed its quota during an outage. The backlog and in-flight caps still protect the
platform.
**Remediation:** the metric `rate_limiter_errors_total` exists; add an alert.
**Regression test:** exists, in `resilience.spec.ts`.

### 9. All analytics for a tenant's channel update one row per day and metric (Low)

**Evidence:** the upsert in `analytics.projector.ts`.
**Impact:** lock contention at very high rates. It delays reporting, not sending.
**Remediation:** aggregate events in memory for a second before writing.
**Regression test:** exact counts after 10,000 events with duplicates.

## Areas asked about

| Area                 | Assessment                                                                              |
| -------------------- | --------------------------------------------------------------------------------------- |
| Event reliability    | Strong. Outbox, confirms, quorum queues, and repair after crashes                       |
| Tenant isolation     | Good in code and tests; no second barrier (finding 3)                                   |
| Provider abstraction | Strong. The failure classification is explicit and shared                               |
| Webhook security     | Strong. Raw-body signatures, time window where the provider signs one, unique event IDs |
| Idempotency          | Strong. Tested with concurrent duplicates at every entry point                          |
| Backpressure         | Strong. Every stage is bounded                                                          |
| Retry storms         | Acceptable. Bounded attempts and one layer of retries; no jitter (finding 5)            |
| Memory               | Good. Batches and windows are capped; no long soak test has been run                    |
| Database             | Good after the dispatcher fix; growth needs a plan (finding 6)                          |
| Observability        | Strong. Logs, traces and metrics share IDs; alerts link to runbooks                     |

## Scores

| Area                 | Score | What would raise it                                    |
| -------------------- | ----- | ------------------------------------------------------ |
| Architecture         | 9     |                                                        |
| Security             | 7     | Findings 2 and 3                                       |
| Reliability          | 8     | Findings 1 and 5; a failover drill with a real cluster |
| Scalability          | 7     | Load tests on real hardware; partitioning              |
| Maintainability      | 9     |                                                        |
| Production readiness | 7     | Findings 2, 4 and 7; a first staging deployment        |

**Recommendation:** ready for staging. Close findings 2 and 4 before sending real customer messages.
