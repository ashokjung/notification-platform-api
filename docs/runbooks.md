# Runbooks

## Deploy

1. Create the secret once per environment, preferably synchronised from a vault with External Secrets:

   ```bash
   kubectl create namespace notification-platform
   kubectl -n notification-platform create secret generic notification-platform \
     --from-literal=DATABASE_URL=... --from-literal=RABBITMQ_URL=amqps://... --from-literal=REDIS_URL=rediss://... \
     --from-literal=SENDGRID_API_KEY=... --from-literal=SENDGRID_FROM=... --from-literal=SENDGRID_WEBHOOK_PUBLIC_KEY=... \
     --from-literal=TWILIO_ACCOUNT_SID=... --from-literal=TWILIO_AUTH_TOKEN=... --from-literal=TWILIO_FROM=... \
     --from-literal=TWILIO_STATUS_CALLBACK_URL='https://notifications.example.com/api/v1/webhooks?provider=twilio' \
     --from-literal=FCM_PROJECT_ID=... --from-literal=FCM_CLIENT_EMAIL=... --from-file=FCM_PRIVATE_KEY=fcm.pem
   ```

   Typed values end up in your shell history; `--from-env-file` avoids that.

2. Commit `deploy/helm/notification-platform/values-staging.yaml` with at least `config.JWT_ISSUER`,
   `config.JWT_JWKS_URI` and the ingress host.
3. Your identity provider must issue tokens with a `tenant_id` claim and a `roles` array. Other claim names can
   be set with `JWT_TENANT_CLAIM` and `JWT_ROLES_CLAIM`; both read top-level claims only.
4. Run the **Deploy** workflow with the digest from the CI summary. It refuses mutable tags.
5. Afterwards check that `/health/ready` answers 200, `outbox_oldest_age_seconds` is near zero, and a test
   notification reaches DELIVERED.

## Roll back

Run **Deploy** with action _rollback_, or `helm rollback notification-platform -n notification-platform`.

This restores the pods, not the database. It is safe as long as each migration works with the previous
release. Never edit a migration that has been applied: the runner refuses to start, by design.

## Add a provider

1. Write an adapter in `src/channels/providers/` that implements `ChannelProvider`. Add `ReceiptSource` if the
   provider sends receipts, and verify their signature before parsing.
2. Classify failures carefully. When in doubt, use `ambiguous`.
3. Add one line to `FACTORIES` in `provider.registry.ts`, and its settings to `config.ts`, including `need()`.
4. Add it to the contract tests in `providers.spec.ts`.
5. Configure it as a fallback first, for example `EMAIL_PROVIDERS=sendgrid,newone`. Watch
   `provider_request_duration_seconds`, then put it first.
6. Register `https://<host>/api/v1/webhooks?provider=<name>` with the provider.

For Twilio, `TWILIO_STATUS_CALLBACK_URL` must match the public URL exactly, because it is part of the signature.

## Queue operations

| Need                 | How                                                                                |
| -------------------- | ---------------------------------------------------------------------------------- |
| Look at queues       | `queue_messages_ready`, or the RabbitMQ management UI                              |
| Pause all sending    | Scale the worker to 0. The API keeps accepting                                     |
| Slow one tenant down | `UPDATE tenants SET max_in_flight = 10 WHERE id = '...'`                           |
| Change retry delays  | Edit `RETRY_DELAYS_MS`. New queues are created; delete an old one once it is empty |

Do not purge a work queue. If it happens, the reconciler re-emits the messages after `STALE_MESSAGE_MS`
(15 minutes by default).

Changing an existing queue's arguments needs a new queue name, or the queue has to be deleted first. RabbitMQ
refuses to redeclare a queue with different arguments.

**RabbitMQ version.** The stack uses 3.13. Before moving to 4.x, run the integration tests against it. Version
4 also gives quorum queues a default delivery limit of 20, which would apply to the dead-letter queue.

## Dead letters

```bash
kubectl -n notification-platform exec deploy/notification-platform-worker -- node dist/cli/dlq.js --limit=50
kubectl -n notification-platform exec deploy/notification-platform-worker -- node dist/cli/dlq.js --limit=50 --replay
```

The first command only lists messages. Fix the cause before replaying, or they come straight back. Each
message returns only to the queue that rejected it. Replaying is safe: anything already processed is ignored.

## Incidents

1. **Assess.** Are notifications being accepted? Are they being sent? Check `http_request_duration_seconds` and
   `notification_transitions_total`.
2. **Contain.** Roll back a bad release, move a failing provider to the end of its list, or scale the worker
   to 0.
3. **Communicate** in the terms of the state table: "accepted but delayed" is very different from "lost".
4. **Trace one example.** Take the `X-Correlation-ID` from the caller, search the logs for it, and open its
   `traceId` in Jaeger.
5. **Recover.** The backlog drains by itself. Resend failures with `POST /notifications/{id}/send`.
6. **Follow up** with a test that would have caught it.

### OutboxStuck

Events are committed but not published. Check that RabbitMQ is reachable and has no memory or disk alarm, then
the worker logs. `Unroutable event` means the topology is incomplete; restarting a worker recreates it. No
notifications are lost while this lasts.

### DeadLetters

List them as above. `reason=rejected` means an unreadable or unsupported message, often during a deployment
with mixed versions. `reason=delivery_limit` means the handler failed ten times; look for the error in the logs.

### ProviderCircuitOpen

At least half of the recent calls failed. Check the provider's status page and look at the `outcome` label.
`PROVIDER_AUTH` in the logs means our credentials were refused, so rotate them. The circuit tests the provider
again every 30 seconds and closes by itself.

### HighFailureRate

Group recent failures by cause:

```sql
SELECT channel, last_error_code, count(*) FROM notifications
WHERE status = 'FAILED' AND updated_at > now() - interval '1 hour' GROUP BY 1, 2 ORDER BY 3 DESC;
```

Many `INVALID_RECIPIENT`, `HTTP_400` or `UNREGISTERED_DEVICE` errors point to a caller's data. Contact that
tenant.

### BacklogGrowing

Work arrives faster than it leaves. If worker CPU is high, add replicas. If it is low, providers are slow:
raise the prefetch settings. If only one tenant is waiting, it is at its `max_in_flight`, which is the limit
working as intended.

### ApiErrors

Check PostgreSQL first, because every request needs it. `AUTH_UNAVAILABLE` means the identity provider's keys
could not be loaded.

### WebhooksRejected

Usually a rotated signing key or a changed public URL. Compare them with the provider's settings. If those are
right, someone may be probing the endpoint; the requests are refused and change nothing. Notifications stay at
SENT until receipts verify again.
