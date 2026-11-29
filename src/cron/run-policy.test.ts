import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { validateCronUpdateParams } from "../gateway/protocol/index.js";
import { CronBudgetSchema, CronCatchUpSchema } from "../gateway/protocol/schema/cron.js";
import { appendCronRunLog, readCronRunLogEntries } from "./run-log.js";
import {
  CRON_MIN_BUDGET_WINDOW_MS,
  CRON_MIN_MAX_LATE_MS,
  CRON_MAX_RUN_SOURCES,
  CRON_MAX_RUN_SOURCE_DETAIL_CHARS,
  buildCronRunSources,
  parseCronBudget,
  parseCronCatchUp,
  resolveRunSkipReason,
} from "./run-policy.js";
import type { CronJob } from "./types.js";

function job(overrides?: Partial<CronJob>): CronJob {
  return {
    id: "j",
    name: "j",
    enabled: true,
    createdAtMs: 0,
    updatedAtMs: 0,
    schedule: { kind: "cron", expr: "0 7 * * *", tz: "UTC" },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "m" },
    state: {},
    ...overrides,
  };
}

describe("parseCronCatchUp", () => {
  it("accepts the two modes", () => {
    expect(parseCronCatchUp({ mode: "latest" })).toEqual({ mode: "latest" });
    expect(parseCronCatchUp({ mode: "latest", maxLateMs: 3_600_000 })).toEqual({
      mode: "latest",
      maxLateMs: 3_600_000,
    });
    expect(parseCronCatchUp({ mode: "skip" })).toEqual({ mode: "skip" });
  });

  it("rejects a maxLateMs shorter than the scheduler's own wake cadence", () => {
    expect(() => parseCronCatchUp({ mode: "latest", maxLateMs: 1_000 })).toThrow(
      /at least 120000 ms/,
    );
  });

  it("rejects unknown modes and maxLateMs on skip", () => {
    expect(() => parseCronCatchUp({ mode: "all" })).toThrow(/must be "latest" or "skip"/);
    expect(() => parseCronCatchUp({ mode: "skip", maxLateMs: 3_600_000 })).toThrow(
      /only applies to mode "latest"/,
    );
  });
});

describe("parseCronBudget", () => {
  it("accepts a cap with and without a window", () => {
    expect(parseCronBudget({ maxTokens: 10 })).toEqual({ maxTokens: 10 });
    expect(parseCronBudget({ maxTokens: 10, windowMs: 3_600_000 })).toEqual({
      maxTokens: 10,
      windowMs: 3_600_000,
    });
  });

  it("rejects non-positive caps and short windows", () => {
    expect(() => parseCronBudget({ maxTokens: 0 })).toThrow(/positive integer/);
    expect(() => parseCronBudget({ maxTokens: 1.5 })).toThrow(/positive integer/);
    expect(() => parseCronBudget({ maxTokens: 10, windowMs: 60_000 })).toThrow(
      /at least 3600000 ms/,
    );
  });
});

describe("resolveRunSkipReason", () => {
  it("lets every run start when no policy is set, however late", () => {
    expect(
      resolveRunSkipReason({ job: job(), nowMs: 10 * 86_400_000, slotAtMs: 0 }),
    ).toBeUndefined();
  });

  it("does not apply catch-up to a forced run (no slot)", () => {
    expect(
      resolveRunSkipReason({ job: job({ catchUp: { mode: "skip" } }), nowMs: 86_400_000 }),
    ).toBeUndefined();
  });

  it("treats a window that has elapsed as empty", () => {
    const capped = job({
      budget: { maxTokens: 100, windowMs: 3_600_000 },
      state: { budgetWindowStartMs: 0, budgetTokensUsed: 500 },
    });
    expect(resolveRunSkipReason({ job: capped, nowMs: 3_599_999 })).toMatch(/^budget: 500 of 100/);
    expect(resolveRunSkipReason({ job: capped, nowMs: 3_600_000 })).toBeUndefined();
  });
});

describe("buildCronRunSources", () => {
  it("keeps order, drops exact repeats and empty tool names", () => {
    expect(
      buildCronRunSources([
        { toolName: "read", meta: "a.md" },
        { toolName: " ", meta: "ignored" },
        { toolName: "web_fetch", meta: "https://example.com/" },
        { toolName: "read", meta: "a.md" },
        { toolName: "read", meta: "b.md" },
        { toolName: "memory_search" },
      ]),
    ).toEqual([
      { tool: "read", detail: "a.md" },
      { tool: "web_fetch", detail: "https://example.com/" },
      { tool: "read", detail: "b.md" },
      { tool: "memory_search" },
    ]);
  });

  it("bounds the number of sources and the length of each detail", () => {
    const many = Array.from({ length: CRON_MAX_RUN_SOURCES + 10 }, (_, i) => ({
      toolName: "read",
      meta: `${i}-${"x".repeat(CRON_MAX_RUN_SOURCE_DETAIL_CHARS + 50)}`,
    }));
    const sources = buildCronRunSources(many) ?? [];
    expect(sources).toHaveLength(CRON_MAX_RUN_SOURCES);
    expect(sources[0]?.detail).toHaveLength(CRON_MAX_RUN_SOURCE_DETAIL_CHARS);
  });

  it("returns undefined when nothing was called", () => {
    expect(buildCronRunSources(undefined)).toBeUndefined();
    expect(buildCronRunSources([])).toBeUndefined();
  });
});

describe("gateway schema for catchUp and budget", () => {
  it("uses the same lower bounds as the service", () => {
    const [latest] = (
      CronCatchUpSchema as { anyOf: Array<{ properties: Record<string, { minimum?: number }> }> }
    ).anyOf;
    expect(latest?.properties.maxLateMs?.minimum).toBe(CRON_MIN_MAX_LATE_MS);
    expect(
      (
        (CronBudgetSchema as { properties: Record<string, unknown> }).properties.windowMs as {
          minimum: number;
        }
      ).minimum,
    ).toBe(CRON_MIN_BUDGET_WINDOW_MS);
  });

  it("accepts null to clear either in cron.update, and rejects a too-short maxLateMs", () => {
    expect(validateCronUpdateParams({ id: "j", patch: { catchUp: null, budget: null } })).toBe(
      true,
    );
    expect(
      validateCronUpdateParams({
        id: "j",
        patch: { catchUp: { mode: "latest", maxLateMs: 1_000 } },
      }),
    ).toBe(false);
  });
});

describe("run log sources", () => {
  it("round-trips a run's sources through the run log file", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bot-cron-sources-"));
    try {
      const logPath = path.join(dir, "runs", "j.jsonl");
      await appendCronRunLog(logPath, {
        ts: 1,
        jobId: "j",
        action: "finished",
        status: "ok",
        summary: "briefing",
        sources: [{ tool: "read", detail: "MEMORY.md" }, { tool: "memory_search" }],
      });
      const entries = await readCronRunLogEntries(logPath, { jobId: "j" });
      expect(entries).toHaveLength(1);
      expect(entries[0]?.sources).toEqual([
        { tool: "read", detail: "MEMORY.md" },
        { tool: "memory_search" },
      ]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
