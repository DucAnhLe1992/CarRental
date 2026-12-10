import "dotenv/config";
import app from "./app.js";
import { describeError, outboxTableExists, startOutboxRelay } from "./services/outboxRelay.js";
import { relaySettingsFromEnv } from "./utils/outboxRules.js";

function parsePort(value: string | undefined): number | undefined {
  if (!value) {
    return undefined;
  }

  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    return undefined;
  }

  return parsed;
}

function getPortFromArgs(args: string[]): number | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];

    if (token === "--port" || token === "-p") {
      return parsePort(args[index + 1]);
    }

    if (token.startsWith("--port=")) {
      return parsePort(token.split("=")[1]);
    }

    if (token.startsWith("-p=")) {
      return parsePort(token.split("=")[1]);
    }
  }

  return undefined;
}

const PREFERRED_PORT =
  getPortFromArgs(process.argv.slice(2)) ??
  parsePort(process.env.PORT) ??
  3000;

function startServer(port: number): void {
  const server = app.listen(port);

  server.once("listening", () => {
    console.log(`Server is running on http://localhost:${port}`);
  });

  server.once("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      const next = port + 1;
      console.warn(`Port ${port} is in use, trying ${next}…`);
      server.close();
      startServer(next);
    } else {
      console.error("Failed to start server:", err.message);
      process.exit(1);
    }
  });
}

// Every booking change records an event in outbox_events, so this version cannot serve a
// database without that table: bookings would fail. It refuses to start instead, and on
// Render the previous version keeps serving. A database it cannot reach does not stop it.
async function checkSchema(): Promise<void> {
  const timeout = new Promise<"timeout">((done) => setTimeout(done, 10_000, "timeout").unref());
  try {
    const ready = await Promise.race([outboxTableExists(), timeout]);
    if (ready === false) {
      console.error(
        "[Startup] The database has no outbox_events table. Run `npm run db:migrate` (migration 0008) first."
      );
      process.exit(1);
    }
    if (ready === "timeout") console.warn("[Startup] The database did not answer within 10 s; starting anyway.");
  } catch (err) {
    console.warn(`[Startup] Could not check the database schema (${describeError(err)}); starting anyway.`);
  }
}

function startRelay(): void {
  const config = relaySettingsFromEnv();
  if (config.enabled) {
    startOutboxRelay(config.settings);
    console.log(`[Outbox] Sending booking events to ${config.settings.serviceUrl}.`);
  } else if (config.problem) {
    console.error(`[Outbox] Not sending booking events: ${config.problem} They wait in outbox_events.`);
  } else {
    console.log("[Outbox] WEBHOOK_SERVICE_URL is not set: booking events wait in outbox_events.");
  }
}

await checkSchema();
startServer(PREFERRED_PORT);
startRelay();
