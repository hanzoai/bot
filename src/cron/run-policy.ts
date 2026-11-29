import {
  CRON_BUDGET_DEFAULT_WINDOW_MS,
  CRON_ON_TIME_GRACE_MS,
  type CronBudget,
  type CronCatchUp,
  type CronJob,
  type CronRunSource,
  type CronRunStatus,
} from "./types.js";

/** Smallest `maxLateMs` accepted; below the scheduler's own wake cadence it would drop on-time runs. */
export const CRON_MIN_MAX_LATE_MS = CRON_ON_TIME_GRACE_MS;
/** Smallest budget window accepted. */
export const CRON_MIN_BUDGET_WINDOW_MS = 60 * 60_000;
/** Most tool calls kept as a run's sources; the run log is a bounded file. */
export const CRON_MAX_RUN_SOURCES = 50;
/** Longest per-source detail kept. */
export const CRON_MAX_RUN_SOURCE_DETAIL_CHARS = 300;

/**
 * Tools that only read. A call to one of these is a source of the result;
 * a call to anything else (exec, write, edit, message, browser, cron, any
 * plugin tool) is an action, because it may have changed something. Unknown
 * tools are actions: calling a write a "source" would overstate provenance.
 */
export const CRON_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "ls",
  "find",
  "grep",
  "glob",
  "memory_search",
  "memory_get",
  "web_search",
  "web_fetch",
  "sessions_list",
  "sessions_history",
  "session_status",
  "agents_list",
  "image",
  "pdf",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

/** Validate a catch-up policy from a create or patch; throws on anything malformed. */
export function parseCronCatchUp(value: unknown): CronCatchUp {
  if (!isPlainObject(value)) {
    throw new Error('cron catchUp must be an object like { mode: "latest" } or { mode: "skip" }');
  }
  const mode = value.mode;
  if (mode === "skip") {
    if (value.maxLateMs !== undefined) {
      throw new Error('cron catchUp.maxLateMs only applies to mode "latest"');
    }
    return { mode: "skip" };
  }
  if (mode !== "latest") {
    throw new Error('cron catchUp.mode must be "latest" or "skip"');
  }
  if (value.maxLateMs === undefined) {
    return { mode: "latest" };
  }
  if (!isPositiveInteger(value.maxLateMs) || value.maxLateMs < CRON_MIN_MAX_LATE_MS) {
    throw new Error(
      `cron catchUp.maxLateMs must be an integer of at least ${CRON_MIN_MAX_LATE_MS} ms`,
    );
  }
  return { mode: "latest", maxLateMs: value.maxLateMs };
}

/** Validate a budget from a create or patch; throws on anything malformed. */
export function parseCronBudget(value: unknown): CronBudget {
  if (!isPlainObject(value)) {
    throw new Error("cron budget must be an object like { maxTokens: 200000 }");
  }
  if (!isPositiveInteger(value.maxTokens)) {
    throw new Error("cron budget.maxTokens must be a positive integer");
  }
  if (value.windowMs === undefined) {
    return { maxTokens: value.maxTokens };
  }
  if (!isPositiveInteger(value.windowMs) || value.windowMs < CRON_MIN_BUDGET_WINDOW_MS) {
    throw new Error(
      `cron budget.windowMs must be an integer of at least ${CRON_MIN_BUDGET_WINDOW_MS} ms`,
    );
  }
  return { maxTokens: value.maxTokens, windowMs: value.windowMs };
}

/** A budget meters isolated agent-turn runs; nothing else is metered. */
export function assertBudgetSupported(job: Pick<CronJob, "budget" | "sessionTarget" | "payload">) {
  if (!job.budget) {
    return;
  }
  if (job.sessionTarget !== "isolated" || job.payload.kind !== "agentTurn") {
    throw new Error(
      'cron budget requires sessionTarget="isolated" with an agentTurn payload: main-session runs are not metered, so a cap there would never trip',
    );
  }
}

function formatDuration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) {
    return `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours}h` : `${hours}h${rest}m`;
}

function resolveMaxLateMs(catchUp: CronCatchUp | undefined): number | undefined {
  if (!catchUp) {
    return undefined;
  }
  return catchUp.mode === "skip" ? CRON_ON_TIME_GRACE_MS : catchUp.maxLateMs;
}

function resolveBudgetWindowMs(budget: CronBudget): number {
  return budget.windowMs ?? CRON_BUDGET_DEFAULT_WINDOW_MS;
}

/**
 * Tokens used in the window that is current at `nowMs`; 0 once the window
 * has elapsed, because the next run opens a new one.
 */
export function resolveBudgetTokensUsed(job: CronJob, nowMs: number): number {
  const budget = job.budget;
  const windowStart = job.state.budgetWindowStartMs;
  if (!budget || typeof windowStart !== "number" || !Number.isFinite(windowStart)) {
    return 0;
  }
  if (nowMs - windowStart >= resolveBudgetWindowMs(budget)) {
    return 0;
  }
  return Math.max(0, job.state.budgetTokensUsed ?? 0);
}

/**
 * Decide, before a run starts, whether it may start. Returns the reason it
 * may not, or undefined.
 *
 * - `slotAtMs` is the scheduled time the run is for; a forced manual run has
 *   none, so the catch-up policy does not apply to it.
 * - The budget applies to every run, forced or not: an agent can call
 *   `cron.run` itself, so a cap a manual run could step around is not a cap.
 */
