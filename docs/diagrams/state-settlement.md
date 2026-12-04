# Settlement lifecycle (state machine)

Suggested transfers are computed on every read by the debt simplifier and are not stored; a settlement row exists only once a member acts on one.

```mermaid
stateDiagram-v2
    [*] --> PENDING: debtor starts Stripe Checkout (amount reserved)
    [*] --> RECORDED_CASH: receiver records a cash payment
    PENDING --> PAID: checkout.session.completed webhook
    PENDING --> EXPIRED: checkout.session.expired webhook (after 30 min)
    PENDING --> FAILED: Stripe checkout creation failed
    PAID --> PAID: charge.refunded webhook (partial refund)
    PAID --> REFUNDED: charge.refunded webhook (fully refunded)
    PAID --> [*]
    REFUNDED --> [*]
    RECORDED_CASH --> [*]
    EXPIRED --> [*]
    FAILED --> [*]
```

- `PAID`, `RECORDED_CASH` and `REFUNDED` settlements count in balances for their unrefunded part (`amountMinor - refundedMinor`), so a full refund reopens the whole debt and a partial refund reopens that part.
- Stripe reports a charge's refunds as a running total, so `refundedMinor` only ever rises: a retried or late refund event changes nothing.
- `PENDING` counts as reserved: no new settlement may pay that part of the debt until it becomes `PAID`, `EXPIRED` or `FAILED`.
- `EXPIRED` and `FAILED` are final; the debtor starts a new checkout to try again.
- The schema also defines `SUGGESTED`, which is not used yet.
