// k6 run -e TOKEN=$(npm run -s dev:token) load/notifications.js
//
// Two questions: does the API stay fast under a steady stream of requests, and
// do high-priority messages stay fast while a large bulk job is being sent?
// Every target is an assumption to replace with your own numbers.
import http from 'k6/http';
import { check, sleep } from 'k6';
import exec from 'k6/execution';
import { Trend } from 'k6/metrics';

const BASE = __ENV.BASE_URL || 'http://localhost:3000';
const RATE = Number(__ENV.RATE || 100); // single requests per second
const DURATION = __ENV.DURATION || '60s';
const BULK_SIZE = Number(__ENV.BULK_SIZE || 500);
const BULK_CALLS = Number(__ENV.BULK_CALLS || 10);
const API_P95_MS = Number(__ENV.API_P95_MS || 300);
const OTP_P95_MS = Number(__ENV.OTP_P95_MS || 3000);

const otpLatency = new Trend('otp_accept_to_sent_ms', true);

export const options = {
  scenarios: {
    steady: {
      executor: 'constant-arrival-rate',
      exec: 'single',
      rate: RATE,
      timeUnit: '1s',
      duration: DURATION,
      preAllocatedVUs: 50,
      maxVUs: 300,
    },
    bulk: { executor: 'shared-iterations', exec: 'bulk', vus: 1, iterations: BULK_CALLS, startTime: '5s' },
    otp: { executor: 'constant-vus', exec: 'otp', vus: 2, duration: DURATION },
  },
  thresholds: {
    'http_req_failed{scenario:steady}': ['rate<0.01'],
    'http_req_duration{scenario:steady}': [`p(95)<${API_P95_MS}`],
    otp_accept_to_sent_ms: [`p(95)<${OTP_P95_MS}`],
  },
};

const headers = () => ({
  Authorization: `Bearer ${__ENV.TOKEN}`,
  'Content-Type': 'application/json',
  'Idempotency-Key': `${exec.vu.idInTest}-${exec.vu.iterationInInstance}-${Date.now()}`,
});
const post = (path, body) => http.post(`${BASE}/api/v1${path}`, JSON.stringify(body), { headers: headers() });

export function single() {
  const res = post('/notifications', {
    channel: 'EMAIL',
    recipient: `user${__ITER}@example.com`,
    subject: 'Load test',
    body: '<p>Hello</p>',
  });
  check(res, { 'accepted (202)': (r) => r.status === 202 });
}

export function bulk() {
  const recipients = Array.from({ length: BULK_SIZE }, (_, i) => ({ recipient: `bulk${i}@example.com` }));
  const res = post('/notifications/bulk', {
    channel: 'EMAIL',
    subject: 'Bulk',
    body: '<p>Hi</p>',
    recipients,
  });
  check(res, { 'bulk accepted or throttled': (r) => r.status === 202 || r.status === 429 });
}

export function otp() {
  const res = post('/notifications', {
    channel: 'SMS',
    recipient: '+919812345678',
    body: 'Code 1234',
    priority: 'HIGH',
  });
  if (res.status !== 202) return sleep(1);
  const { id } = res.json();
  for (let i = 0; i < 50; i++) {
    sleep(0.2);
    const { timeline } = http.get(`${BASE}/api/v1/delivery/${id}`, { headers: headers() }).json();
    const sent = timeline.find((t) => t.status === 'SENT');
    if (sent) return void otpLatency.add(Date.parse(sent.at) - Date.parse(timeline[0].at));
  }
  otpLatency.add(10000);
}
