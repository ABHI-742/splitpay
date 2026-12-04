# Sequence: settle up with Stripe (test mode)

```mermaid
sequenceDiagram
    autonumber
    actor B as Bob (debtor)
    participant W as Web
    participant API as Express API
    participant DB as PostgreSQL
    participant S as Stripe
    participant R as Redis
    participant GW as Socket.IO gateway

    B->>W: Open "Settle up"
    W->>API: GET /groups/42/settlements
    API->>DB: aggregate balances
    API->>API: simplifyDebts(balances)
    API-->>W: Bob pays Alice $30
    B->>W: Pay with card
    W->>API: POST /groups/42/settlements/checkout {toUserId: Alice, amountMinor: 3000}
    API->>DB: BEGIN, pg_advisory_xact_lock(group 42)
    API->>DB: balances minus PENDING checkouts: is 3000 still owed?
    alt more than is still owed
        API-->>W: 422
    else still owed
        API->>DB: INSERT settlement (status PENDING), COMMIT
        API->>S: create Checkout Session (expires in 30 min, metadata: settlement_id)
        alt Stripe fails
            API->>DB: settlement FAILED (reservation released)
            API-->>W: 502, nothing was charged
        else session created
            S-->>API: session URL
            API-->>W: 201 checkout URL
        end
    end
    W->>S: Bob pays on Stripe Checkout
    S-->>W: redirect to success page

    S->>API: POST /webhooks/stripe checkout.session.completed (or .expired)
    API->>API: verify signature
    API->>DB: event ID already stored, or settlement no longer PENDING?
    alt new event
        API->>DB: in one transaction: UPDATE settlement SET PAID (or EXPIRED), event ID WHERE status = PENDING, add activity
        API->>R: PUBLISH splitpay:group-events settlement.updated
        R-->>GW: fan out to every API instance
        GW-->>W: emit group:event, browser refetches balances
    else duplicate event
        API->>API: ignore
    end
    API-->>S: 200
```
