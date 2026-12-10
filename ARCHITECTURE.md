# Car Rental Architecture

## System Overview

- Frontend: React + Vite + MUI, cookie-based authenticated API client.
- Backend: Express + TypeScript, domain services, transactional booking logic.
- Database: PostgreSQL via Drizzle ORM.
- Payments: Stripe Checkout for payment collection, Stripe webhooks for authoritative payment state changes.
- Events: every booking change is recorded in a transactional outbox, and a relay publishes it to the webhook delivery service.

```mermaid
flowchart LR
  U[Customer/Admin Browser<br/>React + Vite] -->|HTTPS| API[Express API<br/>Controllers + Services]
  API -->|SQL via Drizzle| DB[(PostgreSQL)]
  API -->|Create Checkout Session / Refund| ST[(Stripe API)]
  ST -->|Signed webhook events| API
  API -->|JSON + cookie auth| U
  API -->|Booking events, from the outbox| WDS[Webhook delivery service]
  WDS -->|Signed webhooks| R[Receivers]
```

## Component Responsibility Matrix

| Component | Owns | Does Not Own |
|---|---|---|
| Frontend | UI, form submission, redirect to checkoutUrl, user feedback | Payment truth, booking confirmation authority |
| Backend controllers | Input validation, auth checks, response shaping | Deep business invariants |
| Backend services | Locking, overlap rules, idempotency semantics, Stripe orchestration | UI behavior |
| Stripe webhooks | Payment completion/expiry events (authoritative signal) | User-facing session state |
| Outbox relay | Sending recorded booking events to the delivery service, until each is accepted | Deciding what happened: the booking transaction records it |
| Database | Durable source of booking/inventory state and dedupe records | External payment execution |

## High-Level Components

- Frontend pages and API client:
  - Initiates booking creation.
  - Redirects to Stripe Checkout.
  - Shows pending payment / confirmed / cancelled states.
- Backend HTTP layer:
  - Routes + controllers validate input and authorize user access.
  - Services enforce business invariants and lock/transaction behavior.
- Persistence layer:
  - Relational tables for cars, users, bookings.
  - Additional tables for idempotency and webhook event dedupe.
- Stripe boundary:
  - Outbound API calls for Checkout Session and refunds.
  - Inbound signed webhook events for payment state transitions.

## Booking State Machine

States:

- pending_payment
- confirmed
- cancelled

Transitions:

- Create booking: none -> pending_payment
- Payment success webhook: pending_payment -> confirmed
- Checkout expired webhook: pending_payment -> cancelled
- User/admin cancel:
  - pending_payment -> cancelled
  - confirmed -> cancelled + refund initiation

State authority:

- Stripe webhook is the source of truth for payment completion.
- Frontend redirect parameters are UX signals only.

```mermaid
stateDiagram-v2
  [*] --> pending_payment: POST /bookings
  pending_payment --> confirmed: checkout.session.completed (webhook)
  pending_payment --> cancelled: checkout.session.expired (webhook)
  pending_payment --> cancelled: POST /bookings/:id/cancel
  confirmed --> cancelled: POST /bookings/:id/cancel + refund request
  cancelled --> [*]
```

## State Transition Table

| Trigger | From | To | Guard/Condition | Side Effects |
|---|---|---|---|---|
| POST /bookings | none | pending_payment | No overlap on confirmed/pending_payment bookings | Insert booking, create checkout session; event `booking.created` |
| checkout.session.completed | pending_payment | confirmed | Valid signed webhook + event not processed before | Store payment intent id; `booking.confirmed` |
| checkout.session.expired | pending_payment | cancelled | Valid signed webhook + event not processed before | Release reservation; `booking.cancelled` (`checkout_expired`) |
| POST /bookings/:id/cancel | pending_payment | cancelled | Owner/admin and not already cancelled | Mark cancelled; `booking.cancelled` (`cancelled_by_customer` or `cancelled_by_admin`) |
| POST /bookings/:id/cancel | confirmed | cancelled | Owner/admin and not already cancelled | Mark cancelled, initiate refund; `booking.cancelled` with `refundStatus: pending` |
| PUT /bookings/:id | confirmed | confirmed | Same number of days, no overlap | New dates; `booking.rescheduled` with the previous ones |

