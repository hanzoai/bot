import { describe, expect, it } from "vitest";
import { resolveHanzoGatewayBaseUrl } from "../agents/models-config.providers.js";
import { resolvePreferredProviderForAuthChoice } from "./auth-choice.preferred-provider.js";
import { applyAuthChoiceHanzo } from "./auth-choice.apply.hanzo.js";
import { inferAuthChoiceFromFlags } from "./onboard-non-interactive/local/auth-choice-inference.js";
import { HanzodBotClient } from "../infra/hanzod-bot-client.js";
import { hanzoEngineLocalConfig, HANZO_ENGINE_LOCAL_ORIGIN, HANZO_CLOUD_LOCAL_ORIGIN } from "./hanzo-cloud-config.js";

describe("Offline-first Hanzo Bot Onboarding (:1234 and :8080)", () => {
  it("resolves HANZO_ENGINE_URL and HANZO_OFFLINE=1 to local engine on :1234", () => {
    expect(resolveHanzoGatewayBaseUrl({ HANZO_ENGINE_URL: "http://127.0.0.1:1234" })).toBe(
      "http://127.0.0.1:1234/v1",
    );
    expect(resolveHanzoGatewayBaseUrl({ HANZO_ENGINE_URL: "http://127.0.0.1:1234/v1/" })).toBe(
      "http://127.0.0.1:1234/v1",
    );
    expect(resolveHanzoGatewayBaseUrl({ HANZO_OFFLINE: "1" })).toBe("http://127.0.0.1:1234/v1");
    expect(resolveHanzoGatewayBaseUrl({ HANZO_LOCAL: "1" })).toBe("http://127.0.0.1:1234/v1");
  });

  it("HanzodBotClient honors HANZO_ENGINE_URL and HANZO_CLOUD_URL", () => {
    const prevEngine = process.env.HANZO_ENGINE_URL;
    const prevCloud = process.env.HANZO_CLOUD_URL;
    try {
      process.env.HANZO_ENGINE_URL = "http://127.0.0.1:1234";
      process.env.HANZO_CLOUD_URL = "http://127.0.0.1:8080";

      const client = new HanzodBotClient();
      expect(client.localBaseUrl).toBe("http://127.0.0.1:3690");
      expect(client.engineBaseUrl).toBe("http://127.0.0.1:1234");
      expect(client.cloudBaseUrl).toBe("http://127.0.0.1:8080");
      process.env.HANZO_CLOUD_URL = "http://127.0.0.1:9090";
      expect(client.cloudBaseUrl).toBe("http://127.0.0.1:9090");
    } finally {
      if (prevEngine !== undefined) {
        process.env.HANZO_ENGINE_URL = prevEngine;
      } else {
        delete process.env.HANZO_ENGINE_URL;
      }
      if (prevCloud !== undefined) {
        process.env.HANZO_CLOUD_URL = prevCloud;
      } else {
        delete process.env.HANZO_CLOUD_URL;
      }
    }
  });

  it("generates deterministic offline hanzoEngineLocalConfig for home dir", () => {
    const cfg = hanzoEngineLocalConfig("/Users/test");
    expect(cfg.gateway.mode).toBe("local");
    expect(cfg.gateway.bind).toBe("loopback");
    expect(cfg.cloud.baseUrl).toBe(HANZO_CLOUD_LOCAL_ORIGIN);
    expect(cfg.models.providers.hanzo.baseUrl).toBe(`${HANZO_ENGINE_LOCAL_ORIGIN}/v1`);
    expect(cfg.models.providers.hanzo.apiKey).toBe("local");
    expect(cfg.agents.defaults.model).toBe("hanzo/enso");
  });

  it("applies hanzo-local auth choice with zero hosted credentials", async () => {
    const baseConfig = {
      gateway: { mode: "local" as const },
    };

    const res = await applyAuthChoiceHanzo({
      authChoice: "hanzo-local",
      config: baseConfig,
      prompter: {} as any,
      runtime: {} as any,
      setDefaultModel: true,
      opts: {
        engineUrl: "http://127.0.0.1:1234",
        cloudUrl: "http://127.0.0.1:8080",
      },
    });

    expect(res).not.toBeNull();
    const cfg = res!.config;
    expect(cfg.cloud?.baseUrl).toBe("http://127.0.0.1:8080");
    expect(cfg.models?.providers?.hanzo?.baseUrl).toBe("http://127.0.0.1:1234/v1");
    expect(cfg.models?.providers?.hanzo?.apiKey).toBe("local");
    expect(cfg.agents?.defaults?.model).toEqual({ primary: "hanzo/enso" });
    expect(cfg.auth?.profiles?.["hanzo:local"]).toBeDefined();
    expect(cfg.auth?.profiles?.["hanzo:local"]?.provider).toBe("hanzo");
  });

  it("infers hanzo-local choice from --offline flag and --engine-url", () => {
    const infOffline = inferAuthChoiceFromFlags({ offline: true });
    expect(infOffline.choice).toBe("hanzo-local");
    expect(infOffline.matches[0]?.label).toBe("--offline");

    const infEngine = inferAuthChoiceFromFlags({ engineUrl: "http://127.0.0.1:1234" });
    expect(infEngine.choice).toBe("hanzo-local");
    expect(infEngine.matches[0]?.label).toBe("--engine-url");
  });

  it("resolves preferred provider for hanzo-local and hanzo-cloud", () => {
    expect(resolvePreferredProviderForAuthChoice("hanzo-local")).toBe("hanzo");
    expect(resolvePreferredProviderForAuthChoice("hanzo-cloud")).toBe("hanzo");
  });
});
