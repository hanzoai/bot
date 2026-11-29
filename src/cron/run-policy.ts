import {
  CRON_BUDGET_DEFAULT_WINDOW_MS,
  CRON_ON_TIME_GRACE_MS,
  type CronBudget,
  type CronCatchUp,
  type CronJob,
  type CronRunSource,
  type CronUsageSummary,
} from "./types.js";

/** Smallest `maxLateMs` accepted; below the scheduler's own wake cadence it would drop on-time runs. */
export const CRON_MIN_MAX_LATE_MS = CRON_ON_TIME_GRACE_MS;
/** Smallest budget window accepted. */
export const CRON_MIN_BUDGET_WINDOW_MS = 60 * 60_000;
/** Most tool calls kept as a run's sources; the run log is a bounded file. */
export const CRON_MAX_RUN_SOURCES = 50;
/** Longest per-source detail kept. */
export const CRON_MAX_RUN_SOURCE_DETAIL_CHARS = 300;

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

/** A budget counts reported usage, and only isolated agent turns report any. */
export function assertBudgetSupported(job: Pick<CronJob, "budget" | "sessionTarget" | "payload">) {
  if (!job.budget) {
    return;
  }
  if (job.sessionTarget !== "isolated" || job.payload.kind !== "agentTurn") {
    throw new Error(
      'cron budget requires sessionTarget="isolated" with an agentTurn payload: main-session runs report no token usage, so a cap there would never trip',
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
      return `budget: ${used} of ${budget.maxTokens} tokens used in this window; the next window opens at ${reopensAt}`;
    }
  }
  return undefined;
}

function resolveReportedTokens(usage: CronUsageSummary | undefined): number {
  if (!usage) {
    return 0;
  }
  const total = usage.total_tokens;
  if (typeof total === "number" && Number.isFinite(total) && total > 0) {
    return total;
  }
  const input = typeof usage.input_tokens === "number" ? usage.input_tokens : 0;
  const output = typeof usage.output_tokens === "number" ? usage.output_tokens : 0;
  const sum = input + output;
  return Number.isFinite(sum) && sum > 0 ? sum : 0;
}

/** Add a finished run's reported tokens to the job's budget window. */
export function recordBudgetUsage(
  job: CronJob,
  params: { startedAt: number; usage?: CronUsageSummary },
) {
  const budget = job.budget;
  if (!budget) {
    return;
  }
  const windowStart = job.state.budgetWindowStartMs;
  if (
    typeof windowStart !== "number" ||
    !Number.isFinite(windowStart) ||
    params.startedAt - windowStart >= resolveBudgetWindowMs(budget)
  ) {
    job.state.budgetWindowStartMs = params.startedAt;
    job.state.budgetTokensUsed = 0;
  }
  job.state.budgetTokensUsed =
    (job.state.budgetTokensUsed ?? 0) + resolveReportedTokens(params.usage);
}

/**
 * Turn the agent runtime's tool-call records into run sources: keep order,
 * drop exact repeats (the same file read twice is one source), bound the size.
 */
export function buildCronRunSources(
  toolMetas: ReadonlyArray<{ toolName?: string; meta?: string }> | undefined,
): CronRunSource[] | undefined {
  if (!toolMetas || toolMetas.length === 0) {
    return undefined;
  }
  const seen = new Set<string>();
  const sources: CronRunSource[] = [];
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
    sources.push(detail ? { tool, detail } : { tool });
    if (sources.length >= CRON_MAX_RUN_SOURCES) {
      break;
    }
  }
  return sources.length > 0 ? sources : undefined;
}