## Concurrency and Consistency Strategy

Primary goals:

- Avoid double-selling a car/date slot.
- Prevent stale-state races between modify and cancel operations.

Mechanisms:

- Anchor lock on the car row during booking creation/modification decision windows.
- Overlap checks block against both confirmed and pending_payment bookings.
- Transactional lock ordering in modify/cancel paths to avoid state flip races.
- Stripe network calls are performed outside DB transactions to keep lock windows short.

## Locking Order Reference

| Operation | Lock Sequence | Why |
|---|---|---|
| Create booking | cars row (anchor) -> overlapping bookings rows | Serializes same-car booking attempts and prevents double-sell |
| Modify booking | cars row (anchor) -> target booking row -> overlapping bookings rows | Same order as every other path, so modify/cancel/webhook can never deadlock |
| Cancel booking | cars row (anchor) -> target booking row -> update | Prevents modify/cancel interleaving; Stripe refund runs after commit |
| Webhook / renew hold | cars row (anchor) -> target booking row | Payment confirmation and hold renewal serialize with cancel and modify |

All paths take the car lock first and the booking lock second. Stripe calls never run inside a database transaction.

Refund progress is stored in `bookings.refund_status` (none -> pending -> succeeded/failed) together with `stripe_refund_id` (migration 0006). Rescheduling a confirmed booking keeps the paid number of days, so the stored total always matches what Stripe charged.

## Create Booking Sequence

```mermaid
sequenceDiagram
  participant C as Client
  participant A as API
  participant D as DB
  participant S as Stripe

  C->>A: POST /bookings (+ optional Idempotency-Key)
  A->>D: Begin tx, lock car row, overlap check, insert pending_payment
  D-->>A: booking created
  A->>S: Create Checkout Session (idempotency key)
  S-->>A: checkoutUrl + sessionId
  A->>D: Persist stripeCheckoutSessionId
  A-->>C: 201 { booking, checkoutUrl }

  S->>A: webhook checkout.session.completed (signed)
  A->>D: Insert stripe_event_id (unique), lock booking, set confirmed
  A-->>S: 200
```

## Idempotency Layers

1. Application idempotency
- Endpoint: POST /bookings
- Key: Idempotency-Key request header
- Store: booking_idempotency table (scoped by user + key)
- Behavior:
  - Same key + same request body returns cached success response.
  - Same key + different request body returns conflict.

2. Stripe API idempotency
- Checkout and refund calls include Stripe idempotency keys.
- Protects against duplicate external side effects during retries.

3. Webhook idempotency
- Store: stripe_events with unique stripe_event_id.
- Duplicate deliveries are acknowledged with success but treated as no-op.

4. Event publishing idempotency
- Key: the outbox event's `event_id`, sent as the `Idempotency-Key` to the webhook delivery service.
- A resend, after a lost answer or an expired claim, returns the delivery already stored
  (`Idempotent-Replayed: true`), so a receiver gets one webhook per event.

## Idempotency Coverage Table

| Layer | Scope | Key | Duplicate Result |
|---|---|---|---|
| Application | POST /bookings | userId + Idempotency-Key + request hash | Return cached 201 response |
| Stripe API | Checkout/refund API call | Stripe idempotencyKey | Stripe reuses prior effect/result |
| Webhook processing | Incoming Stripe event | stripe_event_id unique constraint | Return 200 and skip reprocessing |
| Event publishing | POST /deliveries to the delivery service | outbox `event_id` as Idempotency-Key | The same delivery, marked as replayed |

## Booking Events (Transactional Outbox)

A booking change and the event that reports it must not disagree. Calling the delivery service
from the request can't ensure that: after the commit, a crash or an outage loses the event;
before it, a rollback leaves an event for a change that never happened. So the event is data, written in
the same transaction as the change, and sent later.

