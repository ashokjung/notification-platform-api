#!/usr/bin/env bash
# Analyses the project with a local SonarQube, prints open issues and fails if the quality gate fails.
# Run `make test-all` first, which writes the coverage reports.
set -euo pipefail
cd "$(dirname "$0")/.."
url="http://localhost:${SONAR_PORT:-9000}"
project=notification-platform-api
password_file=.dev/sonar-password
compose() { docker compose -f compose.sonar.yml "$@"; }

compgen -G 'coverage/*/lcov.info' >/dev/null || { echo 'No coverage reports: run make test-all first' >&2; exit 1; }

compose up -d sonarqube
echo "Waiting for SonarQube at $url"
for attempt in $(seq 1 120); do
  [[ "$(curl -fsS "$url/api/system/status" 2>/dev/null || true)" == *'"status":"UP"'* ]] && break
  [[ "$attempt" == 120 ]] && { echo 'SonarQube did not start' >&2; exit 1; }
  sleep 2
done

# First run: replace the default admin password with a random one that stays in .dev/ (git-ignored).
if [[ ! -f "$password_file" ]]; then
  mkdir -p .dev
  password="Aa1!$(node -p "require('node:crypto').randomBytes(18).toString('hex')")"
  factory=admin # SonarQube ships with the same default user name and password
  curl -fsS -u "$factory:$factory" -X POST "$url/api/users/change_password" \
    --data-urlencode login=admin --data-urlencode "previousPassword=$factory" --data-urlencode "password=$password"
  (umask 077 && printf '%s' "$password" >"$password_file")
fi
auth="admin:$(cat "$password_file")"

token_name="local-$(date +%s)"
SONAR_TOKEN="$(curl -fsS -u "$auth" -X POST "$url/api/user_tokens/generate" -d "name=$token_name" |
  node -pe 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).token')"
export SONAR_TOKEN
trap 'curl -fsS -u "$auth" -X POST "$url/api/user_tokens/revoke" -d "name=$token_name" || true' EXIT

result=0
compose run --rm scanner -Dsonar.qualitygate.wait=true || result=$?

curl -fsS -u "$auth" "$url/api/issues/search?components=$project&resolved=false&ps=500" | node -e '
  const { issues, total } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  for (const i of issues)
    console.log(`${i.severity} ${i.type} ${i.rule} ${i.component.split(":")[1]}:${i.line ?? 1} ${i.message}`);
  console.log(`Open issues: ${total}`);'
curl -fsS -u "$auth" "$url/api/hotspots/search?project=$project&status=TO_REVIEW&ps=500" | node -e '
  const { hotspots, paging } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  for (const h of hotspots)
    console.log(`HOTSPOT ${h.vulnerabilityProbability} ${h.ruleKey} ${h.component.split(":")[1]}:${h.line ?? 1} ${h.message}`);
  console.log(`Hotspots to review: ${paging.total}`);'
echo "Dashboard: $url/dashboard?id=$project (admin, password in $password_file)"
exit "$result"
