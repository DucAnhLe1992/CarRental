import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../src/database/db.js";
import { bookingsTable } from "../../src/database/schema.js";
import { stripeMock } from "./stripeMock.js";
import {
  checkoutCompletedEvent,
  checkoutExpiredEvent,
  createCar,
  futureDate,
  outboxEvents,
  resetDatabase,
  sendWebhook,
  signUp,
  type Agent,
} from "./helpers.js";

vi.mock("../../src/services/paymentService.js", async () => (await import("./stripeMock.js")).stripeMock);

let admin: Agent;
let carId: number;

beforeEach(async () => {
  await resetDatabase();
  vi.clearAllMocks();
  admin = (await signUp("admin")).agent;
  carId = await createCar(admin, { pricePerDay: 40, make: "Volvo", model: "XC40", year: 2024 });
});

async function book(agent: Agent, start: number, end: number) {
  return agent.post("/bookings").send({ carId, startDate: futureDate(start), endDate: futureDate(end) });
}

async function sessionOf(bookingId: number): Promise<string> {
  const [row] = await db
    .select({ sessionId: bookingsTable.stripeCheckoutSessionId })
    .from(bookingsTable)
    .where(eq(bookingsTable.id, bookingId));
  return row.sessionId as string;
}

async function pay(bookingId: number, eventId = `evt_paid_${bookingId}`) {
  return sendWebhook(checkoutCompletedEvent(eventId, await sessionOf(bookingId), bookingId, `pi_test_${bookingId}`));
}

async function eventsOf(bookingId: number) {
  return (await outboxEvents()).filter((event) => event.bookingId === bookingId);
}

describe("booking events", () => {
  it("records booking.created with the booking and its car, and nothing personal", async () => {
    const { agent, userId, email } = await signUp();
    const { body } = await book(agent, 10, 12);

    const [event] = await outboxEvents();
    expect(event).toMatchObject({ eventType: "booking.created", bookingId: body.booking.id, attempts: 0, sentAt: null });
    expect(event.payload).toEqual({
      booking: {
        id: body.booking.id,
        status: "pending_payment",
        refundStatus: "none",
        userId,
        carId,
        startDate: futureDate(10),
        endDate: futureDate(12),
        totalPrice: "120.00",
        currency: "usd",
      },
      car: { id: carId, make: "Volvo", model: "XC40", year: 2024 },
    });
    expect(JSON.stringify(event.payload)).not.toContain(email);
  });

  it("records nothing for a booking that is refused", async () => {
    const first = await signUp();
    const second = await signUp();
    expect((await book(first.agent, 10, 14)).status).toBe(201);
    expect((await book(second.agent, 12, 16)).status).toBe(409);

    expect((await outboxEvents()).map((event) => event.eventType)).toEqual(["booking.created"]);
  });

  it("records booking.confirmed once, however often Stripe sends the payment", async () => {
    const { agent } = await signUp();
    const { body } = await book(agent, 10, 11);
    await pay(body.booking.id, "evt_dup");
    await pay(body.booking.id, "evt_dup");

    const events = await eventsOf(body.booking.id);
    expect(events.map((event) => event.eventType)).toEqual(["booking.created", "booking.confirmed"]);
    expect(events[1].payload).toMatchObject({ booking: { status: "confirmed" } });
  });

  it("records who cancelled, and whether a refund is under way", async () => {
    const customer = await signUp();
    const unpaid = (await book(customer.agent, 10, 11)).body.booking.id as number;
    const paid = (await book(customer.agent, 20, 21)).body.booking.id as number;
    await pay(paid);

    expect((await customer.agent.post(`/bookings/${unpaid}/cancel`)).status).toBe(200);
    expect((await admin.post(`/bookings/${paid}/cancel`)).status).toBe(200);
    // Cancelling again changes nothing, and reports nothing.
    expect((await customer.agent.post(`/bookings/${unpaid}/cancel`)).status).toBe(409);

    const [unpaidCancelled] = (await eventsOf(unpaid)).slice(1);
    expect(unpaidCancelled).toMatchObject({
      eventType: "booking.cancelled",
      payload: { reason: "cancelled_by_customer", booking: { status: "cancelled", refundStatus: "none" } },
    });
    expect((await eventsOf(unpaid)).length).toBe(2);
    expect((await eventsOf(paid)).at(-1)).toMatchObject({
      eventType: "booking.cancelled",
      payload: { reason: "cancelled_by_admin", booking: { status: "cancelled", refundStatus: "pending" } },
    });
  });

  it("records an expired checkout, but not the expiry of a session the booking no longer uses", async () => {
    const { agent } = await signUp();
    const { body } = await book(agent, 10, 11);
    const bookingId = body.booking.id as number;

    await sendWebhook(checkoutExpiredEvent("evt_old", "cs_replaced_long_ago", bookingId));
    expect((await eventsOf(bookingId)).length).toBe(1);

    await sendWebhook(checkoutExpiredEvent("evt_expired", await sessionOf(bookingId), bookingId));
    expect((await eventsOf(bookingId)).at(-1)).toMatchObject({
      eventType: "booking.cancelled",
      payload: { reason: "checkout_expired", booking: { status: "cancelled" } },
    });
  });

  it("records booking.rescheduled with the previous dates, and nothing when the dates stay", async () => {
    const { agent } = await signUp();
    const { body } = await book(agent, 10, 12);
    const bookingId = body.booking.id as number;
    await pay(bookingId);

    expect((await agent.put(`/bookings/${bookingId}`).send({ startDate: futureDate(20), endDate: futureDate(22) })).status).toBe(200);
    expect((await agent.put(`/bookings/${bookingId}`).send({ startDate: futureDate(20), endDate: futureDate(22) })).status).toBe(200);

    const events = await eventsOf(bookingId);
    expect(events.map((event) => event.eventType)).toEqual(["booking.created", "booking.confirmed", "booking.rescheduled"]);
    expect(events[2].payload).toMatchObject({
      booking: { startDate: futureDate(20), endDate: futureDate(22) },
      previous: { startDate: futureDate(10), endDate: futureDate(12) },
    });
  });

  it("records a payment that came after the dates were taken as a cancellation with a refund", async () => {
    const late = await signUp();
    const prompt = await signUp();
    const { body } = await book(late.agent, 10, 12);
    const bookingId = body.booking.id as number;
    // The hold lapses while the customer is still on the payment page, and someone else books.
    await db.update(bookingsTable).set({ holdExpiresAt: new Date(Date.now() - 60_000) }).where(eq(bookingsTable.id, bookingId));
    expect((await book(prompt.agent, 10, 12)).status).toBe(201);

    await pay(bookingId);

    expect((await eventsOf(bookingId)).at(-1)).toMatchObject({
      eventType: "booking.cancelled",
      payload: { reason: "dates_taken", booking: { status: "cancelled", refundStatus: "pending" } },
    });
  });

  it("records a booking whose payment page could not be created as cancelled", async () => {
    vi.spyOn(console, "error").mockImplementationOnce(() => {});
    stripeMock.createCheckoutSession.mockRejectedValueOnce(new Error("Stripe is unreachable"));
    const { agent } = await signUp();
    expect((await book(agent, 10, 11)).status).toBe(502);

    const events = await outboxEvents();
    expect(events.map((event) => [event.eventType, (event.payload as { reason?: string }).reason])).toEqual([
      ["booking.created", undefined],
      ["booking.cancelled", "checkout_failed"],
    ]);
  });

  it("numbers one booking's events in the order they happened", async () => {
    const { agent } = await signUp();
    const { body } = await book(agent, 10, 12);
    const bookingId = body.booking.id as number;
    await pay(bookingId);
    await agent.put(`/bookings/${bookingId}`).send({ startDate: futureDate(30), endDate: futureDate(32) });
    await agent.post(`/bookings/${bookingId}/cancel`);

    const events = await eventsOf(bookingId);
    expect(events.map((event) => event.eventType)).toEqual([
      "booking.created",
      "booking.confirmed",
      "booking.rescheduled",
      "booking.cancelled",
    ]);
    const ids = events.map((event) => event.id);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
  });
});

