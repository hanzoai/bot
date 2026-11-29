import { OLLAMA_NATIVE_BASE_URL } from "../../ollama-stream.js";

/**
 * Which stream function an attempt uses, and where that function will actually
 * connect. One answer for both questions: the attempt picks its stream
 * function from `kind`, and the long-term memory gate checks `destination`,
 * so the gate can never pass a URL the transport does not use.
 *
 * - `ollama-native`: the Ollama /api/chat client, at the provider's configured
 *   base URL if there is one, else the model's, else Ollama's default.
 * - `openai-websocket`: the OpenAI Responses WebSocket, which always connects
 *   to OpenAI ({@link OPENAI_RESPONSES_WS_URL}) whatever `model.baseUrl` says.
 * - `pi-ai`: pi-ai's HTTP clients. Most send to `model.baseUrl`; the
 *   exceptions are {@link API_DESTINATION_NOT_FROM_BASE_URL}, whose real
 *   destination is not knowable from it, so `destination` is undefined.
 */
/**
 * The OpenAI Responses WebSocket endpoint. The attempt passes this to the
 * WebSocket stream explicitly (managerOptions.url), so the URL the gate checks
 * is the URL the transport is given. That stream can also fall back to HTTP at
 * `model.baseUrl` (SSE mode, or a broken socket), so it may reach either; the
 * gate sees OpenAI, which is the side that matters.
 */
export const OPENAI_RESPONSES_WS_URL = "wss://api.openai.com/v1/responses";

export type AttemptModelTransport =
  | { kind: "ollama-native"; destination: string }
  | { kind: "openai-websocket"; destination: string }
  | { kind: "pi-ai"; destination: string | undefined };

/**
 * pi-ai APIs whose client can connect somewhere other than `model.baseUrl`:
 * Azure prefers AZURE_OPENAI_BASE_URL / its resource name over it, and
 * Bedrock uses the regional AWS endpoint unless the base URL is an explicit
 * one. Checked against @mariozechner/pi-ai 0.73.1's providers; the others
 * (anthropic, openai completions and responses, codex, google, vertex,
 * mistral) pass `model.baseUrl` to their client.
 */
export const API_DESTINATION_NOT_FROM_BASE_URL: ReadonlySet<string> = new Set([
  "azure-openai-responses",
  "bedrock-converse-stream",
]);

export function resolveOllamaBaseUrlForRun(params: {
  modelBaseUrl?: string;
  providerBaseUrl?: string;
}): string {
  const providerBaseUrl = params.providerBaseUrl?.trim() ?? "";
  if (providerBaseUrl) {
    return providerBaseUrl;
  }
  const modelBaseUrl = params.modelBaseUrl?.trim() ?? "";
  if (modelBaseUrl) {
    return modelBaseUrl;
  }
  return OLLAMA_NATIVE_BASE_URL;
}

export function resolveAttemptModelTransport(params: {
  model: { api?: string; baseUrl?: string };
  provider: string;
  /** The provider's configured base URL (models.providers.<id>.baseUrl). */
  providerBaseUrl?: string;
  /** Whether a key for the provider is stored; the OpenAI WebSocket needs one. */
  hasProviderApiKey: boolean;
}): AttemptModelTransport {
  const modelBaseUrl = typeof params.model.baseUrl === "string" ? params.model.baseUrl : undefined;
  if (params.model.api === "ollama") {
    return {
      kind: "ollama-native",
      destination: resolveOllamaBaseUrlForRun({
        modelBaseUrl,
        providerBaseUrl: params.providerBaseUrl,
      }),
    };
  }
  if (
    params.model.api === "openai-responses" &&
    params.provider === "openai" &&
    params.hasProviderApiKey
  ) {
    return { kind: "openai-websocket", destination: OPENAI_RESPONSES_WS_URL };
  }
  if (params.model.api && API_DESTINATION_NOT_FROM_BASE_URL.has(params.model.api)) {
    return { kind: "pi-ai", destination: undefined };
  }
  return { kind: "pi-ai", destination: modelBaseUrl };
}
