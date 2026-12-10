import { and, asc, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import { db } from "../database/db.js";
import { outboxEventsTable } from "../database/schema.js";
import {
  classifyResponse,
  deliveryRequest,
  retryDelaySeconds,
  type RelaySettings,
  type SendOutcome,
} from "../utils/outboxRules.js";

/**
 * The outbox relay sends recorded booking events to the webhook delivery service.
 *
 * It claims due events in one short statement (FOR UPDATE SKIP LOCKED, then a lease), sends
 * each outside any transaction, and records the answer. No transaction stays open during a
 * request, which suits Neon's pooled connections. A relay that dies mid-send leaves its claim
 * to expire; the event is then sent again with the same Idempotency-Key, and the delivery
 * service returns the delivery it already stored. Events are retried until accepted.
 */

export type RelayOptions = RelaySettings & {
  batchSize?: number;
  requestTimeoutMs?: number;
  leaseSeconds?: number;
  retryBaseSeconds?: number;
  retryMaxSeconds?: number;
  fetch?: typeof fetch;
  // Aborting it stops the relay between events, and cancels a request in progress.
  signal?: AbortSignal;
};

type Resolved = Required<Omit<RelayOptions, "signal">> & { signal?: AbortSignal };

function resolve(options: RelayOptions): Resolved {
  return {
    ...options,
    batchSize: options.batchSize ?? 10,
    // A sleeping free Render service holds a request for about a minute while it wakes up.
    requestTimeoutMs: options.requestTimeoutMs ?? 90_000,
    // Longer than a request may take, so a live relay keeps its claim while it sends.
    leaseSeconds: options.leaseSeconds ?? 120,
    retryBaseSeconds: options.retryBaseSeconds ?? 10,
    retryMaxSeconds: options.retryMaxSeconds ?? 3600,
    fetch: options.fetch ?? fetch,
  };
}

const after = (seconds: number) => sql`now() + make_interval(secs => ${seconds})`;

type ClaimedEvent = {
  id: number;
  eventId: string;
  eventType: string;
  bookingId: number;
  payload: unknown;
  createdAt: Date;
  attempts: number;
};

async function claimDueEvents(limit: number, leaseSeconds: number): Promise<ClaimedEvent[]> {
  const due = db
    .select({ id: outboxEventsTable.id })
    .from(outboxEventsTable)
    .where(and(isNull(outboxEventsTable.sentAt), lte(outboxEventsTable.nextAttemptAt, sql`now()`)))
    .orderBy(asc(outboxEventsTable.id))
    .limit(limit)
    .for("update", { skipLocked: true });

  const claimed = await db
    .update(outboxEventsTable)
    .set({ attempts: sql`${outboxEventsTable.attempts} + 1`, nextAttemptAt: after(leaseSeconds) })
    .where(inArray(outboxEventsTable.id, due))
    .returning({
      id: outboxEventsTable.id,
      eventId: outboxEventsTable.eventId,
      eventType: outboxEventsTable.eventType,
      bookingId: outboxEventsTable.bookingId,
      payload: outboxEventsTable.payload,
      createdAt: outboxEventsTable.createdAt,
      attempts: outboxEventsTable.attempts,
    });
  return claimed.sort((a, b) => a.id - b.id);
}

export function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  // fetch reports "fetch failed", with the reason, such as ECONNREFUSED, in its cause.
  const cause: unknown = err.cause;
  const detail = cause instanceof Error ? cause.message : cause && typeof cause === "object" && "code" in cause ? String(cause.code) : "";
  return detail ? `${err.message}: ${detail}` : err.message;
}