describe("a booking change and its event are one transaction", () => {
  // The outbox refuses every event, as a full disk or a bug in the event code would.
  async function breakTheOutbox() {
    await db.execute(sql.raw(`
      CREATE OR REPLACE FUNCTION refuse_outbox_events() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'the outbox refuses events'; END $$`));
    await db.execute(sql.raw(
      "CREATE TRIGGER refuse_outbox_events BEFORE INSERT ON outbox_events FOR EACH ROW EXECUTE FUNCTION refuse_outbox_events()"
    ));
  }

  async function repairTheOutbox() {
    await db.execute(sql.raw("DROP TRIGGER IF EXISTS refuse_outbox_events ON outbox_events"));
    await db.execute(sql.raw("DROP FUNCTION IF EXISTS refuse_outbox_events()"));
  }

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(async () => {
    await repairTheOutbox();
    vi.mocked(console.error).mockRestore();
  });

  it("a booking whose event cannot be recorded is not made", async () => {
    const { agent } = await signUp();
    await breakTheOutbox();

    expect((await book(agent, 10, 11)).status).toBe(500);
    expect(await db.select().from(bookingsTable)).toEqual([]);
  });

  it("a cancellation whose event cannot be recorded does not happen, and starts no refund", async () => {
    const { agent } = await signUp();
    const { body } = await book(agent, 10, 11);
    await pay(body.booking.id);
    await breakTheOutbox();

    expect((await agent.post(`/bookings/${body.booking.id}/cancel`)).status).toBe(500);
    expect((await agent.get(`/bookings/${body.booking.id}`)).body).toMatchObject({ status: "confirmed", refundStatus: "none" });
    expect(stripeMock.refundPayment).not.toHaveBeenCalled();
  });

  it("a payment whose event cannot be recorded is left for Stripe to send again", async () => {
    const { agent } = await signUp();
    const { body } = await book(agent, 10, 11);
    await breakTheOutbox();

    expect((await pay(body.booking.id, "evt_retried")).status).toBe(500);
    expect((await agent.get(`/bookings/${body.booking.id}`)).body.status).toBe("pending_payment");

    await repairTheOutbox();
    const redelivered = await pay(body.booking.id, "evt_retried");
    expect(redelivered.body).toEqual({ received: true, duplicate: false });
    expect((await eventsOf(body.booking.id)).map((event) => event.eventType)).toEqual(["booking.created", "booking.confirmed"]);
  });
});
