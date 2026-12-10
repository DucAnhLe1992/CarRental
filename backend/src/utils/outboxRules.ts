/**
 * Pure rules of the outbox relay (services/outboxRelay.ts): its settings, the request it
 * sends to the webhook delivery service, what each answer means, and when to try again.
 */

export type RelaySettings = {
  // The delivery service's address, such as https://webhook-delivery.onrender.com
  serviceUrl: string;
  // The `carrental` producer's API key (wds_...), from `webhook-admin create-producer`.
  apiKey: string;
};

export type RelayConfig = { enabled: true; settings: RelaySettings } | { enabled: false; problem?: string };

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function relaySettingsFromEnv(env: NodeJS.ProcessEnv = process.env): RelayConfig {
  const serviceUrl = env.WEBHOOK_SERVICE_URL?.trim();
  const apiKey = env.WEBHOOK_SERVICE_API_KEY?.trim();
  if (!serviceUrl && !apiKey) return { enabled: false };
  if (!serviceUrl || !apiKey) {
    return { enabled: false, problem: "set both WEBHOOK_SERVICE_URL and WEBHOOK_SERVICE_API_KEY, or neither." };
  }

  let url: URL;
  try {
    url = new URL(serviceUrl);
  } catch {
    return { enabled: false, problem: "WEBHOOK_SERVICE_URL is not a valid URL." };
  }
  // The API key goes with every request, so it must not cross the internet unencrypted.
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname))) {
    return { enabled: false, problem: "WEBHOOK_SERVICE_URL must start with https:// (http:// only for this machine)." };
  }
  return { enabled: true, settings: { serviceUrl: serviceUrl.replace(/\/+$/, ""), apiKey } };
}

export type OutboxEventToSend = {
  id: number;
  eventId: string;
  eventType: string;
  createdAt: Date;
  payload: unknown;
};

// The body of POST /deliveries. `sequence` orders one booking's events: the delivery
// service may deliver them out of order, so a receiver keeps the highest it has seen.
export function deliveryRequest(event: OutboxEventToSend): { event_type: string; data: Record<string, unknown> } {
  return {
    event_type: event.eventType,
    data: {
      eventId: event.eventId,
      sequence: event.id,
      occurredAt: event.createdAt.toISOString(),
      ...(event.payload as Record<string, unknown>),
    },
  };
}

export type SendOutcome =
  // Stored by the delivery service. `replayed`: it already had this event, from an earlier
  // attempt whose answer was lost, and returned the same delivery (Idempotent-Replayed: true).
  | { kind: "sent"; deliveryId: string; replayed: boolean }
  // Not now: the service is down, asleep, busy or restarting. Retrying will work.
  | { kind: "retry"; error: string }
  // Refused: a wrong or revoked key, a key reused for another event, an event too large or
  // invalid. Retrying alone will not help, so someone must look. `allEvents`: the problem is
  // the key, so every other event would be refused too.
  | { kind: "needs_attention"; error: string; allEvents: boolean };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function deliveryIdIn(body: string): string | null {
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === "object" && "delivery_id" in parsed) {
      const id = parsed.delivery_id;
      if (typeof id === "string" && UUID_RE.test(id)) return id;
    }
  } catch {
    // Not JSON: not an answer from the delivery service.
  }
  return null;
}

export function classifyResponse(status: number, body: string, replayed = false): SendOutcome {
  const answer = `HTTP ${status}: ${body.slice(0, 300)}`;
  if (status === 200 || status === 202) {
    const deliveryId = deliveryIdIn(body);
    if (deliveryId) return { kind: "sent", deliveryId, replayed };
    return {
      kind: "needs_attention",
      error: `${answer} has no delivery_id. Is WEBHOOK_SERVICE_URL the delivery service?`,
      allEvents: true,
    };
  }
  if (status === 408 || status === 429 || status >= 500) return { kind: "retry", error: answer };
  // 3xx (redirects are not followed, so the key never goes elsewhere), 401, 403, 404: the
  // address or the key is wrong. 409, 413, 422: this event is.
  const allEvents = status < 400 || status === 401 || status === 403 || status === 404;
  return { kind: "needs_attention", error: answer, allEvents };
}

// 10 s, 20 s, 40 s... up to an hour. Events are never given up: a relay that cannot send keeps
// them, and a fixed key or a recovered service gets them all through.
export function retryDelaySeconds(attempts: number, baseSeconds = 10, maxSeconds = 3600): number {
  return Math.min(baseSeconds * 2 ** Math.max(0, attempts - 1), maxSeconds);
}
