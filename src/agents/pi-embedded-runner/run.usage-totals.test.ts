import "./run.overflow-compaction.mocks.shared.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { isLikelyContextOverflowError } from "../pi-embedded-helpers.js";

vi.mock("../../utils.js", () => ({
  resolveUserPath: vi.fn((p: string) => p),
}));

import { runEmbeddedPiAgent } from "./run.js";
import {
  makeAttemptResult,
  makeCompactionSuccess,
  makeOverflowError,
} from "./run.overflow-compaction.fixture.js";
import {
  mockedCompactDirect,
  mockedRunEmbeddedAttempt,
  overflowBaseRunParams as baseParams,
} from "./run.overflow-compaction.shared-test.js";

const mockedIsLikelyContextOverflowError = vi.mocked(isLikelyContextOverflowError);

describe("runEmbeddedPiAgent run usage totals", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedIsLikelyContextOverflowError.mockImplementation((msg?: string) =>
      Boolean(msg?.toLowerCase().includes("request_too_large")),
    );
  });

  it("sums input and output over every attempt, retries included, and reports each step", async () => {
    // Attempt 1 spends tokens in a tool loop, then overflows; compaction
    // succeeds and attempt 2 finishes. attemptUsage is what the attempt layer
    // reports: the sum over that attempt's model calls.
    mockedRunEmbeddedAttempt
      .mockResolvedValueOnce(
        makeAttemptResult({
          promptError: makeOverflowError(),
          attemptUsage: { input: 40_000, output: 3_000 },
          toolMetas: [{ toolName: "read", meta: "notes/a.md" }],
        }),
      )
      .mockResolvedValueOnce(
        makeAttemptResult({
          promptError: null,
          attemptUsage: { input: 9_000, output: 1_500 },
          lastAssistant: {
            usage: { input: 6_000, output: 700, total: 6_700 },
            stopReason: "end_turn",
          } as never,
          toolMetas: [{ toolName: "exec", meta: "ls" }],
        }),
      );
    mockedCompactDirect.mockResolvedValueOnce(
      makeCompactionSuccess({ summary: "s", firstKeptEntryId: "e", tokensBefore: 150_000 }),
    );
    const onUsage = vi.fn();

    const result = await runEmbeddedPiAgent({ ...baseParams, onUsage });

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(2);
    // The whole run: 49k in, 4.5k out. agentMeta.usage.input reports only the
    // last attempt's input (9k), for context sizing, so it cannot meter spend.
    expect(result.meta.agentMeta?.runUsage).toEqual({
      input: 49_000,
      output: 4_500,
      cacheRead: 0,
      cacheWrite: 0,
    });
    expect(result.meta.agentMeta?.usage?.input).toBe(9_000);
    expect(onUsage.mock.calls.map(([usage]) => [usage.input, usage.output])).toEqual([
      [40_000, 3_000],
      [49_000, 4_500],
    ]);
    // Tool calls from both attempts, not only the last.
    expect(result.toolMetas).toEqual([
      { toolName: "read", meta: "notes/a.md" },
      { toolName: "exec", meta: "ls" },
    ]);
  });

  it("passes the message-tool, explicit-target and memory settings through to the attempt", async () => {
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(makeAttemptResult({ promptError: null }));
    const onLongTermMemoryGate = vi.fn();

    await runEmbeddedPiAgent({
      ...baseParams,
      disableMessageTool: true,
      requireExplicitMessageTarget: true,
      longTermMemoryAccess: "local-model-required",
      onLongTermMemoryGate,
    });

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledWith(
      expect.objectContaining({
        disableMessageTool: true,
        requireExplicitMessageTarget: true,
        longTermMemoryAccess: "local-model-required",
        onLongTermMemoryGate,
      }),
    );
  });
});