```mermaid
sequenceDiagram
  participant C as Client
  participant A as API
  participant D as DB
  participant R as Outbox relay
  participant W as Webhook delivery service

  C->>A: POST /bookings/:id/cancel
  A->>D: Begin tx, lock car, lock booking, set cancelled, insert outbox_events row
  D-->>A: commit
  A-->>C: 200
  R->>D: Claim due events (FOR UPDATE SKIP LOCKED), lease 120 s
  R->>W: POST /deliveries, Idempotency-Key = event_id
  W-->>R: 202 { delivery_id }
  R->>D: Mark sent, store delivery_id
```

Rules:

- **One transaction.** `recordBookingEvent` runs inside the transaction that changes the booking,
  after the statement that locks or changes its row. If either fails, both roll back; for a
  Stripe event, that means a `500`, and Stripe sends it again.
- **One event per change.** A transition that changes nothing records nothing: a repeated Stripe
  event, a second cancel, an expiry of a session the booking no longer uses, a reschedule to the
  same dates, a payment for a booking already cancelled.
- **Ordered per booking.** Every change locks the booking row before writing its event, so one
  booking's events get increasing ids (`sequence`) in the order they committed.
- **The whole booking in every event,** as that transaction left it, with the car. No names or
  emails.

The relay (`services/outboxRelay.ts`) runs in the backend process, since Render's free plan has no
background workers. Every 2 seconds it claims up to 10 due events in one statement (`UPDATE ...
WHERE id IN (SELECT ... FOR UPDATE SKIP LOCKED)`, setting a 120-second lease), then sends each one
outside any transaction. No transaction stays open during a request, which suits Neon's pooled
connections. The answers:

| Answer | Meaning | What the relay does |
|---|---|---|
| `202` with a `delivery_id` | Stored | Marks it sent. |
| `5xx`, `408`, `429`, no connection, no answer within 90 s | The service is down, asleep, busy or restarting | Retries after 10 s, then 20 s, 40 s... up to an hour. The rest of the batch waits with it. |
| `401`, `403`, `404`, a redirect, or a `2xx` without a `delivery_id` | The key or the address is wrong | Logs an error, retries on the same schedule. The rest of the batch waits. |
| `409`, `413`, `422` | This event is refused | Logs an error, retries on the same schedule, and goes on with the others. |

An event is never dropped. A relay that dies mid-send leaves its claim to expire, and the event is
sent again with the same `Idempotency-Key`. Two relays never send the same event at once.
Redirects are not followed, so the API key never goes to another address, and it is sent over
`https` only (plain `http` to this machine). The delivery service may still deliver one booking's
events out of order, as when one is retried; receivers use `sequence`.

The server checks at startup that `outbox_events` exists, and refuses to start without it, so a
deploy whose migration did not run fails, and the previous version keeps serving.

## Security Boundaries

Authentication and authorization:

- JWT token via Authorization header or httpOnly cookie.
- Admin-only routes guarded by role checks.
- Booking ownership rules enforced for customer actions.

Stripe webhook trust boundary:

- Signature verification required (stripe-signature + webhook secret).
- Webhook route mounted before JSON parsing and uses raw request bytes.

## Core Data Model

- cars
  - Rental inventory and pricing source.
- users
  - Authenticated principals with admin/customer roles.
- bookings
  - Date range, price, status, hold expiry, Stripe linkage fields.
- booking_idempotency
  - Request hash and cached response for create-booking retries.
- stripe_events
  - Processed event registry for webhook dedupe.
- outbox_events
  - Booking events awaiting or past delivery: type, payload, attempts, next attempt, sent time,
    the delivery service's id and the last error (migration 0008).

## Operational Notes

- Configure Stripe webhook secret from stripe listen output in local development.
- Ensure one intended backend target receives webhook forwarding in tests.
- Keep booking hold window and overlap semantics aligned with product behavior.

## Typical Request Flows

Create and pay booking:

1. Authenticated user calls POST /bookings.
2. Service reserves slot and creates pending_payment booking.
3. Service creates Checkout Session and returns checkoutUrl.
4. User completes payment in Stripe Checkout.
5. Stripe sends checkout.session.completed webhook.
6. Webhook marks booking as confirmed under transaction + lock.

Cancel booking:

1. Authenticated owner/admin calls POST /bookings/:id/cancel.
2. Service locks and transitions booking to cancelled in DB.
3. If previously confirmed and payment exists, service requests Stripe refund with idempotency key.
