import { describe, expect, it } from "vitest";
import { isLongTermMemoryAllowed } from "./long-term-memory-gate.js";
import { OPENAI_RESPONSES_WS_URL, resolveAttemptModelTransport } from "./model-transport.js";

const LOCAL_PROXY = "http://127.0.0.1:4000/v1";

describe("resolveAttemptModelTransport", () => {
  it("routes OpenAI Responses with a stored key to the WebSocket, which connects to OpenAI", () => {
    const transport = resolveAttemptModelTransport({
      model: { api: "openai-responses", baseUrl: LOCAL_PROXY },
      provider: "openai",
      hasProviderApiKey: true,
    });
    expect(transport).toEqual({ kind: "openai-websocket", destination: OPENAI_RESPONSES_WS_URL });
    // The gate therefore refuses memory even though model.baseUrl is loopback.
    expect(isLongTermMemoryAllowed("local-model-only", { baseUrl: transport.destination })).toBe(
      false,
    );
  });

  it("uses HTTP to model.baseUrl for OpenAI Responses without a stored key", () => {
    expect(
      resolveAttemptModelTransport({
        model: { api: "openai-responses", baseUrl: LOCAL_PROXY },
        provider: "openai",
        hasProviderApiKey: false,
      }),
    ).toEqual({ kind: "pi-ai", destination: LOCAL_PROXY });
  });

  it("checks the Ollama URL the native client really uses: the provider's base URL wins", () => {
    const transport = resolveAttemptModelTransport({
      model: { api: "ollama", baseUrl: "http://127.0.0.1:11434" },
      provider: "ollama",
      providerBaseUrl: "http://gpu-box.lan:11434",
      hasProviderApiKey: false,
    });
    expect(transport).toEqual({ kind: "ollama-native", destination: "http://gpu-box.lan:11434" });
    expect(isLongTermMemoryAllowed("local-model-only", { baseUrl: transport.destination })).toBe(
      false,
    );
  });

  it("treats APIs whose client may ignore model.baseUrl as an unknown destination", () => {
    for (const api of ["azure-openai-responses", "bedrock-converse-stream"]) {
      const transport = resolveAttemptModelTransport({
        model: { api, baseUrl: LOCAL_PROXY },
        provider: "x",
        hasProviderApiKey: true,
      });
      expect(transport).toEqual({ kind: "pi-ai", destination: undefined });
      expect(isLongTermMemoryAllowed("local-model-only", { baseUrl: transport.destination })).toBe(
        false,
      );
    }
  });

  it("uses model.baseUrl for the pi-ai clients that send to it", () => {
    for (const api of ["openai-completions", "anthropic-messages", "google-generative-ai"]) {
      expect(
        resolveAttemptModelTransport({
          model: { api, baseUrl: LOCAL_PROXY },
          provider: "custom",
          hasProviderApiKey: true,
        }),
      ).toEqual({ kind: "pi-ai", destination: LOCAL_PROXY });
    }
  });
});
