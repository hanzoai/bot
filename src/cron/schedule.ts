import { Cron } from "croner";
import { parseAbsoluteTimeMs } from "./parse.js";
import type { CronSchedule } from "./types.js";

const CRON_EVAL_CACHE_MAX = 512;
const cronEvalCache = new Map<string, Cron>();

function isUsableTimezone(zone: string | undefined): zone is string {
  if (!zone) {
    return false;
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/**
 * The zone a cron expression is evaluated in: its own `tz`, else the gateway
 * host's zone. `cron.status` reports the fallback so clients can show it.
 *
 * An unusable host TZ (an unknown name, or empty) leaves the process clock on
 * UTC, yet Node resolves it to `undefined` or `"Etc/Unknown"`, and croner
 * throws on the latter for every tz-less routine. Both fall back to "UTC",
 * the zone the host is actually running in.
 */
export function resolveCronTimezone(tz?: string): string {
  const trimmed = typeof tz === "string" ? tz.trim() : "";
  if (trimmed) {
    return trimmed;
  }
  const host = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return isUsableTimezone(host) ? host : "UTC";
}

function resolveCachedCron(expr: string, timezone: string): Cron {
  const key = `${timezone}\u0000${expr}`;
  const cached = cronEvalCache.get(key);
  if (cached) {
    return cached;
  }
  if (cronEvalCache.size >= CRON_EVAL_CACHE_MAX) {
    const oldest = cronEvalCache.keys().next().value;
    if (oldest) {
      cronEvalCache.delete(oldest);
    }
  }
  const next = new Cron(expr, { timezone, catch: false });
  cronEvalCache.set(key, next);
  return next;
}

export function coerceFiniteScheduleNumber(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return undefined;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

export function computeNextRunAtMs(schedule: CronSchedule, nowMs: number): number | undefined {
  if (schedule.kind === "at") {
    // Handle both canonical `at` (string) and legacy `atMs` (number) fields.
    // The store migration should convert atMs→at, but be defensive in case
    // the migration hasn't run yet or was bypassed.
    const sched = schedule as { at?: string; atMs?: number | string };
    const atMs =
      typeof sched.atMs === "number" && Number.isFinite(sched.atMs) && sched.atMs > 0
        ? sched.atMs
        : typeof sched.atMs === "string"
          ? parseAbsoluteTimeMs(sched.atMs)
          : typeof sched.at === "string"
            ? parseAbsoluteTimeMs(sched.at)
            : null;
    if (atMs === null) {
      return undefined;
    }
    return atMs > nowMs ? atMs : undefined;
  }

  if (schedule.kind === "every") {
    const everyMsRaw = coerceFiniteScheduleNumber(schedule.everyMs);
    if (everyMsRaw === undefined) {
      return undefined;
    }
    const everyMs = Math.max(1, Math.floor(everyMsRaw));
    const anchorRaw = coerceFiniteScheduleNumber(schedule.anchorMs);
    const anchor = Math.max(0, Math.floor(anchorRaw ?? nowMs));
    if (nowMs < anchor) {
      return anchor;
    }
    const elapsed = nowMs - anchor;
    const steps = Math.max(1, Math.floor((elapsed + everyMs - 1) / everyMs));
    return anchor + steps * everyMs;
  }

  const cronSchedule = schedule as { expr?: unknown; cron?: unknown };
  const exprSource = typeof cronSchedule.expr === "string" ? cronSchedule.expr : cronSchedule.cron;
  if (typeof exprSource !== "string") {
    throw new Error("invalid cron schedule: expr is required");
  }
  const expr = exprSource.trim();
  if (!expr) {
    return undefined;
  }
  const cron = resolveCachedCron(expr, resolveCronTimezone(schedule.tz));
  let next = cron.nextRun(new Date(nowMs));
  if (!next) {
    return undefined;
  }
  let nextMs = next.getTime();
  if (!Number.isFinite(nextMs)) {
    return undefined;
  }

  // Workaround for croner year-rollback bug: some timezone/date combinations
  // (e.g. Asia/Shanghai) cause nextRun to return a timestamp in a past year.
  // Retry from a later reference point when the returned time is not in the
  // future.
  if (nextMs <= nowMs) {
    const nextSecondMs = Math.floor(nowMs / 1000) * 1000 + 1000;
    const retry = cron.nextRun(new Date(nextSecondMs));
    if (retry) {
      const retryMs = retry.getTime();
      if (Number.isFinite(retryMs) && retryMs > nowMs) {
        return retryMs;
      }
    }
    // Still in the past — try from start of tomorrow (UTC) as a broader reset.
    const tomorrowMs = new Date(nowMs).setUTCHours(24, 0, 0, 0);
    const retry2 = cron.nextRun(new Date(tomorrowMs));
    if (retry2) {
      const retry2Ms = retry2.getTime();
      if (Number.isFinite(retry2Ms) && retry2Ms > nowMs) {
        return retry2Ms;
      }
    }
    return undefined;
  }

  return nextMs;
}

export function computePreviousRunAtMs(schedule: CronSchedule, nowMs: number): number | undefined {
  if (schedule.kind !== "cron") {
    return undefined;
  }
  const cronSchedule = schedule as { expr?: unknown; cron?: unknown };
  const exprSource = typeof cronSchedule.expr === "string" ? cronSchedule.expr : cronSchedule.cron;
  if (typeof exprSource !== "string") {
    throw new Error("invalid cron schedule: expr is required");
  }
  const expr = exprSource.trim();
  if (!expr) {
    return undefined;
  }
  // The previous slot is derived from forward scheduling rather than croner's
  // previousRuns(): previousRuns() is wrong around DST transitions in every
  // zone measured (New York, London, Sydney). After a fall-back it returns the
  // day-before slot, and after a spring-forward it returns nothing. Restart
  // catch-up compares this value with the last run, so a wrong answer drops a
  // missed run. Defining "previous" as the latest slot the forward schedule
  // would have fired before `nowMs` also means the two can never disagree
  // about which wall-clock times exist (a repeated fall-back hour fires once).
  const normalized: CronSchedule = { ...schedule, expr };

  // Fast path: croner's answer is right away from DST days, so use it as a
  // hint and accept it only when forward scheduling confirms it. A slot the
  // forward schedule fires, whose own next slot is at or after `nowMs`, is by
  // construction the latest slot before `nowMs`. Two forward lookups instead
  // of a search; anything that fails the check falls through to the search.
  let hint: number | undefined;
  try {
    hint = resolveCachedCron(expr, resolveCronTimezone(schedule.tz))
      .previousRuns(1, new Date(nowMs))
      ?.at(0)
      ?.getTime();
  } catch {
    // Only a hint; the search below does not need it.
    hint = undefined;
  }
  if (typeof hint === "number" && Number.isFinite(hint) && hint < nowMs) {
    const isForwardSlot = computeNextRunAtMs(normalized, hint - 1) === hint;
    const after = computeNextRunAtMs(normalized, hint);
    if (isForwardSlot && (after === undefined || after >= nowMs)) {
      return hint;
    }
  }

  for (
    let lookbackMs = PREVIOUS_RUN_LOOKBACK_START_MS;
    lookbackMs <= PREVIOUS_RUN_LOOKBACK_MAX_MS;
    lookbackMs *= 2
  ) {
    let cursorMs = nowMs - lookbackMs - 1;
    let previousMs: number | undefined;
    for (let step = 0; step < PREVIOUS_RUN_MAX_STEPS; step += 1) {
      const next = computeNextRunAtMs(normalized, cursorMs);
      if (next === undefined || next >= nowMs || next <= cursorMs) {
        break;
      }
      previousMs = next;
      cursorMs = next;
    }
    if (previousMs !== undefined) {
      return previousMs;
    }
  }
  return undefined;
}

/** First look-back window for previous-run lookup; doubled until a slot is found. */
const PREVIOUS_RUN_LOOKBACK_START_MS = 1_000;
/**
 * Longest look-back: Feb 29 schedules can go eight years without a slot
 * (2096 -> 2104), so the search covers nine years before giving up.
 */
const PREVIOUS_RUN_LOOKBACK_MAX_MS = 9 * 366 * 24 * 60 * 60 * 1000;
/**
 * Upper bound on forward steps inside one look-back window. Doubling stops at
 * the first window that holds any slot, so for every schedule this repo runs
 * the window holds a handful of slots; the bound only stops a pathological
 * every-second expression from spinning.
 */
const PREVIOUS_RUN_MAX_STEPS = 100_000;

export function clearCronScheduleCacheForTest(): void {
  cronEvalCache.clear();
}

export function getCronScheduleCacheSizeForTest(): number {
  return cronEvalCache.size;
}
