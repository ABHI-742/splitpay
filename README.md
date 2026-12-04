# SplitPay

**Split shared expenses, see balances change live, and settle up in the fewest payments.** Roommates, trip groups and teams add expenses; every member sees balances update in real time; a debt-simplification algorithm turns a web of IOUs into at most *n − 1* transfers, paid through Stripe Checkout (test mode) or recorded as cash.

> **Status:** source project with integration tests against real PostgreSQL and Redis. Runs locally with Docker Compose. Not deployed yet, so there is no live demo, screenshot or video; they will be added once it is hosted.

---

## Demo

Not available yet (see status). To try it locally, follow [Setup](#setup); the web app opens at http://localhost:5173.

## Features

| Feature | Details |
| --- | --- |
| **Groups** | Create a group, invite members by link, choose the group currency |
| **Expenses** | Split equally, by exact amounts, by percentages or by shares; retry-safe with an idempotency key |
| **Live balances** | Every member's balances update instantly over WebSockets, across all API instances |
| **Debt simplification** | Greedy min-cash-flow: at most *n − 1* transfers for *n* members with a balance |
| **Settle up** | Pay a suggested transfer with Stripe Checkout (test mode), or the receiver records a cash payment |
| **Refunds** | A full or partial Stripe refund reopens that part of the debt, counted once even if webhooks repeat or arrive out of order |
| **Recurring expenses** | Rent and subscriptions are added on a cron schedule by a BullMQ worker, with retries and a replayable dead-letter queue |
| **Accounts** | Email and password, RS256 access tokens, rotating refresh tokens with reuse detection, rate-limited auth |
| **Activity feed** | Every change is written to a per-group timeline |

## Architecture

```mermaid
flowchart LR
    subgraph Client
        WEB[React + TypeScript SPA]
    end

    subgraph API["Node.js API (Express + TypeScript)"]
        REST[REST routes + Zod validation]
        WS[Socket.IO gateway]
        SVC[Domain services]
        SIMP[Debt simplifier]
        HOOK[Stripe webhook handler]
    end

    subgraph Jobs
        BQ[BullMQ worker<br/>recurring expenses, 5 attempts]
        DLQ[(Dead-letter queue<br/>npm run dlq:replay)]
    end

    subgraph Data
        PG[(PostgreSQL<br/>via Prisma)]
        RD[(Redis<br/>pub/sub channel, queues, rate limits)]
    end

    STRIPE[[Stripe API<br/>test mode]]

    WEB -->|"HTTPS: access token + refresh cookie"| REST
    WEB <-->|WebSocket| WS
    REST --> SVC
    SVC --> SIMP
    SVC --> PG
    SVC -->|publish group events| RD
    RD -->|fan out| WS
    SVC -->|Checkout session| STRIPE
    STRIPE -->|signed webhook| HOOK
    HOOK --> SVC
    BQ --> RD
    BQ --> SVC
    BQ -.->|after the last attempt| DLQ
```

The full design is in [`docs/architecture.md`](docs/architecture.md); sequence, class, ER, state, activity and deployment diagrams are in [`docs/diagrams/`](docs/diagrams/), and the decisions behind them in [`docs/adr/`](docs/adr/).

| Layer | Technology |
| --- | --- |
| API | Node.js 20, Express, TypeScript, Zod |
| Data | PostgreSQL 16 through Prisma |
| Real time | Socket.IO, fed by one Redis pub/sub channel |
| Jobs | BullMQ on Redis |
| Payments | Stripe Checkout and signed webhooks (test mode only) |
| Frontend | React 18, Vite, TanStack Query |
| Quality | Vitest and Supertest against real Postgres and Redis, `tsc` type checks, GitHub Actions CI |

## Engineering decisions and trade-offs

### Why Redis pub/sub?

Several API instances can run at once, and the BullMQ worker writes expenses too. After each committed write, the writer publishes a small event (`expense.created`, `settlement.updated`, …) to the `splitpay:group-events` channel; every API instance subscribes and emits it to the sockets in that group's room, and the browser refetches. The Socket.IO Redis adapter was considered, but the worker is not a Socket.IO server, so a plain channel serves both. Redis is already needed for BullMQ and rate limits, so this adds no infrastructure.

**Trade-off:** pub/sub is at-most-once. A client that was disconnected misses events, so it refetches everything on reconnect. Events carry IDs, not data, so a missed or stale event can never show a wrong balance. ([ADR-0003](docs/adr/0003-redis-pubsub.md))

### How do you handle concurrent expense creation?

The client sends an `idempotencyKey` with each new expense, backed by a unique index. A retry with the same key returns the original expense with `200`. When two identical requests race, both pass the "already exists?" check, one insert wins, and the other hits the unique violation (Prisma `P2002`); that request then loads and returns the winner's expense instead of failing with `500`. A test fires identical requests in parallel and checks that exactly one expense exists.

### How do you prevent duplicate Stripe webhook processing?

Stripe delivers at least once, so the handler is written to be safe on repeats:

1. The signature is verified on the raw body; unsigned or tampered events get `400`.
2. If the event ID is already stored on the settlement, or the settlement is no longer `PENDING`, the event is acknowledged and ignored.
3. The status change is `UPDATE … WHERE status = 'PENDING'` inside a transaction with its activity row. If two deliveries race past step 2, only one update matches a row; the other changes nothing and publishes nothing.

### How are refunds handled?

A settlement paid through Stripe stores its PaymentIntent ID. When a refund is issued in Stripe, the `charge.refunded` webhook reports `amount_refunded`, the **running total** refunded on that charge, not the amount of this one refund. The handler stores it as `refundedMinor` (capped at the settlement amount) with a single conditional update: `WHERE status IN ('PAID','REFUNDED') AND "refundedMinor" < new total`. That makes it safe in every delivery order:

- a repeated event matches no row and changes nothing;
- an older event arriving after a newer one has a smaller total, so it matches no row either;
- two partial refunds of $10 and $20 end at $30 refunded whichever arrives first.

Balances count `amountMinor − refundedMinor` for each paid settlement, so a refund puts exactly that much debt back. A fully refunded settlement moves to `REFUNDED`. A refund for a payment SplitPay doesn't know is acknowledged and ignored, so Stripe stops retrying it.

### How do you stop a debt being paid twice?

Paying is a two-step flow (start checkout, Stripe confirms later), so a debtor could open several checkouts for the same $30 before any completes. Every new settlement now runs in one transaction that:

- takes a per-group Postgres advisory lock (`pg_advisory_xact_lock`), so settlements for a group are decided one at a time;
- treats checkouts still `PENDING` as already reserved, and refuses any amount larger than what is still owed after them (`422`);
- inserts the settlement before releasing the lock.

The Stripe call happens after the transaction commits, so no lock is held during network I/O. If Stripe fails, the settlement is marked `FAILED` (releasing the reservation) and the client gets `502` with "nothing was charged". Checkout sessions expire after 30 minutes, and the `checkout.session.expired` webhook releases the reservation too. Tests cover five concurrent cash payments for one debt (one succeeds, four get `422`), a second checkout while the first is open, and a Stripe outage.

### How does the debt simplification algorithm work?

Each member's balance is reduced to one number: positive if the group owes them, negative if they owe. Creditors and debtors are sorted by size (ties broken by user ID so the output is deterministic). The algorithm repeatedly matches the largest debtor with the largest creditor for the smaller of the two amounts; each transfer settles at least one person fully, so there are at most *n − 1* transfers. It runs in *O(n log n)*.

**Trade-off:** finding the true minimum number of transfers is NP-hard (it means finding the most zero-sum subgroups). The greedy result is optimal in many real cases and never worse than *n − 1*, which is the practical bound users notice. Six people who all paid something can need up to 15 pairwise payments; this produces at most 5.

### How do you maintain ledger consistency?

- **Integer money.** Amounts are stored as integer minor units (cents). Splits that don't divide evenly hand out the leftover cents deterministically, and the splits always sum to the total ([ADR-0001](docs/adr/0001-integer-money.md)).
- **No stored balances.** An expense is one payer credit plus one debit per participant, written in a single transaction with its activity row. Balances are computed from the ledger in one SQL aggregate (`paid − owed + settlements sent − settlements received`), counting `PAID`, `RECORDED_CASH` and `REFUNDED` settlements net of any refunded amount, so there is no balance column that can drift ([ADR-0002](docs/adr/0002-ledger-balances.md)).
- **Guarded removals.** A member who still has a non-zero balance can't be removed, and only the payer or the group owner can delete an expense.
- **Events after commit.** Real-time events are published only after the transaction commits, so clients never see a change that was rolled back.

### How do you recover failed background jobs?

Recurring expenses run as BullMQ job schedulers. A failing job is retried 5 times with exponential backoff (30 s, 1 m, 2 m, 4 m). After the last attempt it is copied to the `recurring-expenses-dlq` queue with the error, so nothing is lost silently. Once the cause is fixed, `npm run dlq:replay` puts dead-lettered jobs back on the main queue. Each run uses the idempotency key `recurring:<rule>:<UTC date>`, so a retry or a replay can never create the same period's expense twice.

## Testing

```bash
docker run -d -p 55433:5432 -e POSTGRES_USER=splitpay -e POSTGRES_PASSWORD=splitpay -e POSTGRES_DB=splitpay_test postgres:16
docker run -d -p 56379:6379 redis:7-alpine
cd apps/api && npm install && npx prisma generate && npm run lint && npm test
```

**Results: 38 tests, 38 passing; `tsc` type check clean.** Measured locally on 2026-12-04 (Windows 11, Node.js, PostgreSQL 16 and Redis 7 in Docker); the same suite runs in CI on every push.

| Suite | Tests | What it covers |
| --- | --- | --- |
| `api.test.ts` | 24 | Auth and refresh-token reuse, rate limits, splits and rounding, idempotency (including parallel duplicates), membership rules, pagination, Stripe webhook signatures and duplicates, overpayment, reserved checkouts, concurrent settlements, Stripe outage, full and partial refunds (in either order, repeated), refunds for unknown payments |
| `recurring.redis.test.ts` | 3 | BullMQ scheduling, retries, dead-lettering and replay against real Redis |
| `realtime.test.ts` | 2 | WebSocket fan-out to other members; sockets without a valid token are refused |
| `debtSimplifier.test.ts` | 4 | At most *n − 1* transfers, every balance zeroed, settled groups, zero-sum check |
| `splitCalculator.test.ts` | 5 | Equal, exact, percentage and share splits; leftover cents |

Stripe Checkout session creation is the only faked call; webhooks are signed with a real Stripe signature.

### Load test

[`loadtest/expenses.js`](loadtest/expenses.js) is a [k6](https://k6.io) script: 20 groups of 4 members, then a constant arrival rate for 60 seconds, 70% `GET /groups/:id` (members, balances computed from the ledger, suggested transfers) and 30% `POST /groups/:id/expenses` (a four-way equal split).

| Rate | Requests | Failed | `GET /groups/:id` p50 / p95 / p99 | `POST …/expenses` p50 / p95 / p99 |
| --- | --- | --- | --- | --- |
| 50 req/s | 3,180 | 0 | 12.9 / 22.7 / 32.1 ms | 29.6 / 56.2 / 81.5 ms |
| 200 req/s | 12,181 | 0 | 6.2 / 9.4 / 12.1 ms | 16.5 / 24.5 / 29.9 ms |

Measured on 2026-12-04 on one Windows 11 laptop: one API process built with `NODE_ENV=production`, PostgreSQL 16 and Redis 7 in Docker, k6 0.54 in Docker. Everything shares one machine, so treat these as a baseline for spotting regressions, not as production capacity. 200 req/s is the highest rate tried, not a measured limit. (Latency is lower at 200 than at 50 req/s, most likely because connections and the JIT stay warm at the higher rate.)

```bash
docker run --rm -e BASE_URL=http://host.docker.internal:4000 -e RATE=50 -v "$PWD/loadtest:/scripts" grafana/k6:0.54.0 run /scripts/expenses.js
```

## Setup

```bash
cp .env.example .env        # add an RS256 key pair and Stripe test keys (instructions inside)
docker compose up           # postgres, redis, api, worker, web
```

- Web app: http://localhost:5173
- API: http://localhost:4000

To receive Stripe webhooks locally, run `stripe listen --forward-to localhost:4000/webhooks/stripe` with the Stripe CLI and put the `whsec_` value it prints in `.env`. Pay with test card `4242 4242 4242 4242`.

### API

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/auth/register`, `/auth/login` | Create a session (access token + refresh cookie) |
| POST | `/auth/refresh`, `/auth/logout` | Rotate or revoke the refresh token |
| GET/POST | `/groups` | List or create groups |
| GET | `/groups/:id` | Members, balances and suggested transfers |
| POST | `/groups/:id/invites`, `/invites/:token/accept` | Invite links |
| GET/POST/DELETE | `/groups/:id/expenses` | Expenses (cursor pagination, idempotency keys) |
| GET | `/groups/:id/settlements` | Settlement history and suggested transfers |
| POST | `/groups/:id/settlements/checkout` | Start a Stripe Checkout payment |
| POST | `/groups/:id/settlements/cash` | Receiver records a cash payment |
| GET/POST/DELETE | `/groups/:id/recurring` | Recurring expenses (BullMQ job schedulers) |
| POST | `/webhooks/stripe` | Signed Stripe events |

### Project structure

```
splitpay/
├── apps/
│   ├── api/
│   │   ├── prisma/schema.prisma      # data model
│   │   ├── src/
│   │   │   ├── domain/               # pure logic: splits, debt simplifier
│   │   │   ├── modules/              # auth, groups, expenses, balances, settlements
│   │   │   ├── realtime/             # Socket.IO gateway (Redis pub/sub)
│   │   │   ├── jobs/                 # BullMQ recurring expenses and dead-letter queue
│   │   │   ├── scripts/replay-dlq.ts # re-queue dead-lettered jobs
│   │   │   └── lib/                  # Stripe, HTTP helpers, clients
│   │   └── test/
│   └── web/                          # React + Vite SPA
├── docs/                             # architecture, diagrams, ADRs
├── docker-compose.yml
└── .github/workflows/ci.yml
```

## Limitations and roadmap

**Known limitations**

- Not deployed; no hosted demo yet
- Single currency per group; no exchange rates
- Refunds are issued in the Stripe dashboard; there is no refund button in the app
- Settlements are serialised per group by an advisory lock; fine for groups of people, not for one group with very high write volume
- Real-time delivery is at-most-once by design; clients recover by refetching
- Load figures come from one laptop, not from production hardware

**Roadmap**

- [ ] Deploy with a public demo, screenshots and a short walkthrough video
- [ ] Re-run the load test against the deployed stack, with several API instances
- [ ] Multi-currency groups with exchange rates
- [ ] Receipt upload and scanning

## License

MIT
