# Notification Platform API

A multi-tenant service that accepts email, SMS and push notifications, sends them through replaceable
providers, and tracks what happened to each one.

- **API**: NestJS 12, TypeScript strict mode, PostgreSQL through Prisma. It never talks to RabbitMQ, so it
  keeps accepting work during a broker outage.
- **Worker**: publishes the outbox, dispatches fairly between tenants, sends, retries and repairs.
- **SENT is not DELIVERED.** SENT means a provider accepted the message. DELIVERED needs a signed receipt.

| Read this                                    | For                                                                       |
| -------------------------------------------- | ------------------------------------------------------------------------- |
| [docs/BUILD-GUIDE.md](docs/BUILD-GUIDE.md)   | Building the project yourself, step by step, with a check after each step |
| [docs/architecture.md](docs/architecture.md) | Requirements, states, events, guarantees and the reasons behind them      |
| [docs/performance.md](docs/performance.md)   | Limits, tuning, load tests and measured results                           |
| [docs/runbooks.md](docs/runbooks.md)         | Deployment, provider onboarding, dead letters, rollback and every alert   |
| [docs/review.md](docs/review.md)             | Principal engineer review: findings, open risks and scores                |

## Run it

You need Docker, Node.js 24.11 or later, and a POSIX shell (on Windows, use WSL).

```bash
npm ci
npm run dev:keys                          # throwaway signing key in .dev/
docker compose up -d --build --wait       # PostgreSQL, RabbitMQ, Redis, migrations, API, worker
npm run smoke                             # five notifications, checked end to end
```

Or use the [Makefile](Makefile): `make start` runs everything, opens Swagger UI and prints a token. It picks free
host ports for PostgreSQL, RabbitMQ and Redis; `make ps` shows them. Run `make` to list every target.

`make up` uses the default ports instead. If one is already taken, override it, for example
`make up POSTGRES_PORT=5442 RABBITMQ_PORT=5682 REDIS_PORT=6389` (also `RABBITMQ_UI_PORT` and `API_PORT`).

- API documentation (Swagger UI): `make swagger`, or http://localhost:3000/api/docs. Click **Authorize** and paste
  the output of `make token`.
- RabbitMQ: http://localhost:15672 (app / app)
- Dashboards: `OTEL_ENDPOINT=http://jaeger:4318 docker compose --profile observability up -d --build`, then
  Grafana on port 3002, Prometheus on 9090 and Jaeger on 16686

Send one yourself:

```bash
TOKEN=$(npm run -s dev:token)             # or: npm run -s dev:token -- other-tenant viewer
curl -i localhost:3000/api/v1/notifications \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -H 'Idempotency-Key: demo-1' \
  -d '{"channel":"EMAIL","recipient":"asha@example.com","subject":"Hi","body":"<p>Hello</p>"}'
curl localhost:3000/api/v1/delivery/<id> -H "Authorization: Bearer $TOKEN"
```

The mock providers choose an outcome from the recipient:

| Email or push token contains | Phone number ends in | Result                                                 |
| ---------------------------- | -------------------- | ------------------------------------------------------ |
| `permanent`                  | `0001`               | Refused, never retried                                 |
| `transient`                  | `0002`               | Retried until attempts run out                         |
| `timeout`                    | `0003`               | No answer: retried, without falling back               |
| `bounce`                     | `0004`               | Sent, then a receipt reports failure                   |
| `primary-down`               | `0005`               | First provider fails; the backup sends it (email only) |

## Work on the code

```bash
cp .env.example .env
docker compose up -d --wait postgres rabbitmq redis
npm run build && npm run db:migrate
npm run build:watch        # terminal 1
npm run dev:api            # terminal 2
npm run dev:worker         # terminal 3
```

## Test

```bash
npm test                                                  # unit tests, no services needed
docker compose -f compose.test.yml up -d --wait           # throwaway services on their own ports
npm run test:integration
npm run test:all                                          # everything, with coverage
npm run lint && npm run format:check && npm run typecheck
```

`make test-all` runs the same tests in parallel, each integration suite with its own database, vhost and Redis
database. `make sonar` does that and then analyses the project with a local SonarQube at http://localhost:9000
(set `SONAR_PORT` to change it). The login is `admin`; the password is generated into `.dev/sonar-password`.

## API

| Endpoint                                     | Role                   | Notes                                                        |
| -------------------------------------------- | ---------------------- | ------------------------------------------------------------ |
| `POST /api/v1/notifications`                 | sender                 | 202. Needs `Idempotency-Key`                                 |
| `POST /api/v1/notifications/bulk`            | sender                 | Up to 1,000 recipients, all or nothing                       |
| `GET /api/v1/notifications`, `/{id}`         | viewer                 | Cursor pagination; filter by status, channel, batch and time |
| `POST /api/v1/notifications/{id}/send`       | sender                 | Release a held or scheduled one, or resend a failed one      |
| `POST /api/v1/notifications/{id}/cancel`     | sender                 | Until a worker picks it up                                   |
| `POST`, `GET /api/v1/templates`, `PUT /{id}` | template_admin, viewer | Optimistic locking through `version`                         |
| `GET /api/v1/delivery/{id}`                  | viewer                 | Attempts and timeline for a notification ID                  |
| `POST /api/v1/webhooks?provider=`            | signature              | Provider receipts                                            |
| `GET /api/v1/analytics`                      | viewer                 | Daily counts per channel                                     |

`admin` includes every role. The tenant always comes from the token. Errors use `application/problem+json`
with a stable `code`. The full contract is [docs/openapi.json](docs/openapi.json); regenerate it with
`npm run build && npm run openapi`.

## CI

[`CI.yml`](.github/workflows/CI.yml) uses
[ashokjung/github-actions-platform](https://github.com/ashokjung/github-actions-platform):

```
quality      nodejs-ci.yml     lint, format, types, unit tests, build, Gitleaks, Semgrep, Trivy, CodeQL, SBOM
integration  this repository   all tests with real services, 80% coverage gate, OpenAPI check
image        docker-build.yml  build -> Trivy scan -> push to Docker Hub -> SBOM and provenance
```

To publish this folder as a new repository:

```bash
git init -b main && git add -A && git commit -m "Notification platform"
gh repo create ashokjung/notification-platform-api --public --source . --push
gh secret set DOCKERHUB_USERNAME && gh secret set DOCKERHUB_TOKEN
```

Add the repository secrets `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN`. Without them, pull requests still
build and scan, but the `image` job fails on `main`. To use GHCR instead, set `registry: ghcr`; no secrets
are needed.

## Kubernetes

Local cluster with [kind](https://kind.sigs.k8s.io) and Helm:

```bash
docker build -t notification-platform-api:local . && npm run dev:keys
kind create cluster && kind load docker-image notification-platform-api:local
kubectl apply -f deploy/k8s/local-dependencies.yaml
kubectl create configmap dev-jwks --from-file=jwks.json=.dev/jwks.json
kubectl wait --for=condition=available deployment/postgres deployment/rabbitmq deployment/redis --timeout=180s
helm install notification-platform deploy/helm/notification-platform \
  -f deploy/helm/notification-platform/values-local.yaml --wait
kubectl port-forward service/notification-platform-api 3000:80 &
npm run smoke
```

To see the plain manifests, run `helm template` with the same arguments. For a real cluster, see
[docs/runbooks.md](docs/runbooks.md#deploy).
