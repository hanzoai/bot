import type { BotConfig } from "../config/config.js";
import type { ApplyAuthChoiceParams, ApplyAuthChoiceResult } from "./auth-choice.apply.js";
import { applyAuthChoiceHanzoIam } from "./auth-choice.apply.hanzo-iam.js";
import { applyPrimaryModel } from "./model-picker.js";
import { applyAuthProfileConfig } from "./onboard-auth.js";

export async function applyAuthChoiceHanzo(
  params: ApplyAuthChoiceParams,
): Promise<ApplyAuthChoiceResult | null> {
  if (params.authChoice !== "hanzo-local" && params.authChoice !== "hanzo-cloud") {
    return null;
  }

  if (params.authChoice === "hanzo-cloud") {
    return await applyAuthChoiceHanzoIam(params);
  }

  // hanzo-local: Offline-first onboarding pointed exclusively at local engine (:1234) and cloud (:8080)
  const engineUrl =
    params.opts?.engineUrl?.trim() ||
    process.env.HANZO_ENGINE_URL?.trim() ||
    "http://127.0.0.1:1234";
  const cleanEngine = engineUrl.replace(/\/+$/, "");
  const baseUrl = cleanEngine.endsWith("/v1") ? cleanEngine : `${cleanEngine}/v1`;

  const cloudUrl =
    params.opts?.cloudUrl?.trim() ||
    process.env.HANZO_CLOUD_URL?.trim() ||
    "http://127.0.0.1:8080";
  const cleanCloud = cloudUrl.replace(/\/+$/, "");

  let nextConfig: BotConfig = {
    ...params.config,
    cloud: {
      ...params.config.cloud,
      baseUrl: cleanCloud,
    },
    models: {
      ...params.config.models,
      providers: {
        ...params.config.models?.providers,
        hanzo: {
          baseUrl,
          apiKey: "local",
          models: [
            {
              id: "enso",
              name: "Enso",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 200_000,
              maxTokens: 8192,
            },
          ],
        },
      },
    },
  };

  if (params.setDefaultModel) {
    nextConfig = applyPrimaryModel(nextConfig, "hanzo/enso");
  }

  nextConfig = applyAuthProfileConfig(nextConfig, {
    profileId: "hanzo:local",
    provider: "hanzo",
    mode: "api_key",
  });

  return { config: nextConfig };
}
