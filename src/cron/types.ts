import type { ChannelId } from "../channels/plugins/types.js";
import type { CronJobBase } from "./types-shared.js";

export type CronSchedule =
  | { kind: "at"; at: string }
  | { kind: "every"; everyMs: number; anchorMs?: number }
  | {
      kind: "cron";
      expr: string;
      tz?: string;
      /** Optional deterministic stagger window in milliseconds (0 keeps exact schedule). */
      staggerMs?: number;
    };

export type CronSessionTarget = "main" | "isolated";
export type CronWakeMode = "next-heartbeat" | "now";

export type CronMessageChannel = ChannelId | "last";

export type CronDeliveryMode = "none" | "announce" | "webhook";

export type CronDelivery = {
  mode: CronDeliveryMode;
  channel?: CronMessageChannel;
  to?: string;
  /** Explicit channel account id for multi-account setups (e.g. multiple Telegram bots). */
  accountId?: string;
  bestEffort?: boolean;
  /** Separate destination for failure notifications. */
  failureDestination?: CronFailureDestination;
};

export type CronFailureDestination = {
  channel?: CronMessageChannel;
  to?: string;
  accountId?: string;
  mode?: "announce" | "webhook";
};

export type CronDeliveryPatch = Partial<CronDelivery>;

export type CronRunStatus = "ok" | "error" | "skipped";
export type CronDeliveryStatus = "delivered" | "not-delivered" | "unknown" | "not-requested";

export type CronUsageSummary = {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
};

export type CronRunTelemetry = {
  model?: string;
  provider?: string;
  usage?: CronUsageSummary;
};

export type CronRunOutcome = {
  status: CronRunStatus;
  error?: string;
  /** Optional classifier for execution errors to guide fallback behavior. */
  errorKind?: "delivery-target";
  summary?: string;
  sessionId?: string;
  sessionKey?: string;
  /** Read-only tool calls the run made, in order; see {@link CronRunSource}. */
  sources?: CronRunSource[];
  /** Every other tool call the run made, in order. */
  actions?: CronRunSource[];
  /**
   * Fallback models the run refused, each as "provider/model: reason". A
   * `memoryScope: "local-only"` run whose earlier model had long-term memory
   * refuses any later model whose endpoint is not loopback.
   */
  refusedFallbacks?: string[];
};

export type CronFailureAlert = {
  after?: number;
  channel?: CronMessageChannel;
  to?: string;
  cooldownMs?: number;
  /** Delivery mode: announce (via messaging channels) or webhook (HTTP POST). */
  mode?: "announce" | "webhook";
  /** Account ID for multi-account channel configurations. */
  accountId?: string;
};

/**
 * What a job does about a slot it missed because the device was asleep, the
 * gateway was stopped, or the scheduler was busy.
 *
 * - `latest` (the default): run once for the most recent missed slot, however
 *   many slots were missed. With `maxLateMs`, a slot older than that is
 *   recorded as skipped instead of run.
 * - `skip`: run only on time. A slot more than {@link CRON_ON_TIME_GRACE_MS}
 *   late is recorded as skipped.
 *
 * Every skipped slot is still written to the run log with its reason, so a
 * missed briefing is visible rather than silently absent.
 */
export type CronCatchUp = { mode: "latest"; maxLateMs?: number } | { mode: "skip" };

/**
 * How late a slot may start and still count as on time. The scheduler wakes
 * at least once a minute, so a slot can start up to a minute late with nothing
 * wrong; two minutes keeps `skip` from dropping those.
 */
export const CRON_ON_TIME_GRACE_MS = 2 * 60_000;

/**
 * A token cap per rolling window. A run is charged the input and output
 * tokens of every model call it made (tool loops, retries, fallback models),
 * including a run that errored or timed out after spending. Before a run
 * starts, the window's charge is compared with `maxTokens`; at or over the cap
 * the run is skipped and the reason logged. The cap gates the START of a run:
 * the run that crosses the cap finishes.
 *
 * It fails closed: a run whose usage could not be observed is charged the
 * whole cap, and a job with a budget refuses to run on a CLI-backed provider,
 * which reports no usage. Only isolated agent-turn runs are metered, so a
 * budget is only accepted on those. The counters are server-owned: no
 * `cron.update` can write them.
 */
export type CronBudget = {
  maxTokens: number;
  /** Window length; defaults to {@link CRON_BUDGET_DEFAULT_WINDOW_MS}. */
  windowMs?: number;
};

export const CRON_BUDGET_DEFAULT_WINDOW_MS = 24 * 60 * 60_000;

/**
 * One tool call the run made, as the agent runtime recorded it: the tool name
 * and the runtime's own one-line description of its arguments (a file path, a
 * URL, a query). It is measured from the tool calls, not taken from what the
 * model wrote. Calls to read-only tools are a run's `sources` (what the result
 * was built from); every other call is one of its `actions`.
 */
export type CronRunSource = {
  tool: string;
  detail?: string;
};

/**
 * Agent-turn payload field: long-term memory only while the result is not
 * delivered and the endpoint the model transport connects to is loopback
 * (not always `model.baseUrl`; see model-transport.ts). It limits what
 * reaches the model endpoint; it does not stop egress: a run that is granted
 * memory keeps web_fetch, exec and its other tools. Loopback is a check on the
 * endpoint, not on where the model is hosted (a local proxy to a hosted model
 * passes it).
 */
