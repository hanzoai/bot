import { describe, expect, it, vi } from "vitest";
import { resolveBriefingCliOptions } from "../../cli/cron-cli/register.cron-briefing.js";
import { validateCronAddParams } from "../../gateway/protocol/index.js";
import { normalizeCronJobCreate } from "../normalize.js";
import { CronService } from "../service.js";
import {
  createCronStoreHarness,
  createNoopLogger,
  installCronTestHooks,
} from "../service.test-harness.js";
import {
  MORNING_BRIEFING_DEFAULT_MAX_LATE_MS,
  MORNING_BRIEFING_DEFAULT_MAX_TOKENS,
  buildMorningBriefingJob,
  buildMorningBriefingMessage,
} from "./morning-briefing.js";

const noopLogger = createNoopLogger();
const { makeStorePath } = createCronStoreHarness({ prefix: "bot-cron-starter-" });
installCronTestHooks({ logger: noopLogger, baseTimeIso: "2026-11-24T10:00:00.000Z" });

describe("morning briefing starter", () => {
  it("builds an undelivered, capped, memory-scoped, timezone-pinned isolated job", () => {
    const job = buildMorningBriefingJob({ time: "07:00", tz: "America/New_York" });
    expect(job.schedule).toEqual({
      kind: "cron",
      expr: "0 7 * * *",
      tz: "America/New_York",
      staggerMs: 0,
    });
    expect(job.sessionTarget).toBe("isolated");
    expect(job.delivery).toEqual({ mode: "none" });
    expect(job.catchUp).toEqual({
      mode: "latest",
      maxLateMs: MORNING_BRIEFING_DEFAULT_MAX_LATE_MS,
    });
    expect(job.budget).toEqual({ maxTokens: MORNING_BRIEFING_DEFAULT_MAX_TOKENS });
    // The privacy rule is a payload field the agent runtime enforces, not prompt text.
    expect(job.payload).toMatchObject({ kind: "agentTurn", memoryScope: "local-only" });
  });

  it("is memory-scoped when announced too, so delivery always withholds MEMORY.md", () => {
    const announced = buildMorningBriefingJob({
      time: "07:00",
      tz: "UTC",
      delivery: { mode: "announce", channel: "telegram", to: "123" },
    });
    expect(announced.payload).toMatchObject({ memoryScope: "local-only" });
    expect(announced.payload.kind === "agentTurn" && announced.payload.message).not.toContain(
      "MEMORY.md",
    );
  });

  it("runs on weekdays only when asked", () => {
    const job = buildMorningBriefingJob({ time: "6:30", tz: "UTC", weekdaysOnly: true });
    expect(job.schedule).toMatchObject({ expr: "30 6 * * 1-5" });
  });

  it("rejects a malformed time or an unknown timezone", () => {
    expect(() => buildMorningBriefingJob({ time: "7am", tz: "UTC" })).toThrow(/HH:MM/);
    expect(() => buildMorningBriefingJob({ time: "24:00", tz: "UTC" })).toThrow(/HH:MM/);
    expect(() => buildMorningBriefingJob({ time: "07:00", tz: "Mars/Olympus" })).toThrow(
      /unknown timezone "Mars\/Olympus"/,
    );
  });

  it("makes no claim that the run stays on this device", () => {
    for (const delivered of [true, false]) {
      const message = buildMorningBriefingMessage({ delivered });
      expect(message).not.toMatch(/stays on this device/i);
    }
    expect(buildMorningBriefingMessage({ delivered: false })).toContain(
      "only available when this run's model is on this machine",
    );
  });

  it("forbids invented content and external writes in its instructions", () => {
    const message = buildMorningBriefingMessage({ delivered: false });
    expect(message).toContain("Never fill a");
    expect(message).toContain("Do not send, post, reply, schedule or edit anything outside");
  });

  it("is accepted unchanged by the gateway's cron.add validation", () => {
    for (const job of [
      buildMorningBriefingJob({ time: "07:00", tz: "Europe/London" }),
      buildMorningBriefingJob({
        time: "07:00",
        tz: "Europe/London",
        maxTokens: null,
        delivery: { mode: "announce", channel: "last" },
      }),
    ]) {
      const normalized = normalizeCronJobCreate(job) ?? job;
      expect(validateCronAddParams(normalized), JSON.stringify(validateCronAddParams.errors)).toBe(
        true,
      );
    }
  });

  it("is created by the cron service and scheduled at 07:00 local", async () => {
    const store = await makeStorePath();
    const cron = new CronService({
      storePath: store.storePath,
      cronEnabled: true,
      log: noopLogger,
      enqueueSystemEvent: vi.fn() as never,
      requestHeartbeatNow: vi.fn() as never,
      runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
    });
    await cron.start();
    const created = await cron.add(buildMorningBriefingJob({ time: "07:00", tz: "Asia/Tokyo" }));
    // 2026-11-24 10:00Z is 19:00 in Tokyo; next 07:00 JST is 2026-11-24 22:00Z.
    expect(created.state.nextRunAtMs).toBe(Date.parse("2026-11-24T22:00:00.000Z"));
    cron.stop();
  });
});

describe("cron briefing CLI options", () => {
  it("defaults to 07:00 in the machine's timezone with the default cap", () => {
    const job = resolveBriefingCliOptions({}, "Europe/Berlin");
    expect(job.schedule).toMatchObject({ expr: "0 7 * * *", tz: "Europe/Berlin" });
    expect(job.budget).toEqual({ maxTokens: MORNING_BRIEFING_DEFAULT_MAX_TOKENS });
    expect(job.delivery).toEqual({ mode: "none" });
  });

  it("honours --no-budget, --max-tokens and --max-late", () => {
    expect(resolveBriefingCliOptions({ budget: false }, "UTC").budget).toBeUndefined();
    expect(resolveBriefingCliOptions({ maxTokens: "2500" }, "UTC").budget).toEqual({
      maxTokens: 2500,
    });
    expect(resolveBriefingCliOptions({ maxLate: "90m" }, "UTC").catchUp).toEqual({
      mode: "latest",
      maxLateMs: 90 * 60_000,
    });
    expect(() => resolveBriefingCliOptions({ maxTokens: "-3" }, "UTC")).toThrow(/positive integer/);
  });

  it("only takes --channel/--to with --announce", () => {
    expect(() => resolveBriefingCliOptions({ to: "123" }, "UTC")).toThrow(
      /only apply with --announce/,
    );
    expect(
      resolveBriefingCliOptions({ announce: true, channel: "telegram", to: "123" }, "UTC").delivery,
    ).toEqual({ mode: "announce", channel: "telegram", to: "123" });
  });
});
