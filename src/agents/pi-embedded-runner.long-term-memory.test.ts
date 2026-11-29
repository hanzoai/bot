import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import "./test-helpers/fast-coding-tools.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { BotConfig } from "../config/config.js";

// A real runEmbeddedPiAgent -> runEmbeddedAttempt, with the model call faked at
// the stream function. It checks the two things a unit test cannot: that the
// attempt gates on the endpoint its chosen transport connects to, and that it
// reports the gate's decision (cron's fallback refusal depends on that signal).

const { streamCalls, wsFactoryCalls } = vi.hoisted(() => ({
  streamCalls: [] as Array<{ transport: string }>,
  wsFactoryCalls: [] as Array<{ url?: string }>,
}));

vi.mock("@mariozechner/pi-coding-agent", async () => {
  return await vi.importActual<typeof import("@mariozechner/pi-coding-agent")>(
    "@mariozechner/pi-coding-agent",
  );
});

function fakeStream(
  actual: typeof import("@mariozechner/pi-ai"),
  transport: string,
  model: { api: string; provider: string; id: string },
  _context: unknown,
) {
  streamCalls.push({ transport });
  const stream = actual.createAssistantMessageEventStream();
  queueMicrotask(() => {
    stream.push({
      type: "done",
      reason: "stop",
      message: {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: "ok" }],
        stopReason: "stop" as const,
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        timestamp: Date.now(),
      },
    });
    stream.end();
  });
  return stream;
}

vi.mock("@mariozechner/pi-ai", async () => {
  const actual = await vi.importActual<typeof import("@mariozechner/pi-ai")>("@mariozechner/pi-ai");
  return {
    ...actual,
    streamSimple: (model: never, context: never) => fakeStream(actual, "http", model, context),
  };
});

vi.mock("./openai-ws-stream.js", async () => {
  const actual =
    await vi.importActual<typeof import("./openai-ws-stream.js")>("./openai-ws-stream.js");
  const piAi = await vi.importActual<typeof import("@mariozechner/pi-ai")>("@mariozechner/pi-ai");
  return {
    ...actual,
    createOpenAIWebSocketStreamFn: (
      _apiKey: string,
      _sessionId: string,
      opts?: { managerOptions?: { url?: string } },
    ) => {
      wsFactoryCalls.push({ url: opts?.managerOptions?.url });
      return (model: never, context: never) => fakeStream(piAi, "websocket", model, context);
    },
  };
});

// Implicit provider discovery is not under test, and it currently throws on
// main (models-config.providers.ts references an undefined `env`).
vi.mock("./models-config.providers.js", async () => {
  const actual = await vi.importActual<typeof import("./models-config.providers.js")>(
    "./models-config.providers.js",
  );
  return { ...actual, resolveImplicitProviders: async () => ({}) };
});

let runEmbeddedPiAgent: typeof import("./pi-embedded-runner/run.js").runEmbeddedPiAgent;
let tempRoot: string;
let agentDir: string;
let workspaceDir: string;
let counter = 0;

beforeAll(async () => {
  vi.useRealTimers();
  ({ runEmbeddedPiAgent } = await import("./pi-embedded-runner/run.js"));
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "bot-ltm-runner-"));
  agentDir = path.join(tempRoot, "agent");
  workspaceDir = path.join(tempRoot, "workspace");
  await fs.mkdir(agentDir, { recursive: true });
  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.writeFile(path.join(workspaceDir, "MEMORY.md"), "long-term memory\n");
}, 180_000);

afterAll(async () => {
  await fs.rm(tempRoot, { recursive: true, force: true });
});

beforeEach(() => {
  streamCalls.length = 0;
  wsFactoryCalls.length = 0;
});

function openAiConfig(api: "openai-completions" | "openai-responses", baseUrl: string) {
  return {
    models: {
      providers: {
        openai: {
          api,
          apiKey: "sk-test",
          baseUrl,
          models: [
            {
              id: "mock-1",
              name: "Mock",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 16_000,
              maxTokens: 2048,
            },
          ],
        },
      },
    },
  } satisfies BotConfig;
}

async function run(config: BotConfig) {
  counter += 1;
  const onLongTermMemoryGate = vi.fn();
  await runEmbeddedPiAgent({
    sessionId: `session-${counter}`,
    sessionKey: `agent:test:ltm:${counter}`,
    sessionFile: path.join(workspaceDir, `session-${counter}.jsonl`),
    workspaceDir,
    agentDir,
    config,
    prompt: "brief me",
    provider: "openai",
    model: "mock-1",
    timeoutMs: 10_000,
    runId: `run-ltm-${counter}`,
    enqueue: async (task) => await task(),
    longTermMemoryAccess: "local-model-only",
    onLongTermMemoryGate,
  });
  return onLongTermMemoryGate;
}

describe("runEmbeddedPiAgent: long-term memory gate against the real transport", () => {
  it("grants memory over HTTP to a loopback base URL, and reports it", async () => {
    const onGate = await run(openAiConfig("openai-completions", "http://127.0.0.1:4000/v1"));

    expect(onGate).toHaveBeenCalledWith({ granted: true });
    expect(streamCalls).toEqual([{ transport: "http" }]);
    expect(wsFactoryCalls).toEqual([]);
  }, 60_000);

  it("withholds memory when the WebSocket transport is chosen, whatever model.baseUrl says", async () => {
    // A local proxy URL plus an OpenAI key: the existing transport choice is
    // the Responses WebSocket, which connects to OpenAI, not to the proxy.
    const onGate = await run(openAiConfig("openai-responses", "http://127.0.0.1:4000/v1"));

    expect(onGate).not.toHaveBeenCalledWith({ granted: true });
    expect(onGate).toHaveBeenCalledWith({ granted: false });
    expect(wsFactoryCalls).toEqual([{ url: "wss://api.openai.com/v1/responses" }]);
    expect(streamCalls).toEqual([{ transport: "websocket" }]);
  }, 60_000);

  it("withholds memory over HTTP to a remote base URL, and reports it", async () => {
    const onGate = await run(openAiConfig("openai-completions", "https://example.com/v1"));

    expect(onGate).toHaveBeenCalledWith({ granted: false });
    expect(streamCalls).toEqual([{ transport: "http" }]);
  }, 60_000);
});
