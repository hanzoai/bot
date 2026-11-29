import { afterEach, describe, expect, it, vi } from "vitest";
import { computeNextRunAtMs } from "./schedule.js";
import { CronService } from "./service.js";
import {
  createCronStoreHarness,
  createNoopLogger,
  installCronTestHooks,
} from "./service.test-harness.js";

const logger = createNoopLogger();
const { makeStorePath } = createCronStoreHarness({ prefix: "bot-cron-status-tz-" });
installCronTestHooks({ logger });

function createCronService(storePath: string) {
  return new CronService({
    storePath,
    cronEnabled: true,
    log: logger,
    enqueueSystemEvent: vi.fn(),
    requestHeartbeatNow: vi.fn(),
    runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
  });
}

// A cron routine saved without `tz` fires in the gateway host's zone. A client
// (CLI, macOS app, a workflow editor) renders `state.nextRunAtMs` in ITS own
// zone, so without the gateway saying which zone it evaluated, "09:00 daily"
// cannot be shown as the trigger the user actually configured.
describe("CronService.status timezone", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("reports the zone a tz-less cron schedule is evaluated in", async () => {
    vi.stubEnv("TZ", "Pacific/Chatham");
    const { storePath } = await makeStorePath();
    const cron = createCronService(storePath);
    await cron.start();

    try {
      const job = await cron.add({
        name: "daily-digest",
        enabled: true,
        schedule: { kind: "cron", expr: "0 9 * * *", staggerMs: 0 },
        sessionTarget: "main",
        wakeMode: "next-heartbeat",
        payload: { kind: "systemEvent", text: "digest" },
      });

      const status = await cron.status();
      expect(status.timezone).toBe("Pacific/Chatham");

      // The reported zone is the one the scheduler actually used: pinning the
      // same schedule to it yields the identical next run.
      const nextRunAtMs = job.state.nextRunAtMs;
      expect(typeof nextRunAtMs).toBe("number");
      const pinned = computeNextRunAtMs(
        { kind: "cron", expr: "0 9 * * *", tz: status.timezone },
        job.createdAtMs,
      );
      expect(pinned).toBe(nextRunAtMs);
      expect(
        new Intl.DateTimeFormat("en-GB", {
          timeZone: status.timezone,
          hour: "2-digit",
          minute: "2-digit",
        }).format(new Date(nextRunAtMs!)),
      ).toBe("09:00");
    } finally {
      cron.stop();
    }
  });
});
