import { eq } from "drizzle-orm";
import { db } from "../database/db.js";
import { bookingsTable, carsTable, outboxEventsTable } from "../database/schema.js";
import { CURRENCY } from "../utils/bookingRules.js";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type CancellationReason =
  | "cancelled_by_customer"
  | "cancelled_by_admin"
  // Stripe ended the Checkout Session unpaid, and with it the hold.
  | "checkout_expired"
  // A delayed payment method, such as a bank debit, failed after checkout.
  | "payment_failed"
  // The payment page could not be created, so the booking could never be paid.
  | "checkout_failed"
  // The payment arrived after the hold lapsed and another booking took the dates. It is refunded.
  | "dates_taken";

export type BookingEvent =
  | { type: "booking.created" }
  | { type: "booking.confirmed" }
  | { type: "booking.cancelled"; reason: CancellationReason }
  | { type: "booking.rescheduled"; previous: { startDate: string; endDate: string } };

/**
 * Records a booking event in the caller's transaction, after the change it reports, so the
 * event commits or rolls back with the change. The payload is the booking as this
 * transaction leaves it. Customers appear by id only: no names or emails leave CarRental.
 */
export async function recordBookingEvent(tx: Tx, bookingId: number, event: BookingEvent): Promise<void> {
  const [row] = await tx
    .select({
      id: bookingsTable.id,
      status: bookingsTable.status,
      refundStatus: bookingsTable.refundStatus,
      userId: bookingsTable.userId,
      carId: bookingsTable.carId,
      startDate: bookingsTable.startDate,
      endDate: bookingsTable.endDate,
      totalPrice: bookingsTable.totalPrice,
      make: carsTable.make,
      model: carsTable.model,
      year: carsTable.year,
    })
    .from(bookingsTable)
    .innerJoin(carsTable, eq(bookingsTable.carId, carsTable.id))
    .where(eq(bookingsTable.id, bookingId))
    .limit(1);
  if (!row) throw new Error(`Cannot record ${event.type}: booking ${bookingId} does not exist`);

  const { type, ...details } = event;
  await tx.insert(outboxEventsTable).values({
    eventType: type,
    bookingId,
    payload: {
      booking: {
        id: row.id,
        status: row.status,
        refundStatus: row.refundStatus,
        userId: row.userId,
        carId: row.carId,
        startDate: row.startDate,
        endDate: row.endDate,
        totalPrice: row.totalPrice,
        currency: CURRENCY,
      },
      car: { id: row.carId, make: row.make, model: row.model, year: row.year },
      ...details,
    },
  });
}