async function send(event: ClaimedEvent, options: Resolved): Promise<SendOutcome | "stopped"> {
  const request = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    request.abort();
  }, options.requestTimeoutMs);
  const stop = () => request.abort();
  options.signal?.addEventListener("abort", stop, { once: true });

  try {
    const response = await options.fetch(`${options.serviceUrl}/deliveries`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${options.apiKey}`,
        "Content-Type": "application/json",
        "Idempotency-Key": event.eventId,
      },
      body: JSON.stringify(deliveryRequest(event)),
      // A redirect would carry the key to another address.
      redirect: "manual",
      signal: request.signal,
    });
    const replayed = response.headers.get("idempotent-replayed") === "true";
    return classifyResponse(response.status, await response.text(), replayed);
  } catch (err) {
    if (options.signal?.aborted) return "stopped";
    if (timedOut) return { kind: "retry", error: `no answer within ${options.requestTimeoutMs / 1000} s` };
    return { kind: "retry", error: describeError(err) };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", stop);
  }
}

function describe(event: ClaimedEvent): string {
  return `${event.eventType} for booking ${event.bookingId} (event ${event.eventId}, attempt ${event.attempts})`;
}

async function recordOutcome(event: ClaimedEvent, outcome: SendOutcome, options: Resolved): Promise<number> {
  if (outcome.kind === "sent") {
    await db
      .update(outboxEventsTable)
      .set({ sentAt: sql`now()`, deliveryId: outcome.deliveryId, lastError: null })
      .where(eq(outboxEventsTable.id, event.id));
    const replayed = outcome.replayed ? ", which the service already had" : "";
    console.info(`[Outbox] Sent ${describe(event)} as delivery ${outcome.deliveryId}${replayed}.`);
    return 0;
  }

  const delay = retryDelaySeconds(event.attempts, options.retryBaseSeconds, options.retryMaxSeconds);
  // An event another relay has sent in the meantime stays sent.
  await db
    .update(outboxEventsTable)
    .set({ nextAttemptAt: after(delay), lastError: outcome.error.slice(0, 500) })
    .where(and(eq(outboxEventsTable.id, event.id), isNull(outboxEventsTable.sentAt)));
  if (outcome.kind === "retry") {
    console.warn(`[Outbox] Could not send ${describe(event)}: ${outcome.error}. Trying again in ${delay} s.`);
  } else {
    console.error(
      `[Outbox] The delivery service refused ${describe(event)}: ${outcome.error}. ` +
        `This needs attention; trying again in ${delay} s.`
    );
  }
  return delay;
}

// Hands claimed events back unattempted, due when the failed one is retried.
async function release(events: ClaimedEvent[], delaySeconds: number): Promise<void> {
  if (events.length === 0) return;
  await db
    .update(outboxEventsTable)
    .set({ attempts: sql`${outboxEventsTable.attempts} - 1`, nextAttemptAt: after(delaySeconds) })
    .where(and(inArray(outboxEventsTable.id, events.map((event) => event.id)), isNull(outboxEventsTable.sentAt)));
}

export type RelayResult = { claimed: number; sent: number; failed: number };

/** One pass: claim the due events, oldest first, and send them one at a time. */
export async function relayOnce(options: RelayOptions): Promise<RelayResult> {
  const resolved = resolve(options);
  const events = await claimDueEvents(resolved.batchSize, resolved.leaseSeconds);
  const result: RelayResult = { claimed: events.length, sent: 0, failed: 0 };

  for (const [index, event] of events.entries()) {
    // Stopping: the remaining claims expire, and the events are sent later.
    if (resolved.signal?.aborted) break;
    const outcome = await send(event, resolved);
    if (outcome === "stopped") break;

    const delay = await recordOutcome(event, outcome, resolved);
    if (outcome.kind === "sent") {
      result.sent += 1;
      continue;
    }
    result.failed += 1;
    // The service is unavailable, or refuses the key: the other events would fail the same
    // way, so they wait with this one rather than each being tried and failed.
    if (outcome.kind === "retry" || outcome.allEvents) {
      await release(events.slice(index + 1), delay);
      break;
    }
  }
  return result;
}

export type OutboxRelay = { stop(): Promise<void> };

/** Relays in the background until stopped: a pass, then a pause, unless more are due. */
export function startOutboxRelay(options: RelayOptions & { pollIntervalMs?: number }): OutboxRelay {
  const pollIntervalMs = options.pollIntervalMs ?? 2000;
  const batchSize = options.batchSize ?? 10;
  const stopping = new AbortController();
  let endPause = () => {};

  const pause = (ms: number) =>
    new Promise<void>((done) => {
      const timer = setTimeout(done, ms);
      endPause = () => {
        clearTimeout(timer);
        done();
      };
    });

  const running = (async () => {
    while (!stopping.signal.aborted) {
      let wait = pollIntervalMs;
      try {
        const result = await relayOnce({ ...options, signal: stopping.signal });
        // A full batch, all sent: more may be due, so go on at once.
        if (result.claimed === batchSize && result.sent === batchSize) wait = 0;
      } catch (err) {
        console.error(`[Outbox] Could not read or update the outbox: ${describeError(err)}`);
        wait = Math.max(pollIntervalMs, 10_000);
      }
      if (wait > 0 && !stopping.signal.aborted) await pause(wait);
    }
  })();

  return {
    async stop() {
      stopping.abort();
      endPause();
      await running;
    },
  };
}

/** This version records an event with every booking change, so it needs migration 0008. */
export async function outboxTableExists(): Promise<boolean> {
  const result = await db.execute<{ exists: boolean }>(sql`SELECT to_regclass('public.outbox_events') IS NOT NULL AS exists`);
  return result.rows[0]?.exists === true;
}
