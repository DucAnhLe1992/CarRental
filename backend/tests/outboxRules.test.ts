import { describe, expect, it } from "vitest";
import { classifyResponse, deliveryRequest, relaySettingsFromEnv, retryDelaySeconds } from "../src/utils/outboxRules.js";

const DELIVERY_ID = "885ff27c-90ae-421d-b8e3-1699e1c43318";

describe("relay settings", () => {
  it("are off without either variable, and refused with only one", () => {
    expect(relaySettingsFromEnv({})).toEqual({ enabled: false });
    expect(relaySettingsFromEnv({ WEBHOOK_SERVICE_URL: "https://wds.example" })).toMatchObject({
      enabled: false,
      problem: expect.stringContaining("both"),
    });
  });

  it("send the key over https, or plain http to this machine only", () => {
    const key = { WEBHOOK_SERVICE_API_KEY: "wds_key" };
    expect(relaySettingsFromEnv({ ...key, WEBHOOK_SERVICE_URL: "https://wds.example/" })).toEqual({
      enabled: true,
      settings: { serviceUrl: "https://wds.example", apiKey: "wds_key" },
    });
    expect(relaySettingsFromEnv({ ...key, WEBHOOK_SERVICE_URL: "http://127.0.0.1:8000" })).toMatchObject({ enabled: true });
    expect(relaySettingsFromEnv({ ...key, WEBHOOK_SERVICE_URL: "http://wds.example" })).toMatchObject({
      enabled: false,
      problem: expect.stringContaining("https://"),
    });
  });
});

describe("what an answer means", () => {
  it("is sent only when the service names the stored delivery", () => {
    const body = JSON.stringify({ delivery_id: DELIVERY_ID });
    expect(classifyResponse(202, body)).toEqual({ kind: "sent", deliveryId: DELIVERY_ID, replayed: false });
    // A repeated Idempotency-Key: the delivery stored the first time, marked Idempotent-Replayed.
    expect(classifyResponse(202, body, true)).toEqual({ kind: "sent", deliveryId: DELIVERY_ID, replayed: true });
    // A 2xx from something else, such as a wrong address, is not taken for success.
    expect(classifyResponse(200, "<html>Welcome</html>")).toMatchObject({ kind: "needs_attention", allEvents: true });
  });

  it("is worth retrying when the service is down, asleep or busy", () => {
    for (const status of [408, 429, 500, 502, 503, 504]) {
      expect(classifyResponse(status, "")).toMatchObject({ kind: "retry" });
    }
  });

  it("needs attention when the request is refused, for every event when the key or the address is wrong", () => {
    for (const status of [301, 401, 403, 404]) {
      expect(classifyResponse(status, "")).toMatchObject({ kind: "needs_attention", allEvents: true });
    }
    for (const status of [409, 413, 422]) {
      expect(classifyResponse(status, "")).toMatchObject({ kind: "needs_attention", allEvents: false });
    }
  });
});

it("waits twice as long after each failed attempt, up to an hour", () => {
  expect([1, 2, 3, 4].map((attempts) => retryDelaySeconds(attempts))).toEqual([10, 20, 40, 80]);
  expect(retryDelaySeconds(12)).toBe(3600);
  expect(retryDelaySeconds(5000)).toBe(3600);
});

it("sends the event's id, its sequence and the time it happened with the payload", () => {
  const createdAt = new Date("2026-12-10T19:20:00.123Z");
  const request = deliveryRequest({
    id: 17,
    eventId: "6f1c2d0e-8b7a-4c55-9d2e-0a1b2c3d4e5f",
    eventType: "booking.confirmed",
    createdAt,
    payload: { booking: { id: 42, status: "confirmed" } },
  });

  expect(request).toEqual({
    event_type: "booking.confirmed",
    data: {
      eventId: "6f1c2d0e-8b7a-4c55-9d2e-0a1b2c3d4e5f",
      sequence: 17,
      occurredAt: "2026-12-10T19:20:00.123Z",
      booking: { id: 42, status: "confirmed" },
    },
  });
});
