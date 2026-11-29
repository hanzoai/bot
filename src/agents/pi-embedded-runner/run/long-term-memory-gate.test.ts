import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AnyAgentTool } from "../../pi-tools.types.js";
import {
  LongTermMemoryEndpointRefusedError,
  applyLongTermMemoryGate,
  isLongTermMemoryAllowed,
  isLoopbackModelEndpoint,
} from "./long-term-memory-gate.js";

function fakeTool(name: string): AnyAgentTool & { execute: ReturnType<typeof vi.fn> } {
  return {
    name,
    label: name,
    description: name,
    parameters: {} as never,
    execute: vi.fn(async () => ({ content: [{ type: "text", text: `${name} ok` }], details: {} })),
  } as never;
}

const REMOTE = { baseUrl: "https://api.hanzo.ai/v1" };
const LOCAL = { baseUrl: "http://127.0.0.1:11434" };

describe("long-term memory gate", () => {
  let workspace: string;
  let outside: string;

  beforeEach(async () => {
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), "bot-ltm-ws-"));
    outside = await fs.mkdtemp(path.join(os.tmpdir(), "bot-ltm-out-"));
    await fs.writeFile(path.join(workspace, "MEMORY.md"), "secret long-term memory\n");
    await fs.mkdir(path.join(workspace, "memory"));
    await fs.writeFile(path.join(workspace, "memory", "2026-11-24.md"), "daily note\n");
    await fs.symlink(path.join(workspace, "MEMORY.md"), path.join(workspace, "notes.md"));
    await fs.writeFile(path.join(outside, "transcript.jsonl"), "{}\n");
  });

  afterEach(async () => {
    await fs.rm(workspace, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });

  it("treats only loopback endpoints as on this machine", () => {
    expect(isLoopbackModelEndpoint(LOCAL)).toBe(true);
    expect(isLoopbackModelEndpoint({ baseUrl: "http://localhost:1234/v1" })).toBe(true);
    expect(isLoopbackModelEndpoint({ baseUrl: "http://[::1]:8080" })).toBe(true);
    expect(isLoopbackModelEndpoint({ baseUrl: "http://192.168.1.20:11434" })).toBe(false);
    expect(isLoopbackModelEndpoint(REMOTE)).toBe(false);
    expect(isLoopbackModelEndpoint({})).toBe(false);
  });

  it("allows memory for local-model-only on a loopback model, never for none, always for full", () => {
    expect(isLongTermMemoryAllowed("local-model-only", LOCAL)).toBe(true);
    expect(isLongTermMemoryAllowed("local-model-only", REMOTE)).toBe(false);
    expect(isLongTermMemoryAllowed("none", LOCAL)).toBe(false);
    expect(isLongTermMemoryAllowed(undefined, REMOTE)).toBe(true);
    expect(isLongTermMemoryAllowed("full", REMOTE)).toBe(true);
  });

  it("refuses a non-loopback endpoint outright under local-model-required, before building tools", () => {
    expect(isLongTermMemoryAllowed("local-model-required", LOCAL)).toBe(true);
    expect(() => isLongTermMemoryAllowed("local-model-required", REMOTE)).toThrow(
      LongTermMemoryEndpointRefusedError,
    );
    expect(() =>
      applyLongTermMemoryGate({
        tools: [fakeTool("read"), fakeTool("exec")],
        access: "local-model-required",
        model: REMOTE,
        workspaceDir: workspace,
      }),
    ).toThrow(
      "refused: endpoint https://api.hanzo.ai/v1 is not a loopback address, and an earlier model in this run already had long-term memory in the same transcript",
    );
    const local = applyLongTermMemoryGate({
      tools: [fakeTool("read"), fakeTool("exec")],
      access: "local-model-required",
      model: LOCAL,
      workspaceDir: workspace,
    });
    expect(local.withheld).toBe(false);
    expect(local.tools.map((tool) => tool.name)).toEqual(["read", "exec"]);
  });

  it("keeps the tool list unchanged when memory is allowed", () => {
    const tools = [fakeTool("read"), fakeTool("memory_search"), fakeTool("exec")];
    const gated = applyLongTermMemoryGate({
      tools,
      access: "local-model-only",
      model: LOCAL,
      workspaceDir: workspace,
    });
    expect(gated.withheld).toBe(false);
    expect(gated.tools).toBe(tools);
  });

  it("keeps only read when memory is withheld: no memory tools, exec, grep or session history", () => {
    const gated = applyLongTermMemoryGate({
      tools: [
        "read",
        "memory_search",
        "memory_get",
        "exec",
        "grep",
        "sessions_history",
        "message",
      ].map(fakeTool),
      access: "local-model-only",
      model: REMOTE,
      workspaceDir: workspace,
    });
    expect(gated.withheld).toBe(true);
    expect(gated.tools.map((tool) => tool.name)).toEqual(["read"]);
  });

  it("refuses a hard link to MEMORY.md", async () => {
    await fs.link(path.join(workspace, "MEMORY.md"), path.join(workspace, "copy.md"));
    const read = fakeTool("read");
    const [gatedRead] = applyLongTermMemoryGate({
      tools: [read],
      access: "none",
      model: LOCAL,
      workspaceDir: workspace,
    }).tools;
    await expect(
      gatedRead?.execute("call", { path: "copy.md" }, undefined, undefined),
    ).rejects.toThrow();
    expect(read.execute).not.toHaveBeenCalled();
  });

  it("refuses MEMORY.md by name and through a symlink; allows a daily note", async () => {
    const read = fakeTool("read");
    const [gatedRead] = applyLongTermMemoryGate({
      tools: [read],
      access: "none",
      model: LOCAL,
      workspaceDir: workspace,
    }).tools;
    if (!gatedRead) {
      throw new Error("read tool missing");
    }
    for (const filePath of ["MEMORY.md", "notes.md", path.join(workspace, "MEMORY.md")]) {
      await expect(
        gatedRead.execute("call", { path: filePath }, undefined, undefined),
      ).rejects.toThrow(/MEMORY\.md is long-term memory and is not available to this run/);
    }
    expect(read.execute).not.toHaveBeenCalled();

    await gatedRead.execute("call", { path: "memory/2026-11-24.md" }, undefined, undefined);
    expect(read.execute).toHaveBeenCalledTimes(1);
  });

  it("refuses reads outside the workspace, where session transcripts live", async () => {
    const read = fakeTool("read");
    const [gatedRead] = applyLongTermMemoryGate({
      tools: [read],
      access: "none",
      model: LOCAL,
      workspaceDir: workspace,
    }).tools;
    await expect(
      gatedRead?.execute(
        "call",
        { path: path.join(outside, "transcript.jsonl") },
        undefined,
        undefined,
      ),
    ).rejects.toThrow();
    expect(read.execute).not.toHaveBeenCalled();
  });
});
