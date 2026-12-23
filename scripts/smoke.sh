#!/usr/bin/env bash
# Sends one notification per channel through a running stack and waits for DELIVERED.
set -euo pipefail
base="${BASE_URL:-http://localhost:3000}"
token="${TOKEN:-$(node scripts/dev-token.mjs)}"
field() { node -pe "JSON.parse(require('fs').readFileSync(0, 'utf8')).$1"; }

send() {
  curl -fsS "$base/api/v1/notifications" -H "Authorization: Bearer $token" \
    -H 'Content-Type: application/json' -H "Idempotency-Key: smoke-$1-$(date +%s%N)" -d "$2" | field id
}
expect_status() {
  local status=''
  for _ in $(seq 1 60); do
    status="$(curl -fsS "$base/api/v1/delivery/$1" -H "Authorization: Bearer $token" | field status)"
    [[ "$status" == "$2" ]] && { echo "ok   $3 -> $status"; return; }
    sleep 0.5
  done
  echo "FAIL $3: expected $2, got $status"; exit 1
}

curl -fsS "$base/health/ready" >/dev/null
expect_status "$(send email '{"channel":"EMAIL","recipient":"asha@example.com","subject":"Hi","body":"<p>Hi</p>"}')" DELIVERED email
expect_status "$(send sms '{"channel":"SMS","recipient":"+919812345678","body":"Code 1234","priority":"HIGH"}')" DELIVERED sms
expect_status "$(send push '{"channel":"PUSH","recipient":"device-token-1234567890","subject":"Hi","body":"Hello"}')" DELIVERED push
expect_status "$(send bounce '{"channel":"EMAIL","recipient":"bounce@example.com","subject":"Hi","body":"x"}')" FAILED bounce
expect_status "$(send fallback '{"channel":"EMAIL","recipient":"primary-down@example.com","subject":"Hi","body":"x"}')" DELIVERED fallback
echo 'Smoke test passed'
