# Settlement lifecycle (state machine)

Suggested transfers are computed on every read by the debt simplifier and are not stored; a settlement row exists only once a member acts on one.

```mermaid
stateDiagram-v2
    [*] --> PENDING: debtor starts Stripe Checkout (amount reserved)
    [*] --> RECORDED_CASH: receiver records a cash payment
    PENDING --> PAID: checkout.session.completed webhook
    PENDING --> EXPIRED: checkout.session.expired webhook (after 30 min)
    PENDING --> FAILED: Stripe checkout creation failed
    PAID --> [*]
    RECORDED_CASH --> [*]
    EXPIRED --> [*]
    FAILED --> [*]
```

- Only `PAID` and `RECORDED_CASH` count in balances.
- `PENDING` counts as reserved: no new settlement may pay that part of the debt until it becomes `PAID`, `EXPIRED` or `FAILED`.
- `EXPIRED` and `FAILED` are final; the debtor starts a new checkout to try again.
- The schema also defines `SUGGESTED` and `REFUNDED`, which are not used yet (refunds are on the roadmap).