export type CronMemoryScope = "local-only";

export type CronPayload = { kind: "systemEvent"; text: string } | CronAgentTurnPayload;

export type CronPayloadPatch = { kind: "systemEvent"; text?: string } | CronAgentTurnPayloadPatch;

type CronAgentTurnPayloadFields = {
  message: string;
  /** Optional model override (provider/model or alias). */
  model?: string;
  /** Optional per-job fallback models; overrides agent/global fallbacks when defined. */
  fallbacks?: string[];
  thinking?: string;
  timeoutSeconds?: number;
  allowUnsafeExternalContent?: boolean;
  /** If true, run with lightweight bootstrap context. */
  lightContext?: boolean;
  /**
   * `local-only`: the run may reach long-term memory (MEMORY.md, memory
   * search) only when its result is not delivered anywhere AND the endpoint
   * its model transport connects to is loopback. Otherwise it gets one
   * tool, a workspace-only `read` that refuses MEMORY.md. Once one model in
   * the run had memory, a fallback model whose endpoint is not loopback is
   * refused (they share a transcript). Enforced in the agent runtime, not by
   * the prompt. CLI-backed providers cannot be restricted, so the run refuses
   * them. See {@link CronMemoryScope} for what it does not cover.
   */
  memoryScope?: CronMemoryScope;
  deliver?: boolean;
  channel?: CronMessageChannel;
  to?: string;
  bestEffortDeliver?: boolean;
};

type CronAgentTurnPayload = {
  kind: "agentTurn";
} & CronAgentTurnPayloadFields;

type CronAgentTurnPayloadPatch = {
  kind: "agentTurn";
} & Partial<Omit<CronAgentTurnPayloadFields, "memoryScope">> & {
    /** `null` removes the scope (owner-only; the agent's cron tool refuses it). */
    memoryScope?: CronMemoryScope | null;
  };

export type CronJobState = {
  nextRunAtMs?: number;
  runningAtMs?: number;
  lastRunAtMs?: number;
  /** Preferred execution outcome field. */
  lastRunStatus?: CronRunStatus;
  /** Back-compat alias for lastRunStatus. */
  lastStatus?: "ok" | "error" | "skipped";
  lastError?: string;
  lastDurationMs?: number;
  /** Number of consecutive execution errors (reset on success). Used for backoff. */
  consecutiveErrors?: number;
  /** Last failure alert timestamp (ms since epoch) for cooldown gating. */
  lastFailureAlertAtMs?: number;
  /** Number of consecutive schedule computation errors. Auto-disables job after threshold. */
  scheduleErrorCount?: number;
  /** Explicit delivery outcome, separate from execution outcome. */
  lastDeliveryStatus?: CronDeliveryStatus;
  /** Delivery-specific error text when available. */
  lastDeliveryError?: string;
  /** Whether the last run's output was delivered to the target channel. */
  lastDelivered?: boolean;
  /**
   * The scheduled slot the last scheduled run (or skip) answered. A slot at or
   * before this is never run again, which is what keeps a clock that steps
   * backwards (NTP correcting a laptop's clock on wake) from firing it twice.
   */
  lastSlotAtMs?: number;
  /**
   * When the job was last re-enabled. Slots that fell while it was paused are
   * not missed runs, so restart catch-up never replays one older than this.
   */
  resumedAtMs?: number;
  /** Start of the current budget window (see {@link CronBudget}). */
  budgetWindowStartMs?: number;
  /** Tokens charged to the current budget window. */
  budgetTokensUsed?: number;
  /**
   * Set when a run's usage could not be observed and the whole cap was
   * charged for it (fail closed), so the refusal can say why.
   */
  budgetUnmeteredAtMs?: number;
};

/**
 * State fields only the scheduler writes. They decide whether a run may start
 * (the budget counters) and which slots count as answered (dedup, the pause
 * floor), so no `cron.update`, from any client or an agent's cron tool, may
 * set them.
 */
export const CRON_SERVER_OWNED_STATE_KEYS = [
  "lastSlotAtMs",
  "resumedAtMs",
  "budgetWindowStartMs",
  "budgetTokensUsed",
  "budgetUnmeteredAtMs",
] as const satisfies ReadonlyArray<keyof CronJobState>;

export type CronJob = CronJobBase<
  CronSchedule,
  CronSessionTarget,
  CronWakeMode,
  CronPayload,
  CronDelivery,
  CronFailureAlert | false
> & {
  catchUp?: CronCatchUp;
  budget?: CronBudget;
  state: CronJobState;
};

export type CronStoreFile = {
  version: 1;
  jobs: CronJob[];
};

export type CronJobCreate = Omit<CronJob, "id" | "createdAtMs" | "updatedAtMs" | "state"> & {
  state?: Partial<CronJobState>;
};

export type CronJobPatch = Partial<
  Omit<CronJob, "id" | "createdAtMs" | "state" | "payload" | "catchUp" | "budget">
> & {
  /** `null` removes the policy (back to the default, `latest`). */
  catchUp?: CronCatchUp | null;
  /** `null` removes the cap. */
  budget?: CronBudget | null;
  payload?: CronPayloadPatch;
  delivery?: CronDeliveryPatch;
  /** Server-owned fields ({@link CRON_SERVER_OWNED_STATE_KEYS}) are not patchable. */
  state?: Partial<Omit<CronJobState, (typeof CRON_SERVER_OWNED_STATE_KEYS)[number]>>;
};
