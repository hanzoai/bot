import { describe, expect, it, vi } from "vitest";
import {
  makeIsolatedAgentTurnJob,
  makeIsolatedAgentTurnParams,
  setupRunCronIsolatedAgentTurnSuite,
} from "./run.suite-helpers.js";
import {
  isCliProviderMock,
  loadRunCronIsolatedAgentTurn,
  runEmbeddedPiAgentMock,
  runWithModelFallbackMock,
} from "./run.test-harness.js";

const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();
// Loaded after the harness so they see its mocks.
const { resolveCronDeliveryPlan } = await import("../delivery.js");
const { resolveCronLongTermMemoryAccess } = await import("./run.js");
const { LongTermMemoryEndpointRefusedError } =
  await import("../../agents/pi-embedded-runner/run/long-term-memory-gate.js");

type FallbackRun = (
  provider: string,
  model: string,
  options?: Record<string, unknown>,
) => Promise<unknown>;

/** Make runWithModelFallback call the real `run` callback once per candidate, as the real one does. */
function fallbackThrough(candidates: Array<[string, string]>) {
  runWithModelFallbackMock.mockImplementation(async ({ run }: { run: FallbackRun }) => {
    let lastError: unknown;
    for (const [provider, model] of candidates) {
      try {
        const result = await run(provider, model);
        return { result, provider, model };
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError;
  });
}

describe("runCronIsolatedAgentTurn — sources and actions", () => {
  setupRunCronIsolatedAgentTurnSuite();

  it("splits the runtime's tool calls into read-only sources and other actions", async () => {
    runWithModelFallbackMock.mockResolvedValue({
      result: {
        payloads: [{ text: "Your briefing" }],
        meta: { agentMeta: { usage: { input: 10, output: 20 } } },
        toolMetas: [
          { toolName: "read", meta: "~/.bot/workspace/memory/2026-11-24.md" },
          { toolName: "memory_search", meta: "open loops" },
          { toolName: "write", meta: "notes/briefing.md" },
          { toolName: "read", meta: "~/.bot/workspace/memory/2026-11-24.md" },
          { toolName: "exec", meta: "git log -1" },
        ],
      },
      provider: "openai",
      model: "gpt-4",
    });

    const result = await runCronIsolatedAgentTurn(
      makeIsolatedAgentTurnParams({ job: makeIsolatedAgentTurnJob() }),
    );

    expect(result.status).toBe("ok");
    expect(result.sources).toEqual([
      { tool: "read", detail: "~/.bot/workspace/memory/2026-11-24.md" },
      { tool: "memory_search", detail: "open loops" },
    ]);
    expect(result.actions).toEqual([
      { tool: "write", detail: "notes/briefing.md" },
      { tool: "exec", detail: "git log -1" },
    ]);
  });

  it("reports neither when the run made no tool calls", async () => {
    const result = await runCronIsolatedAgentTurn(
      makeIsolatedAgentTurnParams({ job: makeIsolatedAgentTurnJob() }),
    );
    expect(result.status).toBe("ok");
    expect(result.sources).toBeUndefined();
    expect(result.actions).toBeUndefined();
  });
});

describe("runCronIsolatedAgentTurn — usage metering", () => {
  setupRunCronIsolatedAgentTurnSuite();

  it("sums the runtime's accumulated usage over every fallback candidate, a failed one included", async () => {
    fallbackThrough([
      ["anthropic", "claude-sonnet-4-6"],
      ["openai", "gpt-4"],
    ]);
    runEmbeddedPiAgentMock
      .mockImplementationOnce(async (params: { onUsage?: (u: unknown) => void }) => {
        // Spends 30k/2k in a tool loop, then the provider fails.
        params.onUsage?.({ input: 30_000, output: 2_000, cacheRead: 0, cacheWrite: 0 });
        throw new Error("upstream 503");
      })
      .mockImplementationOnce(async (params: { onUsage?: (u: unknown) => void }) => {
        params.onUsage?.({ input: 5_000, output: 800, cacheRead: 0, cacheWrite: 0 });
        params.onUsage?.({ input: 11_000, output: 1_200, cacheRead: 0, cacheWrite: 0 });
        return {
          payloads: [{ text: "Your briefing" }],
          meta: { agentMeta: { usage: { input: 6_000, output: 1_200, total: 7_200 } } },
        };
      });
    const onUsage = vi.fn();

    const result = await runCronIsolatedAgentTurn({
      ...makeIsolatedAgentTurnParams({ job: makeIsolatedAgentTurnJob() }),
      onUsage,
    });

    expect(result.status).toBe("ok");
    expect(onUsage).toHaveBeenLastCalledWith({ input: 41_000, output: 3_200 });
  });
});

describe("runCronIsolatedAgentTurn — CLI-backed providers", () => {
  setupRunCronIsolatedAgentTurnSuite();

  it("refuses a budgeted job on a CLI-backed provider before any model call", async () => {
    isCliProviderMock.mockReturnValue(true);

    const result = await runCronIsolatedAgentTurn(
      makeIsolatedAgentTurnParams({
        job: makeIsolatedAgentTurnJob({ budget: { maxTokens: 1_000 } }),
      }),
    );

    expect(result.status).toBe("skipped");
    expect(result.error).toMatch(
      /^refused: provider "openai" is CLI-backed; the job has a token budget and a CLI-backed provider reports no usage$/,
    );
    expect(runWithModelFallbackMock).not.toHaveBeenCalled();
  });

  it('refuses a memoryScope "local-only" job on a CLI-backed provider', async () => {
    isCliProviderMock.mockReturnValue(true);

    const result = await runCronIsolatedAgentTurn(
      makeIsolatedAgentTurnParams({
        job: makeIsolatedAgentTurnJob({
          payload: { kind: "agentTurn", message: "brief me", memoryScope: "local-only" },
        }),
      }),
    );

    expect(result.status).toBe("skipped");
    expect(result.error).toContain("runs its own tools, which cannot be restricted");
    expect(runWithModelFallbackMock).not.toHaveBeenCalled();
  });

  it("still runs an unbudgeted, unscoped job on a CLI-backed provider", async () => {
    isCliProviderMock.mockReturnValue(true);
    const result = await runCronIsolatedAgentTurn(
      makeIsolatedAgentTurnParams({ job: makeIsolatedAgentTurnJob() }),
    );
    expect(result.status).toBe("ok");
    expect(runWithModelFallbackMock).toHaveBeenCalledOnce();
  });
});

describe("runCronIsolatedAgentTurn — long-term memory scope", () => {
  setupRunCronIsolatedAgentTurnSuite();

  const scoped = (delivery: { mode: "none" | "announce"; channel?: string; to?: string }) =>
    makeIsolatedAgentTurnJob({
      payload: { kind: "agentTurn", message: "brief me", memoryScope: "local-only" },
      delivery,
    });

  it('asks the runtime for "local-model-only" when the result is not delivered', async () => {
    vi.mocked(resolveCronDeliveryPlan).mockReturnValueOnce({
      mode: "none",
      requested: false,
    } as never);
    fallbackThrough([["ollama", "llama3.2"]]);
    await runCronIsolatedAgentTurn(makeIsolatedAgentTurnParams({ job: scoped({ mode: "none" }) }));
    expect(runEmbeddedPiAgentMock).toHaveBeenCalledWith(
      expect.objectContaining({ longTermMemoryAccess: "local-model-only" }),
    );
  });

  it('asks the runtime for "none" when the result is delivered anywhere', async () => {
    // Webhook delivery also leaves the device; it needs no channel mocks here.
    vi.mocked(resolveCronDeliveryPlan).mockReturnValueOnce({
      mode: "webhook",
      requested: false,
    } as never);
    fallbackThrough([["ollama", "llama3.2"]]);
    await runCronIsolatedAgentTurn(
      makeIsolatedAgentTurnParams({
        job: scoped({ mode: "announce", channel: "telegram", to: "123" }),
      }),
    );
    expect(runEmbeddedPiAgentMock).toHaveBeenCalledWith(
      expect.objectContaining({ longTermMemoryAccess: "none" }),
    );
  });

  it("treats an unknown delivery mode as delivered (fail closed)", () => {
    expect(resolveCronLongTermMemoryAccess({ memoryScope: "local-only", deliveryMode: "" })).toBe(
      "none",
    );
    expect(
      resolveCronLongTermMemoryAccess({ memoryScope: "local-only", deliveryMode: "webhook" }),
    ).toBe("none");
  });

  it("leaves unscoped jobs alone", async () => {
    fallbackThrough([["openai", "gpt-4"]]);
    await runCronIsolatedAgentTurn(
      makeIsolatedAgentTurnParams({ job: makeIsolatedAgentTurnJob() }),
    );
    expect(runEmbeddedPiAgentMock).toHaveBeenCalledWith(
      expect.objectContaining({ longTermMemoryAccess: undefined }),
    );
  });
});

describe("runCronIsolatedAgentTurn — fallback after long-term memory", () => {
  setupRunCronIsolatedAgentTurnSuite();

  type EmbeddedParams = {
    longTermMemoryAccess?: string;
    onLongTermMemoryGate?: (decision: { granted: boolean }) => void;
  };

  const scopedUndelivered = () => {
    vi.mocked(resolveCronDeliveryPlan).mockReturnValueOnce({
      mode: "none",
      requested: false,
    } as never);
    return makeIsolatedAgentTurnJob({
      payload: { kind: "agentTurn", message: "brief me", memoryScope: "local-only" },
      delivery: { mode: "none" },
    });
  };

  /** Emulates the runtime gate: local-model-required refuses a remote endpoint before any call. */
  const runtimeFor =
    (endpointIsLocal: boolean, outcome: "ok" | "throw") => async (params: EmbeddedParams) => {
      if (params.longTermMemoryAccess === "local-model-required" && !endpointIsLocal) {
        throw new LongTermMemoryEndpointRefusedError("https://api.anthropic.com");
      }
      params.onLongTermMemoryGate?.({ granted: endpointIsLocal });
      if (outcome === "throw") {
        throw new Error("local model crashed");
      }
      return { payloads: [{ text: "Your briefing" }], meta: { agentMeta: {} } };
    };

  const accessPerCall = () =>
    runEmbeddedPiAgentMock.mock.calls.map(
      ([params]) => (params as EmbeddedParams).longTermMemoryAccess,
    );

  it("refuses a remote fallback once a local model had long-term memory, and records why", async () => {
    const job = scopedUndelivered();
    fallbackThrough([
      ["ollama", "llama3.2"],
      ["anthropic", "claude-sonnet-4-6"],
    ]);
    runEmbeddedPiAgentMock
      .mockImplementationOnce(runtimeFor(true, "throw"))
      .mockImplementationOnce(runtimeFor(false, "ok"));

    const result = await runCronIsolatedAgentTurn(makeIsolatedAgentTurnParams({ job }));

    expect(accessPerCall()).toEqual(["local-model-only", "local-model-required"]);
    expect(result.status).toBe("error");
    expect(result.refusedFallbacks).toEqual([
      "anthropic/claude-sonnet-4-6: refused: endpoint https://api.anthropic.com is not a loopback address, and an earlier model in this run already had long-term memory in the same transcript",
    ]);
  });

  it("still falls back to another loopback model after memory was reached", async () => {
    const job = scopedUndelivered();
    fallbackThrough([
      ["ollama", "llama3.2"],
      ["ollama", "qwen3"],
    ]);
    runEmbeddedPiAgentMock
      .mockImplementationOnce(runtimeFor(true, "throw"))
      .mockImplementationOnce(runtimeFor(true, "ok"));

    const result = await runCronIsolatedAgentTurn(makeIsolatedAgentTurnParams({ job }));

    expect(result.status).toBe("ok");
    expect(result.refusedFallbacks).toBeUndefined();
  });

  it("leaves a remote fallback gated, not refused, when no earlier model had memory", async () => {
    const job = scopedUndelivered();
    fallbackThrough([
      ["anthropic", "claude-sonnet-4-6"],
      ["openai", "gpt-4"],
    ]);
    runEmbeddedPiAgentMock
      .mockImplementationOnce(runtimeFor(false, "throw"))
      .mockImplementationOnce(runtimeFor(false, "ok"));

    const result = await runCronIsolatedAgentTurn(makeIsolatedAgentTurnParams({ job }));

    expect(accessPerCall()).toEqual(["local-model-only", "local-model-only"]);
    expect(result.status).toBe("ok");
  });
});
