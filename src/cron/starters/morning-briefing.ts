import type { CronDelivery, CronJobCreate } from "../types.js";

/**
 * The morning-briefing starter: an ordinary cron job, built here so the CLI,
 * the gateway and any client create the same thing. Nothing about it is a
 * second scheduler: it is a `cron.add` payload that runs through the same
 * timer, store, run log and catch-up policy as every other job.
 *
 * It needs no account. The result is built from the agent workspace's own
 * files and, where allowed, long-term memory; email or calendar only appear
 * if the agent already has a tool for them.
 *
 * Where the model call goes is the agent's configured provider, or `model`.
 * The starter does not pick one and does not claim the run is local. What it
 * does guarantee, in code, is `memoryScope: "local-only"`: long-term memory
 * (MEMORY.md, memory search) is reachable only when the model endpoint is on
 * this machine and the result is not delivered anywhere.
 */
export const MORNING_BRIEFING_STARTER_ID = "morning-briefing";

/** A briefing that starts more than this late is stale; it is skipped and logged. */
export const MORNING_BRIEFING_DEFAULT_MAX_LATE_MS = 3 * 60 * 60_000;
/** Default token cap per 24 hours: several briefings' worth, far below a runaway loop. */
export const MORNING_BRIEFING_DEFAULT_MAX_TOKENS = 100_000;

export type MorningBriefingOptions = {
  /** Local wall-clock time, "HH:MM" (24h). */
  time: string;
  /** IANA timezone the time is in. */
  tz: string;
  /** Monday to Friday only. */
  weekdaysOnly?: boolean;
  name?: string;
  agentId?: string;
  /**
   * Model override (provider/model). Name a provider whose endpoint is on this
   * machine (for example `ollama/<model>`) for long-term memory to be used.
   */
  model?: string;
  maxLateMs?: number;
  /** Token cap per 24h; `null` creates the job without a cap. */
  maxTokens?: number | null;
  /**
   * Where the result is sent besides the run log and the job's own session.
   * Absent means it is not sent anywhere.
   */
  delivery?: Omit<CronDelivery, "mode"> & { mode: "announce" };
};

const TIME_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;

export function parseBriefingTime(time: string): { hour: number; minute: number } {
  const match = TIME_RE.exec(time.trim());
  if (!match) {
    throw new Error(`briefing time must be HH:MM in 24-hour time, got "${time}"`);
  }
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

export function assertValidTimezone(tz: string): string {
  const trimmed = tz.trim();
  if (!trimmed) {
    throw new Error("briefing timezone is required (an IANA name such as America/New_York)");
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
  } catch {
    throw new Error(`unknown timezone "${trimmed}" (expected an IANA name such as Europe/London)`);
  }
  return trimmed;
}

/**
 * The briefing's instructions. They say what to try; what the run can
 * actually reach is decided by the agent runtime's memory gate, so the text
 * tells the agent how to report a refusal rather than promising access.
 */
export function buildMorningBriefingMessage(params: { delivered: boolean }): string {
  const sources = [
    "- `memory/YYYY-MM-DD.md` for today and yesterday (daily notes)",
    "- `USER.md` (who you are briefing) and `HEARTBEAT.md` (standing checks)",
    ...(params.delivered
      ? []
      : [
          "- `MEMORY.md` and `memory_search` for open loops, deadlines and follow-ups.",
          "  These are only available when this run's model is on this machine; if they",
          "  are refused or missing, say so in one line and continue without them",
        ]),
    "- any email or calendar tool you already have; if you have none, skip that section",
  ];
  return [
    "Write my morning briefing.",
    "",
    "Read only what is listed here:",
    ...sources,
    "",
    "Then write, in this order and only with what you found:",
    "1. Today: dated commitments and deadlines.",
    "2. Open loops: things waiting on me, oldest first.",
    "3. Follow-ups worth doing today, each with the note it came from.",
    "",
    "Rules:",
    "- Cite the file or tool result each item came from, in brackets after it.",
    "- If a source was missing, empty or refused, say so in one line. Never fill a",
    "  gap with guesses or example items.",
    "- Do not send, post, reply, schedule or edit anything outside the workspace.",
    "  This run only reads and writes the briefing.",
  ].join("\n");
}

export function buildMorningBriefingJob(options: MorningBriefingOptions): CronJobCreate {
  const { hour, minute } = parseBriefingTime(options.time);
  const tz = assertValidTimezone(options.tz);
  const maxTokens =
    options.maxTokens === null
      ? undefined
      : (options.maxTokens ?? MORNING_BRIEFING_DEFAULT_MAX_TOKENS);
  return {
    name: options.name?.trim() || "Morning briefing",
    description: `${MORNING_BRIEFING_STARTER_ID} starter: ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")} ${tz}${options.weekdaysOnly ? " on weekdays" : " daily"}`,
    enabled: true,
    ...(options.agentId ? { agentId: options.agentId } : {}),
    // staggerMs 0: the user asked for 07:00, not "some time before 07:05".
    schedule: {
      kind: "cron",
      expr: `${minute} ${hour} * * ${options.weekdaysOnly ? "1-5" : "*"}`,
      tz,
      staggerMs: 0,
    },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: {
      kind: "agentTurn",
      message: buildMorningBriefingMessage({ delivered: options.delivery !== undefined }),
      memoryScope: "local-only",
      ...(options.model ? { model: options.model } : {}),
    },
    delivery: options.delivery ?? { mode: "none" },
    catchUp: {
      mode: "latest",
      maxLateMs: options.maxLateMs ?? MORNING_BRIEFING_DEFAULT_MAX_LATE_MS,
    },
    ...(maxTokens !== undefined ? { budget: { maxTokens } } : {}),
  };
}
