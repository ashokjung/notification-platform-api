# Run `make` for the list of targets.
# If a host port is taken, override it: make up POSTGRES_PORT=5442 RABBITMQ_PORT=5682 REDIS_PORT=6389
# (also RABBITMQ_UI_PORT, API_PORT and SONAR_PORT).
SHELL := /bin/bash
.DEFAULT_GOAL := help

COMPOSE := docker compose
COMPOSE_TEST := docker compose -f compose.test.yml
COMPOSE_SONAR := docker compose -f compose.sonar.yml
IMAGE ?= notification-platform-api:local
API_PORT ?= 3000
BASE_URL ?= http://localhost:$(API_PORT)
SWAGGER_URL := $(BASE_URL)/api/docs
export API_PORT BASE_URL

.PHONY: help
help: ## Show this list
	@awk -F ':.*## ' '/^[a-z-]+:.*## /{printf "  %-18s %s\n", $$1, $$2}' $(firstword $(MAKEFILE_LIST))

##### Build
.PHONY: install build clean image openapi
install: ## Install dependencies from the lockfile
	npm ci --no-fund

build: ## Compile TypeScript to dist/
	npm run build

clean: ## Remove build output and reports
	rm -rf dist coverage junit.xml .scannerwork

image: ## Build the Docker image
	docker build -t $(IMAGE) .

openapi: build ## Regenerate docs/openapi.json
	npm run openapi

##### Run
.PHONY: start keys token up infra smoke swagger logs ps down
# Only the API needs a known host port. The others get a free one, so this works next to other projects.
start: ## Run everything and open Swagger UI, in one step
	@test -d node_modules || $(MAKE) install
	POSTGRES_PORT=$${POSTGRES_PORT:-0} RABBITMQ_PORT=$${RABBITMQ_PORT:-0} \
	RABBITMQ_UI_PORT=$${RABBITMQ_UI_PORT:-0} REDIS_PORT=$${REDIS_PORT:-0} $(MAKE) up
	@$(MAKE) --no-print-directory swagger
	@echo "Token for Authorize:"
	@$(MAKE) --no-print-directory token

keys: ## Create the local signing key in .dev/
	@npm run -s dev:keys

token: ## Print a development access token (needs make keys)
	@npm run -s dev:token

up: keys ## Build and start the whole stack in Docker
	$(COMPOSE) up -d --build --wait

infra: ## Start only PostgreSQL, RabbitMQ and Redis
	$(COMPOSE) up -d --wait postgres rabbitmq redis

smoke: ## Send test notifications through the running stack
	npm run smoke

swagger: ## Open Swagger UI for the running API
	@curl -fsS -o /dev/null $(SWAGGER_URL) || { echo "No Swagger UI at $(SWAGGER_URL). Run make up first, and check SWAGGER_ENABLED=true." >&2; exit 1; }
	@echo "Swagger UI: $(SWAGGER_URL)"
	@echo "Spec:       $(SWAGGER_URL)-json and $(SWAGGER_URL)-yaml"
	@echo "Click Authorize and paste the output of: make token"
	@if command -v open >/dev/null; then open $(SWAGGER_URL); elif command -v xdg-open >/dev/null; then xdg-open $(SWAGGER_URL); fi

logs: ## Follow the API and worker logs
	$(COMPOSE) logs -f api worker

ps: ## Show the state of the stack
	$(COMPOSE) ps -a

down: ## Stop the stack (data volumes are kept)
	$(COMPOSE) down

##### Develop
.PHONY: env migrate dev-api dev-worker
env: ## Create .env from .env.example if it is missing
	@test -f .env || cp .env.example .env

migrate: env build ## Apply database migrations
	npm run db:migrate

dev-api: env keys build ## Run the API from dist/ and restart on change
	npm run dev:api

dev-worker: env keys build ## Run the worker from dist/ and restart on change
	npm run dev:worker

##### Check
.PHONY: lint format format-check typecheck audit check
lint: ## Run ESLint
	npm run lint

format: ## Format all files with Prettier
	npm run format

format-check: ## Check formatting
	npm run format:check

typecheck: ## Type-check source and tests
	npm run typecheck

audit: ## Check dependencies for known vulnerabilities
	npm audit

check: lint format-check typecheck audit ## Run all static checks (faster with make -j4 check)

##### Test
.PHONY: test test-services test-integration test-all test-down
test: ## Run the unit tests
	npm test

test-services: ## Start the throwaway test services
	$(COMPOSE_TEST) up -d --wait

test-integration: test-services ## Run the integration tests one after another
	npm run test:integration

test-all: test-services ## Run every test in parallel, with coverage
	bash scripts/test-parallel.sh

test-down: ## Stop the test services
	$(COMPOSE_TEST) down

##### SonarQube
.PHONY: sonar sonar-scan sonar-down
sonar: test-all ## Run every test, then analyse with a local SonarQube
	bash scripts/sonar.sh

sonar-scan: ## Analyse again with the existing coverage reports
	bash scripts/sonar.sh

sonar-down: ## Stop SonarQube (its data is kept)
	$(COMPOSE_SONAR) down

.PHONY: ci
ci: ## Static checks, build, every test and SonarQube
	$(MAKE) check
	$(MAKE) build
	$(MAKE) sonar
