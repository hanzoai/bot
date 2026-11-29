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
  buildCronRunToolCalls,
  meterRunTokens,
  recordBudgetUsage,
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

describe("buildCronRunToolCalls", () => {
  it("keeps order, drops exact repeats and empty tool names, and splits reads from actions", () => {
    expect(
      buildCronRunToolCalls([
        { toolName: "read", meta: "a.md" },
        { toolName: " ", meta: "ignored" },
        { toolName: "web_fetch", meta: "https://example.com/" },
        { toolName: "write", meta: "out.md" },
        { toolName: "read", meta: "a.md" },
        { toolName: "message", meta: "telegram 123" },
        { toolName: "memory_search" },
        { toolName: "some_plugin_tool", meta: "x" },
      ]),
    ).toEqual({
      sources: [
        { tool: "read", detail: "a.md" },
        { tool: "web_fetch", detail: "https://example.com/" },
        { tool: "memory_search" },
      ],
      // Writes, sends and unknown tools are actions, never sources.
      actions: [
        { tool: "write", detail: "out.md" },
        { tool: "message", detail: "telegram 123" },
        { tool: "some_plugin_tool", detail: "x" },
      ],
    });
  });

  it("bounds the number of sources and the length of each detail", () => {
    const many = Array.from({ length: CRON_MAX_RUN_SOURCES + 10 }, (_, i) => ({
      toolName: "read",
      meta: `${i}-${"x".repeat(CRON_MAX_RUN_SOURCE_DETAIL_CHARS + 50)}`,
    }));
    const { sources = [] } = buildCronRunToolCalls(many);
    expect(sources).toHaveLength(CRON_MAX_RUN_SOURCES);
    expect(sources[0]?.detail).toHaveLength(CRON_MAX_RUN_SOURCE_DETAIL_CHARS);
  });

  it("returns neither when nothing was called", () => {
    expect(buildCronRunToolCalls(undefined)).toEqual({});
    expect(buildCronRunToolCalls([])).toEqual({});
  });
});

describe("recordBudgetUsage", () => {
  const budgeted = () => job({ budget: { maxTokens: 1_000 } });

  it("adds a run's metered tokens to the window", () => {
    const j = budgeted();
    expect(recordBudgetUsage(j, { startedAt: 10, status: "ok", meteredTokens: 300 })).toEqual({
      unmetered: false,
    });
    recordBudgetUsage(j, { startedAt: 20, status: "error", meteredTokens: 200 });
    expect(j.state).toMatchObject({ budgetWindowStartMs: 10, budgetTokensUsed: 500 });
  });

  it("charges the whole cap for a run with no observed spend (fail closed)", () => {
    for (const meteredTokens of [undefined, 0]) {
      const j = budgeted();
      expect(recordBudgetUsage(j, { startedAt: 10, status: "ok", meteredTokens })).toEqual({
        unmetered: true,
      });
      expect(j.state).toMatchObject({ budgetTokensUsed: 1_000, budgetUnmeteredAtMs: 10 });
    }
  });

  it("does not charge a skipped run, which never called a model", () => {
    const j = budgeted();
    recordBudgetUsage(j, { startedAt: 10, status: "skipped" });
    expect(j.state.budgetTokensUsed).toBeUndefined();
  });

  it("does nothing without a budget", () => {
    const j = job();
    recordBudgetUsage(j, { startedAt: 10, status: "ok" });
    expect(j.state.budgetTokensUsed).toBeUndefined();
  });
});

describe("meterRunTokens", () => {
  it("counts input plus output and ignores cache fields", () => {
    expect(meterRunTokens({ input: 49_000, output: 4_500 })).toBe(53_500);
    expect(meterRunTokens(undefined)).toBe(0);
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

  it("rejects every server-owned state field in cron.update (the reviewer's probe)", () => {
    for (const key of [
      "budgetTokensUsed",
      "budgetWindowStartMs",
      "budgetUnmeteredAtMs",
      "lastSlotAtMs",
      "resumedAtMs",
    ]) {
      expect(validateCronUpdateParams({ id: "j", patch: { state: { [key]: 0 } } }), key).toBe(
        false,
      );
    }
    // Ordinary state edits still validate.
    expect(validateCronUpdateParams({ id: "j", patch: { state: { lastError: "x" } } })).toBe(true);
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
        actions: [{ tool: "write", detail: "out.md" }],
      });
      const entries = await readCronRunLogEntries(logPath, { jobId: "j" });
      expect(entries).toHaveLength(1);
      expect(entries[0]?.actions).toEqual([{ tool: "write", detail: "out.md" }]);
      expect(entries[0]?.sources).toEqual([
        { tool: "read", detail: "MEMORY.md" },
        { tool: "memory_search" },
      ]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
