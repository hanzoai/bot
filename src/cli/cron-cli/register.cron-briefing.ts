import type { Command } from "commander";
import {
  MORNING_BRIEFING_DEFAULT_MAX_LATE_MS,
  MORNING_BRIEFING_DEFAULT_MAX_TOKENS,
  buildMorningBriefingJob,
} from "../../cron/starters/morning-briefing.js";
import { danger } from "../../globals.js";
import { sanitizeAgentId } from "../../routing/session-key.js";
import { defaultRuntime } from "../../runtime.js";
import type { GatewayRpcOpts } from "../gateway-rpc.js";
import { addGatewayClientOptions, callGatewayFromCli } from "../gateway-rpc.js";
import { getCronChannelOptions, parseDurationMs, warnIfCronSchedulerDisabled } from "./shared.js";

function optionString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Turn CLI flags into the starter's options. Exported for tests. */
export function resolveBriefingCliOptions(
  opts: Record<string, unknown>,
  systemTimezone: string = Intl.DateTimeFormat().resolvedOptions().timeZone,
) {
  const maxLateRaw = optionString(opts.maxLate);
  const maxLateMs = maxLateRaw ? parseDurationMs(maxLateRaw) : MORNING_BRIEFING_DEFAULT_MAX_LATE_MS;
  if (!maxLateMs) {
    throw new Error("Invalid --max-late; use e.g. 90m, 3h");
  }

  let maxTokens: number | null = MORNING_BRIEFING_DEFAULT_MAX_TOKENS;
  if (opts.budget === false) {
    maxTokens = null;
  } else {
    const raw = optionString(opts.maxTokens);
    if (raw) {
      if (!/^\d+$/.test(raw) || Number(raw) <= 0) {
        throw new Error("--max-tokens must be a positive integer");
      }
      maxTokens = Number(raw);
    }
  }

  const announce = opts.announce === true;
  const channel = optionString(opts.channel);
  const to = optionString(opts.to);
  if (!announce && (channel || to)) {
    throw new Error("--channel/--to only apply with --announce");
  }

  const agent = optionString(opts.agent);
  return buildMorningBriefingJob({
    time: optionString(opts.at) ?? "07:00",
    tz: optionString(opts.tz) ?? systemTimezone,
    weekdaysOnly: opts.weekdays === true,
    name: optionString(opts.name),
    agentId: agent ? sanitizeAgentId(agent) : undefined,
    model: optionString(opts.model),
    maxLateMs,
    maxTokens,
    delivery: announce ? { mode: "announce", channel: channel ?? "last", to } : undefined,
  });
}

export function registerCronBriefingCommand(cron: Command) {
  addGatewayClientOptions(
    cron
      .command("briefing")
      .description(
        "Create the morning-briefing starter: a daily isolated agent run that reads your workspace notes, records what it read, and sends the result nowhere unless --announce. The model call goes to the agent's configured provider (or --model); MEMORY.md and memory search are only reachable when that endpoint's base URL is loopback and the result is not sent",
      )
      .option("--at <HH:MM>", "Local time to run, 24-hour", "07:00")
      .option("--tz <iana>", "Timezone for --at (default: this machine's timezone)")
      .option("--weekdays", "Monday to Friday only", false)
      .option("--name <name>", "Job name", "Morning briefing")
      .option("--agent <id>", "Agent to run the briefing as")
      .option(
        "--model <model>",
        "Model override (provider/model); a provider with a loopback endpoint (e.g. ollama/<model>) is needed for MEMORY.md",
      )
      .option("--max-late <duration>", "Skip a briefing that would start this late (default 3h)")
      .option("--max-tokens <n>", "Token cap per 24h (default 100000)")
      .option("--no-budget", "Create without a token cap")
      .option(
        "--announce",
        "Also send the briefing to a chat (then MEMORY.md and memory search are never reachable)",
        false,
      )
      .option(
        "--channel <channel>",
        `Delivery channel with --announce (${getCronChannelOptions()})`,
      )
      .option("--to <dest>", "Delivery destination with --announce")
      .option("--json", "Output JSON", false)
      .action(async (opts: GatewayRpcOpts & Record<string, unknown>) => {
        try {
          const params = resolveBriefingCliOptions(opts);
          const res = await callGatewayFromCli("cron.add", opts, params);
          defaultRuntime.log(JSON.stringify(res, null, 2));
          await warnIfCronSchedulerDisabled(opts);
        } catch (err) {
          defaultRuntime.error(danger(String(err)));
          defaultRuntime.exit(1);
        }
      }),
  );
}
