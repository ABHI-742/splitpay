// k6 load test: a mix of adding expenses (30%) and reading a group with its balances and suggested
// transfers (70%), at a fixed arrival rate, spread over 20 groups of 4 members.
//
//   docker run --rm -i -e BASE_URL=http://host.docker.internal:4000 -e RATE=50 grafana/k6 run - < loadtest/expenses.js
//
// RATE is requests per second (default 50) and DURATION the steady-state length (default 60s).
// The API limits writes to 120 a minute per client IP. Each virtual user sends its own
// X-Forwarded-For address, as separate clients behind a proxy would, so the limiter measures
// per-user traffic instead of capping the single load generator. Any 429 still counts as a failure.
import http from 'k6/http';
import { check } from 'k6';

const BASE = __ENV.BASE_URL || 'http://localhost:4000';
const RATE = Number(__ENV.RATE || 50);
const GROUPS = 20;
const MEMBERS = 4;
const READ = 'GET /groups/:id';
const WRITE = 'POST /groups/:id/expenses';

export const options = {
  scenarios: {
    mixed: {
      executor: 'constant-arrival-rate',
      rate: RATE,
      timeUnit: '1s',
      duration: __ENV.DURATION || '60s',
      preAllocatedVUs: 50,
      maxVUs: 300,
    },
  },
  // Thresholds on each endpoint make k6 print per-endpoint latency in the summary.
  thresholds: {
    http_req_failed: ['rate<0.01'],
    [`http_req_duration{name:${READ}}`]: ['p(95)<1000'],
    [`http_req_duration{name:${WRITE}}`]: ['p(95)<1000'],
  },
  summaryTrendStats: ['avg', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

const ip = (a, n) => `10.${a}.${(n >> 8) & 255}.${n & 255}`;

function post(path, body, token, xff) {
  const headers = { 'Content-Type': 'application/json', 'X-Forwarded-For': xff };
  if (token) headers.Authorization = `Bearer ${token}`;
  return http.post(`${BASE}${path}`, JSON.stringify(body), { headers, tags: { name: 'setup' } });
}

export function setup() {
  const run = Date.now();
  const groups = [];
  for (let g = 0; g < GROUPS; g++) {
    const members = [];
    for (let m = 0; m < MEMBERS; m++) {
      const n = g * MEMBERS + m;
      const res = post('/auth/register', { email: `load-${run}-${n}@example.com`, name: `Load ${n}`, password: 'correct horse battery' }, null, ip(0, n));
      if (res.status !== 201) throw new Error(`register failed: ${res.status} ${res.body}`);
      members.push({ id: res.json('user.id'), token: res.json('accessToken'), xff: ip(0, n) });
    }
    const [owner, ...others] = members;
    const group = post('/groups', { name: `Load group ${g}`, currency: 'usd' }, owner.token, owner.xff);
    const invite = post(`/groups/${group.json('id')}/invites`, {}, owner.token, owner.xff);
    for (const member of others) {
      const accepted = post(`/invites/${invite.json('token')}/accept`, {}, member.token, member.xff);
      if (accepted.status !== 200) throw new Error(`accept failed: ${accepted.status}`);
    }
    groups.push({ id: group.json('id'), members: members.map(({ id, token }) => ({ id, token })) });
  }
  return { groups };
}

export default function (data) {
  const group = data.groups[Math.floor(Math.random() * data.groups.length)];
  const me = group.members[Math.floor(Math.random() * group.members.length)];
  const headers = { Authorization: `Bearer ${me.token}`, 'Content-Type': 'application/json', 'X-Forwarded-For': ip(1, __VU) };

  if (Math.random() < 0.3) {
    const res = http.post(
      `${BASE}/groups/${group.id}/expenses`,
      JSON.stringify({
        description: 'Load test',
        amountMinor: 100 + Math.floor(Math.random() * 10000),
        paidById: me.id,
        incurredOn: '2026-12-01',
        split: { method: 'EQUAL', userIds: group.members.map((m) => m.id) },
      }),
      { headers, tags: { name: WRITE } },
    );
    check(res, { 'expense created': (r) => r.status === 201 });
  } else {
    const res = http.get(`${BASE}/groups/${group.id}`, { headers, tags: { name: READ } });
    check(res, { 'group read': (r) => r.status === 200 });
  }
}
