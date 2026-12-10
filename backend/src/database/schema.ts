import { sql } from "drizzle-orm";
import {
  bigserial,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";

export const carsTable = pgTable("cars", {
  id: serial("id").primaryKey(),
  make: varchar("make").notNull(),
  model: varchar("model").notNull(),
  year: integer("year").notNull(),
  color: varchar("color").notNull(),
  numberOfDoors: integer("number_of_doors").notNull(),
  pricePerDay: numeric("price_per_day").notNull(),
  available: boolean("available").notNull(),
  description: text("description"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
  imageUrl: text("image_url"),
});

export type InsertCar = typeof carsTable.$inferInsert;
export type SelectCar = typeof carsTable.$inferSelect;

export const usersTable = pgTable("users", {
  id: serial("id").primaryKey(),
  name: varchar("name").notNull(),
  email: varchar("email").notNull().unique(),
  password: varchar("password").notNull(),
  role: varchar("role", { enum: ["admin", "customer"] }).notNull().default("customer"),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => [
  check("users_role_check", sql`${t.role} IN ('admin', 'customer')`),
]);

export type InsertUser = typeof usersTable.$inferInsert;
export type SelectUser = typeof usersTable.$inferSelect;

export type BookingStatus = "pending_payment" | "confirmed" | "cancelled";
export type RefundStatus = "none" | "pending" | "succeeded" | "failed";

export const bookingsTable = pgTable(
  "bookings",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id")
      .notNull()
      .references(() => usersTable.id),
    carId: integer("car_id")
      .notNull()
      .references(() => carsTable.id),
    startDate: date("start_date").notNull(),
    endDate: date("end_date").notNull(),
    totalPrice: numeric("total_price").notNull(),
    status: varchar("status").$type<BookingStatus>().notNull().default("pending_payment"),
    stripeCheckoutSessionId: varchar("stripe_checkout_session_id"),
    stripePaymentIntentId: varchar("stripe_payment_intent_id"),
    stripeRefundId: varchar("stripe_refund_id"),
    refundStatus: varchar("refund_status").$type<RefundStatus>().notNull().default("none"),
    holdExpiresAt: timestamp("hold_expires_at"),
    createdAt: timestamp("created_at").defaultNow(),
  },
  (t) => [
    check("bookings_status_check", sql`${t.status} IN ('pending_payment', 'confirmed', 'cancelled')`),
    check("bookings_dates_check", sql`${t.endDate} >= ${t.startDate}`),
    check("bookings_refund_status_check", sql`${t.refundStatus} IN ('none', 'pending', 'succeeded', 'failed')`),
    index("bookings_car_id_dates_idx").on(t.carId, t.startDate, t.endDate),
    index("bookings_payment_intent_idx").on(t.stripePaymentIntentId),
  ]
);

export type InsertBooking = typeof bookingsTable.$inferInsert;
export type SelectBooking = typeof bookingsTable.$inferSelect;

export const bookingIdempotencyTable = pgTable(
  "booking_idempotency",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id")
      .notNull()
      .references(() => usersTable.id),
    idempotencyKey: varchar("idempotency_key", { length: 255 }).notNull(),
    requestHash: varchar("request_hash", { length: 255 }).notNull(),
    responseStatus: integer("response_status"),
    responseBody: jsonb("response_body"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("booking_idempotency_user_key_unique").on(t.userId, t.idempotencyKey),
  ]
);

export type InsertBookingIdempotency = typeof bookingIdempotencyTable.$inferInsert;
export type SelectBookingIdempotency = typeof bookingIdempotencyTable.$inferSelect;

export const stripeEventsTable = pgTable("stripe_events", {
  id: serial("id").primaryKey(),
  stripeEventId: varchar("stripe_event_id", { length: 255 }).notNull().unique(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export type InsertStripeEvent = typeof stripeEventsTable.$inferInsert;
export type SelectStripeEvent = typeof stripeEventsTable.$inferSelect;

export type BookingEventType = "booking.created" | "booking.confirmed" | "booking.cancelled" | "booking.rescheduled";

/**
 * The transactional outbox. A booking change and its event row are written in one
 * transaction, so an event exists exactly when the change committed. The relay
 * (services/outboxRelay.ts) sends each row to the webhook delivery service.
 * Times are timestamptz and compared in SQL, so the server's time zone never matters.
 */
export const outboxEventsTable = pgTable(
  "outbox_events",
  {
    // Also the event's sequence number: a booking's events get increasing ids in the
    // order they committed, because each change locks the booking row first.
    id: bigserial("id", { mode: "number" }).primaryKey(),
    // Sent as the Idempotency-Key, so a resend returns the same delivery.
    eventId: uuid("event_id").notNull().defaultRandom().unique(),
    eventType: varchar("event_type", { length: 100 }).$type<BookingEventType>().notNull(),
    bookingId: integer("booking_id")
      .notNull()
      .references(() => bookingsTable.id),
    payload: jsonb("payload").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).defaultNow().notNull(),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    // The delivery service's id for the stored event, once it accepted it.
    deliveryId: uuid("delivery_id"),
    lastError: text("last_error"),
  },
  (t) => [
    check("outbox_events_attempts_check", sql`${t.attempts} >= 0`),
    // What the relay asks for: unsent events that are due.
    index("outbox_events_due_idx").on(t.nextAttemptAt).where(sql`${t.sentAt} IS NULL`),
    index("outbox_events_booking_id_idx").on(t.bookingId),
  ]
);

export type InsertOutboxEvent = typeof outboxEventsTable.$inferInsert;
export type SelectOutboxEvent = typeof outboxEventsTable.$inferSelect;
