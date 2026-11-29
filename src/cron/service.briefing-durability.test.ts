import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { CronEvent, CronServiceDeps } from "./service.js";
import { CronService } from "./service.js";
import {
  createCronStoreHarness,
  createNoopLogger,
  installCronTestHooks,
} from "./service.test-harness.js";
import { CRON_BUDGET_TIMEOUT_GRACE_MS } from "./service/timer.js";
import type { CronJob, CronJobCreate } from "./types.js";

// A daily 07:00 New York briefing, exercised the way a laptop exercises it:
// the gateway restarts, the device sleeps through the slot, the user pauses
// it for a trip, the wall clock is corrected backwards on wake.

const noopLogger = createNoopLogger();
const { makeStorePath } = createCronStoreHarness({ prefix: "bot-cron-briefing-" });
installCronTestHooks({ logger: noopLogger, baseTimeIso: "2026-11-24T10:00:00.000Z" });

const TZ = "America/New_York";
const HOUR = 60 * 60_000;
const at = (iso: string) => Date.parse(iso);

type Harness = {
  cron: CronService;
  events: CronEvent[];
  runIsolatedAgentJob: ReturnType<typeof vi.fn>;
  enqueueSystemEvent: ReturnType<typeof vi.fn>;
  finished: (jobId: string) => Promise<CronEvent>;
};

function createHarness(params: {
  storePath: string;
  runIsolatedAgentJob?: CronServiceDeps["runIsolatedAgentJob"];
}): Harness {
  const events: CronEvent[] = [];
  const waiters: Array<{ jobId: string; resolve: (evt: CronEvent) => void }> = [];
  const runIsolatedAgentJob = vi.fn(
    params.runIsolatedAgentJob ?? (async () => ({ status: "ok" as const, summary: "briefing" })),
  );
  const enqueueSystemEvent = vi.fn();
  const cron = new CronService({
    storePath: params.storePath,
    cronEnabled: true,
    log: noopLogger,
    enqueueSystemEvent,
    requestHeartbeatNow: vi.fn(),
    runIsolatedAgentJob,
    onEvent: (evt) => {
      events.push(evt);
      if (evt.action !== "finished") {
        return;
      }
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (waiters[i]?.jobId === evt.jobId) {
          waiters[i]?.resolve(evt);
          waiters.splice(i, 1);
        }
      }
    },
  });
  const finished = (jobId: string) =>
    new Promise<CronEvent>((resolve) => {
      waiters.push({ jobId, resolve });
    });
  return { cron, events, runIsolatedAgentJob, enqueueSystemEvent, finished };
}

function briefingJob(overrides?: Partial<CronJobCreate>): CronJobCreate {
  return {
    name: "Morning briefing",
    enabled: true,
    schedule: { kind: "cron", expr: "0 7 * * *", tz: TZ, staggerMs: 0 },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "Write my morning briefing." },
    delivery: { mode: "none" },
    ...overrides,
  };
}

async function writeStore(storePath: string, jobs: CronJob[]) {
  await fs.mkdir(path.dirname(storePath), { recursive: true });
  await fs.writeFile(storePath, JSON.stringify({ version: 1, jobs }, null, 2), "utf-8");
}

function storedBriefing(state: CronJob["state"], overrides?: Partial<CronJob>): CronJob {
  return {
    id: "briefing",
    name: "Morning briefing",
    enabled: true,
    createdAtMs: at("2026-11-01T00:00:00.000Z"),
    updatedAtMs: at("2026-11-01T00:00:00.000Z"),
    schedule: { kind: "cron", expr: "0 7 * * *", tz: TZ, staggerMs: 0 },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "Write my morning briefing." },
    delivery: { mode: "none" },
    state,
    ...overrides,
  };
}

async function getJob(cron: CronService, id: string) {
  const jobs = await cron.list({ includeDisabled: true });
  const job = jobs.find((entry) => entry.id === id);
  if (!job) {
    throw new Error(`job ${id} not found`);
  }
  return job;
}

