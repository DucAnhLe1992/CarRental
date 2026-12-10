import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { isNull, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { db } from "../../src/database/db.js";
import { outboxEventsTable } from "../../src/database/schema.js";
import { outboxTableExists, relayOnce, startOutboxRelay, type RelayOptions } from "../../src/services/outboxRelay.js";
import { createCar, futureDate, outboxEvents, resetDatabase, signUp, type Agent } from "./helpers.js";

vi.mock("../../src/services/paymentService.js", async () => (await import("./stripeMock.js")).stripeMock);

// How the fake delivery service answers the next request: as the real one does ("accept":
// 202 with a new delivery, or 202 with the same one and Idempotent-Replayed: true for a
// repeated Idempotency-Key), slowly, with a scripted status, or by storing the event and
// dropping the connection before answering.
type Answer = "accept" | "drop" | { acceptAfterMs: number } | { status: number; body?: unknown };

type Received = {
  authorization?: string;
  idempotencyKey: string;
  body: { event_type: string; data: Record<string, unknown> };
};

async function fakeDeliveryService() {
  const received: Received[] = [];
  const script: Answer[] = [];
  const stored = new Map<string, string>();

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", async () => {
      const idempotencyKey = String(req.headers["idempotency-key"]);
      received.push({
        authorization: req.headers.authorization,
        idempotencyKey,
        body: JSON.parse(Buffer.concat(chunks).toString()),
      });
      const answer = script.shift() ?? "accept";
      if (typeof answer === "object" && "status" in answer) {
        res.writeHead(answer.status, { "Content-Type": "application/json" }).end(JSON.stringify(answer.body ?? {}));
        return;
      }
      const known = stored.get(idempotencyKey);
      const deliveryId = known ?? randomUUID();
      stored.set(idempotencyKey, deliveryId);
      if (answer === "drop") {
        req.socket.destroy();
        return;
      }
      if (typeof answer === "object") await new Promise((done) => setTimeout(done, answer.acceptAfterMs));
      res
        .writeHead(202, { "Content-Type": "application/json", ...(known ? { "Idempotent-Replayed": "true" } : {}) })
        .end(JSON.stringify({ delivery_id: deliveryId }));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    received,
    script,
    stored,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

const API_KEY = "wds_test_relay_key";
let service: Awaited<ReturnType<typeof fakeDeliveryService>>;
let customer: Agent;
let carId: number;
let logs: MockInstance[];

beforeEach(async () => {
  await resetDatabase();
  vi.clearAllMocks();
  logs = (["info", "warn", "error"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
  const admin = (await signUp("admin")).agent;
  carId = await createCar(admin);
  customer = (await signUp()).agent;
  service = await fakeDeliveryService();
});

afterEach(async () => {
  await service.close();
  for (const log of logs) log.mockRestore();
});

function relay(options: Partial<RelayOptions> = {}) {
  return relayOnce({ serviceUrl: service.url, apiKey: API_KEY, ...options });
}

// Each booking records one event, booking.created.
async function bookings(count: number): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    const response = await customer.post("/bookings").send({ carId, startDate: futureDate(10 + 3 * index), endDate: futureDate(11 + 3 * index) });
    expect(response.status).toBe(201);
  }
}

async function makeDue(): Promise<void> {
  await db.update(outboxEventsTable).set({ nextAttemptAt: sql`now()` }).where(isNull(outboxEventsTable.sentAt));
}

async function due(): Promise<number> {
  const result = await db.execute<{ due: number }>(
    sql`SELECT count(*)::int AS due FROM outbox_events WHERE sent_at IS NULL AND next_attempt_at <= now()`
  );
  return result.rows[0].due;
}

describe("the outbox relay", () => {
  it("sends each event once, with its id as the Idempotency-Key, and marks it sent", async () => {
    await bookings(2);
    const [first] = await outboxEvents();

    expect(await relay()).toEqual({ claimed: 2, sent: 2, failed: 0 });
    expect(await relay()).toEqual({ claimed: 0, sent: 0, failed: 0 });

    expect(service.received).toHaveLength(2);
    expect(service.received[0]).toMatchObject({
      authorization: `Bearer ${API_KEY}`,
      idempotencyKey: first.eventId,
      body: {
        event_type: "booking.created",
        data: {
          eventId: first.eventId,
          sequence: first.id,
          occurredAt: first.createdAt.toISOString(),
          booking: { status: "pending_payment" },
        },
      },
    });
    for (const event of await outboxEvents()) {
      expect(event).toMatchObject({ attempts: 1, lastError: null, deliveryId: service.stored.get(event.eventId) });
      expect(event.sentAt).toBeInstanceOf(Date);
    }
  });

  it("keeps an event the service cannot take now, and sends it later with the same key", async () => {
    await bookings(1);
    service.script.push({ status: 503, body: { detail: "Storage is unavailable or too busy. Retry later." } });

    expect(await relay()).toEqual({ claimed: 1, sent: 0, failed: 1 });
    const [waiting] = await outboxEvents();
    expect(waiting).toMatchObject({ sentAt: null, attempts: 1, lastError: expect.stringContaining("HTTP 503") });
    // Not due again until its retry, about 10 s later.
    expect(await due()).toBe(0);
    expect(await relay()).toEqual({ claimed: 0, sent: 0, failed: 0 });

    await makeDue();
    expect(await relay()).toEqual({ claimed: 1, sent: 1, failed: 0 });
    expect(service.received.map((request) => request.idempotencyKey)).toEqual([waiting.eventId, waiting.eventId]);
    expect((await outboxEvents())[0]).toMatchObject({ attempts: 2, lastError: null });
  });

  it("takes a refused connection and a missing answer for an outage", async () => {
    await bookings(1);
    // A port nothing listens on any more. (fetch refuses some ports outright, such as 1.)
    const vacated = http.createServer();
    await new Promise<void>((done) => vacated.listen(0, "127.0.0.1", done));
    const { port } = vacated.address() as AddressInfo;
    await new Promise<void>((done) => vacated.close(() => done()));

    expect(await relayOnce({ serviceUrl: `http://127.0.0.1:${port}`, apiKey: API_KEY })).toMatchObject({ failed: 1 });
    expect((await outboxEvents())[0].lastError).toContain("ECONNREFUSED");

    await makeDue();
    service.script.push({ acceptAfterMs: 1000 });
    expect(await relay({ requestTimeoutMs: 200 })).toMatchObject({ failed: 1 });
    expect((await outboxEvents())[0].lastError).toBe("no answer within 0.2 s");
  });

  it("stops at the first sign of an outage, so the other events wait with it", async () => {
    await bookings(3);
    service.script.push({ status: 502 });

    expect(await relay()).toEqual({ claimed: 3, sent: 0, failed: 1 });
    expect(service.received).toHaveLength(1);
    // The two left untried get their claim back, uncounted, and wait for the same retry.
    expect((await outboxEvents()).map((event) => event.attempts)).toEqual([1, 0, 0]);
    expect(await due()).toBe(0);
  });

  it("reports a refused event for attention, and goes on with the others", async () => {
    await bookings(2);
    service.script.push({ status: 422, body: { detail: "data must be an object" } });

    expect(await relay()).toEqual({ claimed: 2, sent: 1, failed: 1 });
    const [refused, sent] = await outboxEvents();
    expect(refused).toMatchObject({ sentAt: null, lastError: expect.stringContaining("HTTP 422") });
    expect(sent.sentAt).toBeInstanceOf(Date);
    expect(String(vi.mocked(console.error).mock.calls[0][0])).toContain("needs attention");
  });

  it("stops when the key is refused, since every event would be", async () => {
    await bookings(2);
    service.script.push({ status: 401, body: { detail: "Missing or invalid API key" } });

    expect(await relay()).toEqual({ claimed: 2, sent: 0, failed: 1 });
    expect(service.received).toHaveLength(1);
    expect((await outboxEvents()).map((event) => event.attempts)).toEqual([1, 0]);
  });

  it("does not take another service's 2xx for a stored delivery", async () => {
    await bookings(1);
    service.script.push({ status: 200, body: "<html>Welcome</html>" });

    expect(await relay()).toMatchObject({ sent: 0, failed: 1 });
    expect((await outboxEvents())[0]).toMatchObject({ sentAt: null, lastError: expect.stringContaining("no delivery_id") });
  });

  it("sends an event again when its answer was lost, and gets back the delivery already stored", async () => {
    await bookings(1);
    service.script.push("drop");

    expect(await relay()).toMatchObject({ failed: 1 });
    const [event] = await outboxEvents();
    const storedDelivery = service.stored.get(event.eventId);
    expect(storedDelivery).toBeDefined();

    await makeDue();
    expect(await relay()).toMatchObject({ sent: 1 });
    expect((await outboxEvents())[0].deliveryId).toBe(storedDelivery);
    expect(String(vi.mocked(console.info).mock.calls.at(-1)?.[0])).toContain("already had");
  });

  it("never lets two relays send the same event at the same time", async () => {
    await bookings(6);
    service.script.push(...Array.from({ length: 6 }, () => ({ acceptAfterMs: 200 })));

    const results = await Promise.all([relay({ batchSize: 3 }), relay({ batchSize: 3 })]);

    expect(results.map((result) => result.sent)).toEqual([3, 3]);
    const keys = service.received.map((request) => request.idempotencyKey);
    expect(new Set(keys).size).toBe(6);
  });

  it("runs in the background until stopped", async () => {
    const running = startOutboxRelay({ serviceUrl: service.url, apiKey: API_KEY, pollIntervalMs: 20 });
    await bookings(1);

    await vi.waitFor(() => expect(service.received).toHaveLength(1), { timeout: 5000 });
    await running.stop();
    expect((await outboxEvents())[0].sentAt).toBeInstanceOf(Date);
  });

  it("lets the server see whether migration 0008 ran", async () => {
    expect(await outboxTableExists()).toBe(true);
    await db.execute(sql.raw("ALTER TABLE outbox_events RENAME TO outbox_events_moved"));
    try {
      expect(await outboxTableExists()).toBe(false);
    } finally {
      await db.execute(sql.raw("ALTER TABLE outbox_events_moved RENAME TO outbox_events"));
    }
  });
});
