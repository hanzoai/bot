import { describe, expect, it } from "vitest";
import {
  makeIsolatedAgentTurnJob,
  makeIsolatedAgentTurnParams,
  setupRunCronIsolatedAgentTurnSuite,
} from "./run.suite-helpers.js";
import { loadRunCronIsolatedAgentTurn, runWithModelFallbackMock } from "./run.test-harness.js";

const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();

describe("runCronIsolatedAgentTurn — sources", () => {
  setupRunCronIsolatedAgentTurnSuite();

  it("returns the agent runtime's tool calls as the run's sources", async () => {
    runWithModelFallbackMock.mockResolvedValue({
      result: {
        payloads: [{ text: "Your briefing" }],
        meta: { agentMeta: { usage: { input: 10, output: 20 } } },
        toolMetas: [
          { toolName: "read", meta: "~/.bot/workspace/MEMORY.md" },
          { toolName: "memory_search", meta: "open loops" },
          { toolName: "read", meta: "~/.bot/workspace/MEMORY.md" },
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
      { tool: "read", detail: "~/.bot/workspace/MEMORY.md" },
      { tool: "memory_search", detail: "open loops" },
    ]);
  });

  it("reports no sources when the run made no tool calls", async () => {
    const result = await runCronIsolatedAgentTurn(
      makeIsolatedAgentTurnParams({ job: makeIsolatedAgentTurnJob() }),
    );
    expect(result.status).toBe("ok");
    expect(result.sources).toBeUndefined();
  });
});
