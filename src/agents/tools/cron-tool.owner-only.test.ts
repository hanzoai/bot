import { beforeEach, describe, expect, it, vi } from "vitest";

const { callGatewayMock } = vi.hoisted(() => ({
  callGatewayMock: vi.fn(),
}));

vi.mock("../../gateway/call.js", () => ({
  callGateway: (opts: unknown) => callGatewayMock(opts),
}));

vi.mock("../agent-scope.js", () => ({
  resolveSessionAgentId: () => "agent-123",
}));

import { createCronTool, findOwnerOnlyCronPatchFields } from "./cron-tool.js";

describe("cron tool: limits an agent cannot lift", () => {
  beforeEach(() => {
    callGatewayMock.mockReset();
    callGatewayMock.mockResolvedValue({ ok: true });
  });

  it.each([
    ["removing the budget", { budget: null }, "budget"],
    ["raising the budget", { budget: { maxTokens: 10_000_000 } }, "budget"],
    ["resetting the budget counters", { state: { budgetTokensUsed: 0 } }, "state"],
    [
      "lifting the memory scope",
      { payload: { kind: "agentTurn", memoryScope: undefined } },
      "payload.memoryScope",
    ],
  ])("refuses %s and never reaches the gateway", async (_label, patch, field) => {
    const tool = createCronTool();
    await expect(tool.execute("call", { action: "update", jobId: "job-1", patch })).rejects.toThrow(
      `${field} can only be changed by the owner (bot cron edit, or the gateway cron.update RPC), not by an agent tool call`,
    );
    expect(callGatewayMock).not.toHaveBeenCalled();
  });

  it("still lets the agent make ordinary edits", async () => {
    const tool = createCronTool();
    await tool.execute("call", { action: "update", jobId: "job-1", patch: { enabled: false } });
    expect(callGatewayMock).toHaveBeenCalledTimes(1);
  });

  it("finds nothing owner-only in an ordinary patch", () => {
    expect(findOwnerOnlyCronPatchFields({ name: "x", payload: { message: "y" } })).toEqual([]);
    expect(findOwnerOnlyCronPatchFields(undefined)).toEqual([]);
  });
});
