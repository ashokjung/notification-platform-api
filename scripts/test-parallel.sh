#!/usr/bin/env bash
# Runs the unit tests and every integration suite at the same time. Needs compose.test.yml to be up.
# Suites truncate tables and purge queues, so each gets its own database, RabbitMQ vhost and Redis database.
# Coverage goes to coverage/<suite>/lcov.info; SonarQube merges the files.
set -euo pipefail
cd "$(dirname "$0")/.."
compose() { docker compose -f compose.test.yml exec -T "$@"; }
jest=(node --experimental-vm-modules --disable-warning=ExperimentalWarning node_modules/jest/bin/jest.js
  --reporters=default --coverage)

run_unit() {
  "${jest[@]}" --selectProjects unit --coverageDirectory=coverage/unit
}

run_integration() {
  local suite="$1" redis_db="$2" exists
  local name="test_${suite//-/_}"
  local database="notifications_$name"
  exists="$(compose postgres psql -U app -d notifications_test -tAc \
    "SELECT 1 FROM pg_database WHERE datname = '$database'")"
  [[ "$exists" == 1 ]] || compose postgres createdb -U app "$database"
  compose rabbitmq rabbitmqctl -q add_vhost "$name"
  compose rabbitmq rabbitmqctl -q set_permissions -p "$name" app '.*' '.*' '.*'

  TEST_DATABASE_URL="postgresql://app:app@localhost:55432/$database" \
    TEST_RABBITMQ_URL="amqp://app:app@localhost:55672/$name" \
    TEST_REDIS_URL="redis://localhost:56379/$redis_db" \
    "${jest[@]}" --selectProjects integration --runInBand --coverageDirectory="coverage/$suite" \
    "test/integration/$suite.spec.ts"
}

mkdir -p coverage
names=(unit)
run_unit >coverage/unit.log 2>&1 &
pids=("$!")

redis_db=2 # 1 belongs to `npm run test:integration`
for spec in test/integration/*.spec.ts; do
  suite="$(basename "$spec" .spec.ts)"
  run_integration "$suite" "$redis_db" >"coverage/$suite.log" 2>&1 &
  pids+=("$!")
  names+=("$suite")
  redis_db=$((redis_db + 1))
done

result=0
for i in "${!pids[@]}"; do
  if wait "${pids[$i]}"; then
    echo "ok   ${names[$i]}: $(grep '^Tests:' "coverage/${names[$i]}.log")"
  else
    result=1
    echo "FAIL ${names[$i]}" >&2
    cat "coverage/${names[$i]}.log" >&2
  fi
done
exit "$result"