export function resolveRunSkipReason(params: {
  job: CronJob;
  nowMs: number;
  slotAtMs?: number;
}): string | undefined {
  const { job, nowMs, slotAtMs } = params;
  if (typeof slotAtMs === "number" && Number.isFinite(slotAtMs)) {
    const maxLateMs = resolveMaxLateMs(job.catchUp);
    const lateMs = nowMs - slotAtMs;
    if (maxLateMs !== undefined && lateMs > maxLateMs) {
      return `missed: the ${new Date(slotAtMs).toISOString()} run would have started ${formatDuration(lateMs)} late; catch-up allows ${formatDuration(maxLateMs)}`;
    }
  }
  const budget = job.budget;
  if (budget) {
    const used = resolveBudgetTokensUsed(job, nowMs);
    if (used >= budget.maxTokens) {
      const windowStart = job.state.budgetWindowStartMs ?? nowMs;
      const reopensAt = new Date(windowStart + resolveBudgetWindowMs(budget)).toISOString();
      const unmetered = job.state.budgetUnmeteredAtMs;
      if (typeof unmetered === "number" && unmetered >= windowStart) {
        return `budget: the run at ${new Date(unmetered).toISOString()} reported no usage, so the whole cap of ${budget.maxTokens} tokens was charged for it; the next window opens at ${reopensAt}`;
      }
      return `budget: ${used} of ${budget.maxTokens} tokens used in this window; the next window opens at ${reopensAt}`;
    }
  }
  return undefined;
}

/**
 * What a run is charged: the input and output tokens of every model call it
 * made, from the agent runtime's own accumulator (EmbeddedRunUsageTotals),
 * summed over fallback models. Cache reads and writes are not counted.
 */
export function meterRunTokens(usage: { input?: number; output?: number } | undefined): number {
  if (!usage) {
    return 0;
  }
  const input = typeof usage.input === "number" && Number.isFinite(usage.input) ? usage.input : 0;
  const output =
    typeof usage.output === "number" && Number.isFinite(usage.output) ? usage.output : 0;
  return Math.max(0, input) + Math.max(0, output);
}

/**
 * Charge a finished run to the job's budget window.
 *
 * `meteredTokens` is what the run was observed to spend. A run that was not
 * skipped but has no observed spend is charged the whole cap: either its
 * provider reports no usage, or it was cut off before reporting, and in both
 * cases the real spend is unknown. Fail closed. Returns `unmetered: true`
 * when that happened, so the caller can log it.
 */
export function recordBudgetUsage(
  job: CronJob,
  params: { startedAt: number; status: CronRunStatus; meteredTokens?: number },
): { unmetered: boolean } {
  const budget = job.budget;
  if (!budget || params.status === "skipped") {
    return { unmetered: false };
  }
  const windowStart = job.state.budgetWindowStartMs;
  if (
    typeof windowStart !== "number" ||
    !Number.isFinite(windowStart) ||
    params.startedAt - windowStart >= resolveBudgetWindowMs(budget)
  ) {
    job.state.budgetWindowStartMs = params.startedAt;
    job.state.budgetTokensUsed = 0;
    job.state.budgetUnmeteredAtMs = undefined;
  }
  const metered =
    typeof params.meteredTokens === "number" && Number.isFinite(params.meteredTokens)
      ? Math.max(0, params.meteredTokens)
      : 0;
  if (metered === 0) {
    job.state.budgetTokensUsed = Math.max(job.state.budgetTokensUsed ?? 0, budget.maxTokens);
    job.state.budgetUnmeteredAtMs = params.startedAt;
    return { unmetered: true };
  }
  job.state.budgetTokensUsed = (job.state.budgetTokensUsed ?? 0) + metered;
  return { unmetered: false };
}

/**
 * Turn the agent runtime's tool-call records into a run's `sources` (calls
 * to read-only tools) and `actions` (every other call): keep order, drop
 * exact repeats (the same file read twice is one source), bound the size.
 */
export function buildCronRunToolCalls(
  toolMetas: ReadonlyArray<{ toolName?: string; meta?: string }> | undefined,
): { sources?: CronRunSource[]; actions?: CronRunSource[] } {
  if (!toolMetas || toolMetas.length === 0) {
    return {};
  }
  const seen = new Set<string>();
  const sources: CronRunSource[] = [];
  const actions: CronRunSource[] = [];
  for (const entry of toolMetas) {
    const tool = typeof entry.toolName === "string" ? entry.toolName.trim() : "";
    if (!tool) {
      continue;
    }
    const rawDetail = typeof entry.meta === "string" ? entry.meta.trim() : "";
    const detail = rawDetail ? rawDetail.slice(0, CRON_MAX_RUN_SOURCE_DETAIL_CHARS) : undefined;
    const key = `${tool}\u0000${detail ?? ""}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const bucket = CRON_READ_ONLY_TOOLS.has(tool) ? sources : actions;
    if (bucket.length < CRON_MAX_RUN_SOURCES) {
      bucket.push(detail ? { tool, detail } : { tool });
    }
  }
  return {
    ...(sources.length > 0 ? { sources } : {}),
    ...(actions.length > 0 ? { actions } : {}),
  };
}
