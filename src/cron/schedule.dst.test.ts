import { beforeEach, describe, expect, it } from "vitest";
import {
  clearCronScheduleCacheForTest,
  computeNextRunAtMs,
  computePreviousRunAtMs,
} from "./schedule.js";

// 2026 transitions used below:
//   America/New_York  spring forward 2026-03-08 02:00 EST -> 03:00 EDT (07:00Z)
//                     fall back      2026-11-01 02:00 EDT -> 01:00 EST (06:00Z)
//   Europe/London     spring forward 2026-03-29 01:00 GMT -> 02:00 BST (01:00Z)
//                     fall back      2026-10-25 02:00 BST -> 01:00 GMT (01:00Z)
//   Australia/Sydney  fall back      2026-04-05 03:00 AEDT -> 02:00 AEST (16:00Z on 04-04)

const at = (iso: string) => Date.parse(iso);

function nextSlots(expr: string, tz: string, fromIso: string, count: number): string[] {
  const out: string[] = [];
  let cursor = at(fromIso);
  for (let i = 0; i < count; i += 1) {
    const next = computeNextRunAtMs({ kind: "cron", expr, tz }, cursor);
    if (next === undefined) {
      break;
    }
    out.push(new Date(next).toISOString());
    cursor = next;
  }
  return out;
}

describe("cron schedule across DST transitions", () => {
  beforeEach(() => {
    clearCronScheduleCacheForTest();
  });

  describe("next run", () => {
    it("keeps a 07:00 briefing at 07:00 local through spring forward", () => {
      expect(nextSlots("0 7 * * *", "America/New_York", "2026-03-07T00:00:00Z", 3)).toEqual([
        "2026-03-07T12:00:00.000Z", // 07:00 EST
        "2026-03-08T11:00:00.000Z", // 07:00 EDT
        "2026-03-09T11:00:00.000Z",
      ]);
    });

    it("keeps a 07:00 briefing at 07:00 local through fall back", () => {
      expect(nextSlots("0 7 * * *", "America/New_York", "2026-10-31T00:00:00Z", 3)).toEqual([
        "2026-10-31T11:00:00.000Z", // 07:00 EDT
        "2026-11-01T12:00:00.000Z", // 07:00 EST
        "2026-11-02T12:00:00.000Z",
      ]);
    });

    it("runs a slot that does not exist on spring-forward day once, an hour late", () => {
      // 02:30 does not exist on 2026-03-08 in New York; it runs at 03:30 EDT.
      expect(nextSlots("30 2 * * *", "America/New_York", "2026-03-07T12:00:00Z", 2)).toEqual([
        "2026-03-08T07:30:00.000Z",
        "2026-03-09T06:30:00.000Z",
      ]);
    });

    it("runs a slot that occurs twice on fall-back day exactly once", () => {
      // 01:30 happens at 05:30Z (EDT) and again at 06:30Z (EST) on 2026-11-01.
      expect(nextSlots("30 1 * * *", "America/New_York", "2026-10-31T12:00:00Z", 2)).toEqual([
        "2026-11-01T05:30:00.000Z",
        "2026-11-02T06:30:00.000Z",
      ]);
    });
  });

  describe("previous run", () => {
    it("finds the fall-back day's slot after the clocks go back (New York)", () => {
      // 06:01Z is 01:01 EST, after the 01:30 EDT slot at 05:30Z.
      expect(
        computePreviousRunAtMs(
          { kind: "cron", expr: "30 1 * * *", tz: "America/New_York" },
          at("2026-11-01T06:01:00Z"),
        ),
      ).toBe(at("2026-11-01T05:30:00Z"));
    });

    it("finds the latest quarter-hour slot across the repeated hour (New York)", () => {
      // Forward scheduling runs each wall-clock time once, so the repeated
      // 01:00-01:59 EST hour (06:00Z-06:59Z) has no slots of its own: the
      // last slot before 06:08Z is 01:45 EDT. Previous-run lookup must agree,
      // or restart catch-up would see a slot the timer never fires.
      expect(
        computePreviousRunAtMs(
          { kind: "cron", expr: "*/15 * * * *", tz: "America/New_York" },
          at("2026-11-01T06:08:00Z"),
        ),
      ).toBe(at("2026-11-01T05:45:00Z"));
    });

    it("finds yesterday's slot when today's slot was skipped by spring forward (New York)", () => {
      // 02:30 does not exist on 2026-03-08; just after the jump the last
      // slot that actually ran is 2026-03-07 02:30 EST.
      expect(
        computePreviousRunAtMs(
          { kind: "cron", expr: "30 2 * * *", tz: "America/New_York" },
          at("2026-03-08T07:04:00Z"),
        ),
      ).toBe(at("2026-03-07T07:30:00Z"));
    });

    it("finds the top-of-hour slot at the spring-forward instant (London)", () => {
      expect(
        computePreviousRunAtMs(
          { kind: "cron", expr: "0 * * * *", tz: "Europe/London" },
          at("2026-03-29T01:00:00Z"),
        ),
      ).toBe(at("2026-03-29T00:00:00Z"));
    });

    it("finds the top-of-hour slot at the fall-back instant (London)", () => {
      expect(
        computePreviousRunAtMs(
          { kind: "cron", expr: "0 * * * *", tz: "Europe/London" },
          at("2026-10-25T01:00:00Z"),
        ),
      ).toBe(at("2026-10-25T00:00:00Z"));
    });

    it("finds the fall-back day's slot after the clocks go back (Sydney)", () => {
      expect(
        computePreviousRunAtMs(
          { kind: "cron", expr: "30 2 * * *", tz: "Australia/Sydney" },
          at("2026-04-04T16:01:00Z"),
        ),
      ).toBe(at("2026-04-04T15:30:00Z"));
    });

    it("agrees with forward iteration every 31 minutes across both 2026 New York transitions", () => {
      // 31 minutes is coprime with every expression's period, so the samples
      // land on every minute offset across the three days around each change.
      const mismatches: string[] = [];
      for (const expr of ["0 7 * * *", "30 1 * * *", "30 2 * * *", "*/15 * * * *"]) {
        for (const transition of ["2026-03-08T07:00:00Z", "2026-11-01T06:00:00Z"]) {
          const schedule = { kind: "cron" as const, expr, tz: "America/New_York" };
          const from = at(transition) - 1.5 * 86_400_000;
          const to = at(transition) + 1.5 * 86_400_000;
          const slots: number[] = [];
          let cursor = from - 2 * 86_400_000;
          while (cursor < to) {
            const next = computeNextRunAtMs(schedule, cursor);
            if (next === undefined) {
              break;
            }
            slots.push(next);
            cursor = next;
          }
          let slotIndex = -1;
          for (let now = from; now < to; now += 31 * 60_000) {
            while (slotIndex + 1 < slots.length && (slots[slotIndex + 1] ?? Infinity) < now) {
              slotIndex += 1;
            }
            const expected = slotIndex >= 0 ? slots[slotIndex] : undefined;
            const previous = computePreviousRunAtMs(schedule, now);
            if (previous !== expected) {
              mismatches.push(
                `${expr} @ ${new Date(now).toISOString()}: ${previous} != ${expected}`,
              );
            }
          }
        }
      }
      expect(mismatches).toEqual([]);
    });

    it("finds a previous slot more than a year back (Feb 29)", () => {
      expect(
        computePreviousRunAtMs(
          { kind: "cron", expr: "0 9 29 2 *", tz: "UTC" },
          at("2026-11-29T00:00:00Z"),
        ),
      ).toBe(at("2024-02-29T09:00:00Z"));
    });
  });
});