describe("durable briefing schedule", () => {
  it("persists the schedule, catch-up policy and budget over a restart", async () => {
    const store = await makeStorePath();
    const first = createHarness({ storePath: store.storePath });
    await first.cron.start();
    const created = await first.cron.add(
      briefingJob({
        catchUp: { mode: "latest", maxLateMs: 3 * HOUR },
        budget: { maxTokens: 50_000 },
      }),
    );
    first.cron.stop();

    // 2026-11-24 10:00Z is 05:00 EST, so the next slot is 07:00 EST = 12:00Z.
    expect(created.state.nextRunAtMs).toBe(at("2026-11-24T12:00:00.000Z"));

    const second = createHarness({ storePath: store.storePath });
    await second.cron.start();
    const reloaded = await getJob(second.cron, created.id);
    expect(reloaded.schedule).toEqual(created.schedule);
    expect(reloaded.catchUp).toEqual({ mode: "latest", maxLateMs: 3 * HOUR });
    expect(reloaded.budget).toEqual({ maxTokens: 50_000 });
    expect(reloaded.state.nextRunAtMs).toBe(at("2026-11-24T12:00:00.000Z"));
    expect(second.runIsolatedAgentJob).not.toHaveBeenCalled();
    second.cron.stop();
  });

  describe("missed runs", () => {
    it("runs a briefing missed while the gateway was stopped when it is within maxLateMs", async () => {
      const store = await makeStorePath();
      await writeStore(store.storePath, [
        storedBriefing(
          {
            lastRunAtMs: at("2026-11-23T12:00:00.000Z"),
            lastStatus: "ok",
            nextRunAtMs: at("2026-11-24T12:00:00.000Z"),
          },
          { catchUp: { mode: "latest", maxLateMs: 3 * HOUR } },
        ),
      ]);
      vi.setSystemTime(new Date("2026-11-24T13:30:00.000Z")); // 90 minutes late
      const h = createHarness({ storePath: store.storePath });
      await h.cron.start();

      expect(h.runIsolatedAgentJob).toHaveBeenCalledTimes(1);
      const job = await getJob(h.cron, "briefing");
      expect(job.state.lastStatus).toBe("ok");
      expect(job.state.lastSlotAtMs).toBe(at("2026-11-24T12:00:00.000Z"));
      expect(job.state.nextRunAtMs).toBe(at("2026-11-25T12:00:00.000Z"));
      h.cron.stop();
    });

    it("records a briefing missed by more than maxLateMs as skipped instead of running it", async () => {
      const store = await makeStorePath();
      await writeStore(store.storePath, [
        storedBriefing(
          {
            lastRunAtMs: at("2026-11-23T12:00:00.000Z"),
            lastStatus: "ok",
            nextRunAtMs: at("2026-11-24T12:00:00.000Z"),
          },
          { catchUp: { mode: "latest", maxLateMs: 3 * HOUR } },
        ),
      ]);
      vi.setSystemTime(new Date("2026-11-24T19:00:00.000Z")); // 7 hours late
      const h = createHarness({ storePath: store.storePath });
      await h.cron.start();

      expect(h.runIsolatedAgentJob).not.toHaveBeenCalled();
      const job = await getJob(h.cron, "briefing");
      expect(job.state.lastStatus).toBe("skipped");
      expect(job.state.lastError).toMatch(
        /^missed: the 2026-11-24T12:00:00.000Z run would have started 7h late; catch-up allows 3h$/,
      );
      expect(job.state.nextRunAtMs).toBe(at("2026-11-25T12:00:00.000Z"));
      const finished = h.events.find((evt) => evt.action === "finished");
      expect(finished).toMatchObject({ jobId: "briefing", status: "skipped" });
      h.cron.stop();
    });

    it("runs once, not once per slot, after the device slept through three mornings", async () => {
      const store = await makeStorePath();
      const h = createHarness({ storePath: store.storePath });
      await h.cron.start();
      const job = await h.cron.add(briefingJob());
      expect(job.state.nextRunAtMs).toBe(at("2026-11-24T12:00:00.000Z"));

      // The process is frozen while asleep: no timer fires until it wakes.
      vi.setSystemTime(new Date("2026-11-27T14:00:00.000Z"));
      const done = h.finished(job.id);
      await vi.runOnlyPendingTimersAsync();
      await done;

      expect(h.runIsolatedAgentJob).toHaveBeenCalledTimes(1);
      const after = await getJob(h.cron, job.id);
      expect(after.state.nextRunAtMs).toBe(at("2026-11-28T12:00:00.000Z"));
      h.cron.stop();
    });

    it("measures lateness from the most recent missed slot, not the oldest, after days off", async () => {
      // Off since Friday: nextRunAtMs still names Saturday's slot. Started on
      // Tuesday at 08:00 EST, today's 07:00 slot is one hour late, well inside
      // the 3h window, so today's briefing runs.
      const store = await makeStorePath();
      await writeStore(store.storePath, [
        storedBriefing(
          {
            lastRunAtMs: at("2026-11-20T12:00:00.000Z"),
            lastStatus: "ok",
            nextRunAtMs: at("2026-11-21T12:00:00.000Z"),
          },
          { catchUp: { mode: "latest", maxLateMs: 3 * HOUR } },
        ),
      ]);
      vi.setSystemTime(new Date("2026-11-24T13:00:00.000Z"));
      const h = createHarness({ storePath: store.storePath });
      await h.cron.start();

      expect(h.runIsolatedAgentJob).toHaveBeenCalledTimes(1);
      const job = await getJob(h.cron, "briefing");
      expect(job.state.lastStatus).toBe("ok");
      expect(job.state.lastSlotAtMs).toBe(at("2026-11-24T12:00:00.000Z"));
      expect(job.state.nextRunAtMs).toBe(at("2026-11-25T12:00:00.000Z"));
      h.cron.stop();
    });

    it("measures lateness from the most recent slot when waking after days asleep", async () => {
      const store = await makeStorePath();
      const h = createHarness({ storePath: store.storePath });
      await h.cron.start();
      const job = await h.cron.add(
        briefingJob({ catchUp: { mode: "latest", maxLateMs: 3 * HOUR } }),
      );

      vi.setSystemTime(new Date("2026-11-27T13:00:00.000Z")); // 1h after Friday's slot
      const done = h.finished(job.id);
      await vi.runOnlyPendingTimersAsync();
      const evt = await done;

      expect(evt.status).toBe("ok");
      expect((await getJob(h.cron, job.id)).state.lastSlotAtMs).toBe(
        at("2026-11-27T12:00:00.000Z"),
      );
      h.cron.stop();
    });

    it("applies the catch-up policy to a slot slept through without a restart", async () => {
      const store = await makeStorePath();
      const h = createHarness({ storePath: store.storePath });
      await h.cron.start();
      const job = await h.cron.add(briefingJob({ catchUp: { mode: "skip" } }));

      vi.setSystemTime(new Date("2026-11-24T12:30:00.000Z")); // woke 30 minutes late
      const done = h.finished(job.id);
      await vi.runOnlyPendingTimersAsync();
      const evt = await done;

      expect(h.runIsolatedAgentJob).not.toHaveBeenCalled();
      expect(evt.status).toBe("skipped");
      expect(evt.error).toContain("catch-up allows 2m");
      const after = await getJob(h.cron, job.id);
      expect(after.state.nextRunAtMs).toBe(at("2026-11-25T12:00:00.000Z"));
      h.cron.stop();
    });

    it('still runs an on-time slot under mode "skip"', async () => {
      const store = await makeStorePath();
      const h = createHarness({ storePath: store.storePath });
      await h.cron.start();
      const job = await h.cron.add(briefingJob({ catchUp: { mode: "skip" } }));

      vi.setSystemTime(new Date("2026-11-24T12:00:30.000Z"));
      const done = h.finished(job.id);
      await vi.runOnlyPendingTimersAsync();
      const evt = await done;

      expect(evt.status).toBe("ok");
      expect(h.runIsolatedAgentJob).toHaveBeenCalledTimes(1);
      h.cron.stop();
    });

    it("replays the fall-back day's slot after a restart (DST)", async () => {
      // "30 1 * * *" ran on 2026-10-31 at 01:30 EDT (05:30Z); the 2026-11-01
      // slot is 01:30 EDT again (05:30Z), and nextRunAtMs was already advanced
      // past it. A restart at 06:01Z must still see that slot as missed.
      const store = await makeStorePath();
      await writeStore(store.storePath, [
        storedBriefing(
          {
            lastRunAtMs: at("2026-10-31T05:30:00.000Z"),
            lastStatus: "ok",
            nextRunAtMs: at("2026-11-02T06:30:00.000Z"),
          },
          { schedule: { kind: "cron", expr: "30 1 * * *", tz: TZ, staggerMs: 0 } },
        ),
      ]);
      vi.setSystemTime(new Date("2026-11-01T06:01:00.000Z"));
      const h = createHarness({ storePath: store.storePath });
      await h.cron.start();

      expect(h.runIsolatedAgentJob).toHaveBeenCalledTimes(1);
      const job = await getJob(h.cron, "briefing");
      expect(job.state.lastSlotAtMs).toBe(at("2026-11-01T05:30:00.000Z"));
      h.cron.stop();
    });
  });

  describe("dedup", () => {
    it("does not run the same slot twice when the clock steps backwards during the run", async () => {
      const store = await makeStorePath();
      const h = createHarness({
        storePath: store.storePath,
        runIsolatedAgentJob: async () => {
          // NTP corrects the clock 40 seconds backwards while the run is in flight.
          vi.setSystemTime(new Date("2026-11-24T11:59:30.000Z"));
          return { status: "ok" as const, summary: "briefing" };
        },
      });
      await h.cron.start();
      const job = await h.cron.add(briefingJob());

      vi.setSystemTime(new Date("2026-11-24T12:00:10.000Z"));
      const done = h.finished(job.id);
      await vi.runOnlyPendingTimersAsync();
      await done;

      const after = await getJob(h.cron, job.id);
      expect(after.state.lastSlotAtMs).toBe(at("2026-11-24T12:00:00.000Z"));
      expect(after.state.nextRunAtMs).toBe(at("2026-11-25T12:00:00.000Z"));
      h.cron.stop();
    });

    it("does not replay a slot that was already recorded as skipped", async () => {
      const store = await makeStorePath();
      await writeStore(store.storePath, [
        storedBriefing({
          // The 11-24 slot was skipped at 19:00Z; lastRunAtMs is the skip time.
          lastRunAtMs: at("2026-11-24T19:00:00.000Z"),
          lastStatus: "skipped",
          lastSlotAtMs: at("2026-11-24T12:00:00.000Z"),
          nextRunAtMs: at("2026-11-25T12:00:00.000Z"),
        }),
      ]);
      vi.setSystemTime(new Date("2026-11-24T20:00:00.000Z"));
      const h = createHarness({ storePath: store.storePath });
      await h.cron.start();
      expect(h.runIsolatedAgentJob).not.toHaveBeenCalled();
      h.cron.stop();
    });
  });

  describe("pause and resume", () => {
    it("does not run while paused", async () => {
      const store = await makeStorePath();
      const h = createHarness({ storePath: store.storePath });
      await h.cron.start();
      const job = await h.cron.add(briefingJob());
      await h.cron.update(job.id, { enabled: false });

      vi.setSystemTime(new Date("2026-11-24T12:00:05.000Z"));
      await vi.runOnlyPendingTimersAsync();
      expect(h.runIsolatedAgentJob).not.toHaveBeenCalled();
      expect((await getJob(h.cron, job.id)).state.nextRunAtMs).toBeUndefined();
      h.cron.stop();
    });

    it("does not replay a slot that fell while paused when the gateway restarts after resume", async () => {
      const store = await makeStorePath();
      await writeStore(store.storePath, [
        storedBriefing({
          lastRunAtMs: at("2026-11-21T12:00:00.000Z"),
          lastStatus: "ok",
          nextRunAtMs: at("2026-11-22T12:00:00.000Z"),
        }),
      ]);
      vi.setSystemTime(new Date("2026-11-21T13:00:00.000Z"));
      const first = createHarness({ storePath: store.storePath });
      await first.cron.start();
      await first.cron.update("briefing", { enabled: false }); // away for the weekend

      vi.setSystemTime(new Date("2026-11-24T15:00:00.000Z")); // back Tuesday, 10:00 EST
      const resumed = await first.cron.update("briefing", { enabled: true });
      expect(resumed.state.resumedAtMs).toBe(at("2026-11-24T15:00:00.000Z"));
      expect(resumed.state.nextRunAtMs).toBe(at("2026-11-25T12:00:00.000Z"));
      first.cron.stop();

      vi.setSystemTime(new Date("2026-11-24T15:05:00.000Z"));
      const second = createHarness({ storePath: store.storePath });
      await second.cron.start();
      expect(second.runIsolatedAgentJob).not.toHaveBeenCalled();
      expect((await getJob(second.cron, "briefing")).state.nextRunAtMs).toBe(
        at("2026-11-25T12:00:00.000Z"),
      );
      second.cron.stop();
    });
  });

  describe("budget", () => {
    type IsolatedParams = Parameters<CronServiceDeps["runIsolatedAgentJob"]>[0];

    /**
     * What the real producer (runCronIsolatedAgentTurn) emits: onUsage with the
     * runtime's accumulated input/output after each attempt, and a result whose
     * `usage` is the session's context telemetry. Its `total_tokens` is the last
     * call's context size and excludes output, so it is far below the spend.
     */
    const realisticRun = (opts?: { scale?: number }) => async (params: IsolatedParams) => {
      const k = opts?.scale ?? 1;
      params.onUsage?.({ input: 4_200 * k, output: 300 * k });
      params.onUsage?.({ input: 9_500 * k, output: 700 * k });
      return {
        status: "ok" as const,
        summary: "briefing",
        usage: { input_tokens: 5_300 * k, output_tokens: 700 * k, total_tokens: 5_100 * k },
      };
    };

    it("charges input plus output over every model call, not the context-size total", async () => {
      const store = await makeStorePath();
      const h = createHarness({ storePath: store.storePath, runIsolatedAgentJob: realisticRun() });
      await h.cron.start();
      const job = await h.cron.add(briefingJob({ budget: { maxTokens: 50_000 } }));

      await h.cron.run(job.id, "force");

      expect((await getJob(h.cron, job.id)).state.budgetTokensUsed).toBe(10_200);
      h.cron.stop();
    });

    it("skips runs once the window's charge reaches the cap, and reopens after the window", async () => {
      const store = await makeStorePath();
      const h = createHarness({ storePath: store.storePath, runIsolatedAgentJob: realisticRun() });
      await h.cron.start();
      const job = await h.cron.add(briefingJob({ budget: { maxTokens: 15_000 } }));

      await h.cron.run(job.id, "force");
      await h.cron.run(job.id, "force");
      expect(h.runIsolatedAgentJob).toHaveBeenCalledTimes(2);
      let state = (await getJob(h.cron, job.id)).state;
      expect(state.budgetTokensUsed).toBe(20_400);
      expect(state.budgetWindowStartMs).toBe(at("2026-11-24T10:00:00.000Z"));

      // Over the cap: a forced run is refused too, because an agent can call cron.run.
      await h.cron.run(job.id, "force");
      expect(h.runIsolatedAgentJob).toHaveBeenCalledTimes(2);
      state = (await getJob(h.cron, job.id)).state;
      expect(state.lastStatus).toBe("skipped");
      expect(state.lastError).toBe(
        "budget: 20400 of 15000 tokens used in this window; the next window opens at 2026-11-25T10:00:00.000Z",
      );

      vi.setSystemTime(new Date("2026-11-25T10:00:00.000Z"));
      await h.cron.run(job.id, "force");
      expect(h.runIsolatedAgentJob).toHaveBeenCalledTimes(3);
      state = (await getJob(h.cron, job.id)).state;
      expect(state.budgetWindowStartMs).toBe(at("2026-11-25T10:00:00.000Z"));
      expect(state.budgetTokensUsed).toBe(10_200);
      h.cron.stop();
    });

    it("charges what a timed-out run spent before it was aborted", async () => {
      const store = await makeStorePath();
      const h = createHarness({
        storePath: store.storePath,
        runIsolatedAgentJob: async (params: IsolatedParams) => {
          params.onUsage?.({ input: 60_000, output: 4_000 });
          // Runs until aborted, then stops the way the runtime does.
          await new Promise<void>((resolve) =>
            params.abortSignal?.addEventListener("abort", () => resolve(), { once: true }),
          );
          return { status: "error" as const, error: "aborted" };
        },
      });
      await h.cron.start();
      const job = await h.cron.add(
        briefingJob({
          budget: { maxTokens: 500_000 },
          payload: { kind: "agentTurn", message: "brief", timeoutSeconds: 1 },
        }),
      );

      const running = h.cron.run(job.id, "force");
      // The timeout is armed once the run has started (after real file I/O).
      await vi.waitFor(() => expect(h.runIsolatedAgentJob).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(1_000);
      await running;

      const state = (await getJob(h.cron, job.id)).state;
      expect(state.lastStatus).toBe("error");
      expect(state.lastError).toBe("cron: job execution timed out");
      expect(state.budgetTokensUsed).toBe(64_000);
      h.cron.stop();
    });

    it("charges what a run that never stops spent, after the grace period", async () => {
      const store = await makeStorePath();
      const h = createHarness({
        storePath: store.storePath,
        runIsolatedAgentJob: async (params: IsolatedParams) => {
          params.onUsage?.({ input: 60_000, output: 4_000 });
          return await new Promise<never>(() => {});
        },
      });
      await h.cron.start();
      const job = await h.cron.add(
        briefingJob({
          budget: { maxTokens: 500_000 },
          payload: { kind: "agentTurn", message: "brief", timeoutSeconds: 1 },
        }),
      );

      const running = h.cron.run(job.id, "force");
      await vi.waitFor(() => expect(h.runIsolatedAgentJob).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(1_000 + CRON_BUDGET_TIMEOUT_GRACE_MS);
      await running;

      const state = (await getJob(h.cron, job.id)).state;
      expect(state.lastError).toBe("cron: job execution timed out");
      expect(state.budgetTokensUsed).toBe(64_000);
      h.cron.stop();
    });

    it("charges what a run spent before it threw", async () => {
      const store = await makeStorePath();
      const h = createHarness({
        storePath: store.storePath,
        runIsolatedAgentJob: async (params: IsolatedParams) => {
          params.onUsage?.({ input: 30_000, output: 2_000 });
          throw new Error("upstream 503");
        },
      });
      await h.cron.start();
      const job = await h.cron.add(briefingJob({ budget: { maxTokens: 500_000 } }));

      await h.cron.run(job.id, "force");

      const state = (await getJob(h.cron, job.id)).state;
      expect(state.lastStatus).toBe("error");
      expect(state.budgetTokensUsed).toBe(32_000);
      h.cron.stop();
    });

    it("charges the whole cap for a run whose usage was never observed, and says so (fail closed)", async () => {
      const store = await makeStorePath();
      const h = createHarness({
        storePath: store.storePath,
        // Finishes "ok" but reports no usage at all.
        runIsolatedAgentJob: async () => ({ status: "ok" as const, summary: "briefing" }),
      });
      await h.cron.start();
      const job = await h.cron.add(briefingJob({ budget: { maxTokens: 50_000 } }));

      await h.cron.run(job.id, "force");
      let state = (await getJob(h.cron, job.id)).state;
      expect(state.budgetTokensUsed).toBe(50_000);
      expect(state.budgetUnmeteredAtMs).toBe(at("2026-11-24T10:00:00.000Z"));

      await h.cron.run(job.id, "force");
      expect(h.runIsolatedAgentJob).toHaveBeenCalledTimes(1);
      state = (await getJob(h.cron, job.id)).state;
      expect(state.lastError).toBe(
        "budget: the run at 2026-11-24T10:00:00.000Z reported no usage, so the whole cap of 50000 tokens was charged for it; the next window opens at 2026-11-25T10:00:00.000Z",
      );
      h.cron.stop();
    });

    it("ignores a cron.update that tries to reset the budget counters (the reviewer's probe)", async () => {
      const store = await makeStorePath();
      const h = createHarness({ storePath: store.storePath, runIsolatedAgentJob: realisticRun() });
      await h.cron.start();
      const job = await h.cron.add(briefingJob({ budget: { maxTokens: 5_000 } }));

      await h.cron.run(job.id, "force");
      await h.cron.run(job.id, "force");
      expect(h.runIsolatedAgentJob).toHaveBeenCalledTimes(1);

      await h.cron.update(job.id, {
        state: { budgetTokensUsed: 0, budgetWindowStartMs: 0 },
      } as never);
      await h.cron.run(job.id, "force");

      expect(h.runIsolatedAgentJob).toHaveBeenCalledTimes(1);
      const state = (await getJob(h.cron, job.id)).state;
      expect(state.budgetTokensUsed).toBe(10_200);
      expect(state.lastError).toMatch(/^budget: 10200 of 5000 tokens used/);
      h.cron.stop();
    });

    it("rejects a budget on a main-session job, which is not metered", async () => {
      const store = await makeStorePath();
      const h = createHarness({ storePath: store.storePath });
      await h.cron.start();
      await expect(
        h.cron.add({
          name: "main",
          enabled: true,
          schedule: { kind: "cron", expr: "0 7 * * *", tz: TZ },
          sessionTarget: "main",
          wakeMode: "now",
          payload: { kind: "systemEvent", text: "hi" },
          budget: { maxTokens: 10 },
        }),
      ).rejects.toThrow(/cron budget requires sessionTarget="isolated"/);
      h.cron.stop();
    });

    it("clears the cap and its window with a null patch (the owner's path)", async () => {
      const store = await makeStorePath();
      const h = createHarness({ storePath: store.storePath, runIsolatedAgentJob: realisticRun() });
      await h.cron.start();
      const job = await h.cron.add(briefingJob({ budget: { maxTokens: 1 } }));
      await h.cron.run(job.id, "force");
      const cleared = await h.cron.update(job.id, { budget: null });
      expect(cleared.budget).toBeUndefined();
      expect(cleared.state.budgetTokensUsed).toBeUndefined();
      h.cron.stop();
    });
  });

  describe("sources and actions", () => {
    it("carries the run's read-only tool calls as sources and the rest as actions", async () => {
      const store = await makeStorePath();
      const sources = [{ tool: "read", detail: "memory/2026-11-24.md" }];
      const actions = [{ tool: "write", detail: "notes/briefing.md" }];
      const h = createHarness({
        storePath: store.storePath,
        runIsolatedAgentJob: async () => ({
          status: "ok" as const,
          summary: "b",
          sources,
          actions,
        }),
      });
      await h.cron.start();
      const job = await h.cron.add(briefingJob());
      await h.cron.run(job.id, "force");
      const finished = h.events.find((evt) => evt.action === "finished");
      expect(finished?.sources).toEqual(sources);
      expect(finished?.actions).toEqual(actions);
      h.cron.stop();
    });
  });

  describe("memoryScope through cron.update (the owner path)", () => {
    const scoped = () =>
      briefingJob({
        payload: {
          kind: "agentTurn",
          message: "Write my morning briefing.",
          memoryScope: "local-only",
        },
      });

    it("sets the scope on an existing job and clears it with null", async () => {
      const store = await makeStorePath();
      const h = createHarness({ storePath: store.storePath });
      await h.cron.start();
      const job = await h.cron.add(briefingJob());

      const set = await h.cron.update(job.id, {
        payload: { kind: "agentTurn", memoryScope: "local-only" },
      });
      expect(set.payload).toEqual({
        kind: "agentTurn",
        message: "Write my morning briefing.",
        memoryScope: "local-only",
      });

      const cleared = await h.cron.update(job.id, {
        payload: { kind: "agentTurn", memoryScope: null },
      });
      expect(cleared.payload).toEqual({ kind: "agentTurn", message: "Write my morning briefing." });
      h.cron.stop();
    });

    it("keeps the scope across an unrelated payload edit", async () => {
      const store = await makeStorePath();
      const h = createHarness({ storePath: store.storePath });
      await h.cron.start();
      const job = await h.cron.add(scoped());
      const updated = await h.cron.update(job.id, {
        payload: { kind: "agentTurn", message: "Shorter, please." },
      });
      expect(updated.payload).toMatchObject({
        message: "Shorter, please.",
        memoryScope: "local-only",
      });
      h.cron.stop();
    });

    it("refuses a kind change that would drop the scope (the reviewer's two-step probe)", async () => {
      const store = await makeStorePath();
      const h = createHarness({ storePath: store.storePath });
      await h.cron.start();
      // No budget, so only the scope stands in the way.
      const job = await h.cron.add(scoped());

      await expect(
        h.cron.update(job.id, {
          sessionTarget: "main",
          payload: { kind: "systemEvent", text: "x" },
        }),
      ).rejects.toThrow(
        'cron.update: changing payload.kind to "systemEvent" would drop memoryScope "local-only"; clear it first with payload: { kind: "agentTurn", memoryScope: null }',
      );
      const after = await getJob(h.cron, job.id);
      expect(after.payload).toMatchObject({ kind: "agentTurn", memoryScope: "local-only" });
      expect(after.sessionTarget).toBe("isolated");
      h.cron.stop();
    });

    it("leaves the job untouched when any part of a patch is refused", async () => {
      const store = await makeStorePath();
      const h = createHarness({ storePath: store.storePath });
      await h.cron.start();
      const job = await h.cron.add(briefingJob());
      await expect(
        h.cron.update(job.id, { name: "renamed", budget: { maxTokens: 0 } }),
      ).rejects.toThrow(/budget.maxTokens must be a positive integer/);
      // Neither in memory nor after the next write.
      expect((await getJob(h.cron, job.id)).name).toBe("Morning briefing");
      await h.cron.update(job.id, { description: "x" });
      expect((await getJob(h.cron, job.id)).name).toBe("Morning briefing");
      h.cron.stop();
    });

    it("leaves the job untouched when the next run cannot be computed (bad cron expression or timezone)", async () => {
      const store = await makeStorePath();
      const h = createHarness({ storePath: store.storePath });
      await h.cron.start();
      const job = await h.cron.add(briefingJob());
      for (const schedule of [
        { kind: "cron" as const, expr: "not a cron", tz: TZ },
        { kind: "cron" as const, expr: "0 7 * * *", tz: "Not/AZone" },
      ]) {
        await expect(h.cron.update(job.id, { name: "renamed", schedule })).rejects.toThrow();
        const after = await getJob(h.cron, job.id);
        expect(after.name).toBe("Morning briefing");
        expect(after.schedule).toEqual(job.schedule);
      }
      // And the next write does not carry a half-applied patch to disk.
      await h.cron.update(job.id, { description: "x" });
      const persisted = await getJob(h.cron, job.id);
      expect(persisted.name).toBe("Morning briefing");
      expect(persisted.schedule).toEqual(job.schedule);
      h.cron.stop();
    });

    it("carries a scope given with a kind change to agentTurn", async () => {
      const store = await makeStorePath();
      const h = createHarness({ storePath: store.storePath });
      await h.cron.start();
      const job = await h.cron.add({
        name: "main",
        enabled: true,
        schedule: { kind: "cron", expr: "0 7 * * *", tz: TZ },
        sessionTarget: "main",
        wakeMode: "now",
        payload: { kind: "systemEvent", text: "hi" },
      });
      const updated = await h.cron.update(job.id, {
        sessionTarget: "isolated",
        delivery: { mode: "none" },
        payload: { kind: "agentTurn", message: "brief", memoryScope: "local-only" },
      });
      expect(updated.payload).toMatchObject({ kind: "agentTurn", memoryScope: "local-only" });
      h.cron.stop();
    });
  });
});
