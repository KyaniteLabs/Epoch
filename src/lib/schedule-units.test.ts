/**
 * #356.1 — explicit, consistent `unit` for monte-carlo-schedule and critical-path.
 *
 * Contract: every task duration and every percentile / duration / slack output is
 * in `unit`; `days` (the legacy default) stays an 8-hour working day so old
 * callers see byte-identical numbers; hours/tokens are converted exactly once at
 * the library boundary.
 */
import { describe, expect, it } from "vitest";
import type { TimeUnit } from "../types/index.js";
import { criticalPath, monteCarloSim } from "./estimation.js";
import { histogramDistribution, renderHistogram } from "./monte-carlo-histogram.js";
import { criticalPathSchema, monteCarloSchema } from "../schemas/index.js";

const HOURS_PER_UNIT: Record<TimeUnit, number> = { minutes: 1 / 60, hours: 1, days: 8, weeks: 40, months: 160 };

// 2 / 5 / 10 days == 16 / 40 / 80 h == 960 / 2400 / 4800 min: one schedule.
const SAME_SCHEDULE: Record<TimeUnit, [number, number, number]> = {
  minutes: [960, 2400, 4800],
  hours: [16, 40, 80],
  days: [2, 5, 10],
  weeks: [0.4, 1, 2],
  months: [0.1, 0.25, 0.5],
};
const UNITS = Object.keys(SAME_SCHEDULE) as TimeUnit[];

function sim(unit: TimeUnit | undefined, seed = 42, targetHours?: number) {
  const [optimistic, mostLikely, pessimistic] = unit ? SAME_SCHEDULE[unit] : SAME_SCHEDULE.days;
  return monteCarloSim([{ name: "Task", optimistic, mostLikely, pessimistic }], 5000, seed, targetHours, unit);
}

describe("monteCarloSim unit (#356.1)", () => {
  it("defaults to the legacy day unit with unchanged arithmetic", () => {
    const r = sim(undefined);
    const p50 = Number(r.p50);
    expect(r.unit).toBe("days");
    expect(r.estimatedHours).toBeGreaterThan(p50 * 8 - 0.05); // rounded from the unrounded median
    expect(r.estimatedHours).toBeLessThan(p50 * 8 + 0.05);
    expect(r.estimatedTokens).toBeCloseTo(r.estimatedHours * 50000, -3); // from the unrounded median, as before
    expect(r.humanReadable).toContain(`${r.p50} days.`);
  });

  it("hour inputs are hours — no 8x day inflation", () => {
    const hours = sim("hours");
    expect(hours.unit).toBe("hours");
    expect(hours.estimatedHours).toBeCloseTo(43.7, 0); // median of (16, 40, 80) hours, not × 8
    expect(Number(hours.p50)).toBeCloseTo(hours.estimatedHours, 1);
    expect(hours.estimatedTokens).toBeCloseTo(hours.estimatedHours * 50000, -3);
    expect(hours.humanReadable).toContain(`${hours.p50} hours.`);
  });

  it.each(UNITS)("unit %s is an equivalent description of one schedule", (unit) => {
    const r = sim(unit, 7);
    const days = sim("days", 7);
    expect(r.unit).toBe(unit);
    expect(r.estimatedHours).toBeCloseTo(days.estimatedHours, 1); // same working hours
    // p50 and estimatedHours are each reported to 2 decimals: allow half a hundredth of both.
    expect(Math.abs(Number(r.p50) * HOURS_PER_UNIT[unit] - r.estimatedHours)).toBeLessThanOrEqual(0.005 + HOURS_PER_UNIT[unit] / 200 + 1e-9);
    expect(r.estimatedTokens).toBeCloseTo(r.estimatedHours * 50000, -3); // from the unrounded median, as before
  });

  it("target_hours is working hours whatever the unit", () => {
    const days = sim("days", 42, 40);
    const hours = sim("hours", 42, 40);
    expect(hours.criticalPathProbability).toBe(days.criticalPathProbability);
    expect(days.criticalPathProbability).toBeGreaterThan(0.25); // median is 43.7h > 40h target
    expect(days.criticalPathProbability).toBeLessThan(0.6);
    expect(hours.targetHours).toBe(40);
    expect(hours.humanReadable).toContain("within 40 hours");
  });

  it("deterministic per seed in every unit", () => {
    for (const unit of UNITS) {
      const a = sim(unit, 11);
      const b = sim(unit, 11);
      expect(a.p50).toBe(b.p50);
      expect(a.estimatedHours).toBe(b.estimatedHours);
    }
    expect(sim("days", 1).p50).not.toBe(sim("days", 2).p50);
  });

  it("risk-event impactDays stays in 8-hour days whatever the unit", () => {
    const risky = (unit: "days" | "hours") =>
      monteCarloSim(
        [{ name: "Risky", optimistic: unit === "days" ? 1 : 8, mostLikely: unit === "days" ? 2 : 16, pessimistic: unit === "days" ? 20 : 160 }],
        2000,
        3,
        undefined,
        unit,
      );
    const days = risky("days");
    const hours = risky("hours");
    expect(days.riskEvents.length).toBeGreaterThan(0);
    expect(days.riskEvents.length).toBe(hours.riskEvents.length);
    days.riskEvents.forEach((event, i) => {
      expect(hours.riskEvents[i]?.impactDays).toBeCloseTo(event.impactDays, 1);
    });
  });

  it("error results still name their unit", () => {
    expect(monteCarloSim([], 10, 42, undefined, "hours").unit).toBe("hours");
    expect(monteCarloSim([], 10).unit).toBe("days");
  });

  it("schema validates the unit and defaults to days", () => {
    const tasks = [{ name: "Task", optimistic: 2, most_likely: 5, pessimistic: 10 }];
    expect(monteCarloSchema.parse({ tasks }).unit).toBe("days");
    expect(monteCarloSchema.parse({ tasks, unit: "minutes" }).unit).toBe("minutes");
    expect(() => monteCarloSchema.parse({ tasks, unit: "fortnights" })).toThrow();
    expect(() => monteCarloSchema.parse({ tasks, unit: "Days" })).toThrow();
    const cp = { tasks: [{ name: "A", duration: 2, predecessors: [] }] };
    expect(criticalPathSchema.parse(cp).unit).toBe("days");
    expect(() => criticalPathSchema.parse({ ...cp, unit: "" })).toThrow();
  });

  it("histogram names the unit and keeps the legacy day header", () => {
    const hours = sim("hours");
    expect(histogramDistribution(hours)?.unit).toBe("hours");
    expect(renderHistogram(hours, { columns: 80 })).toMatch(/hours · 5,000 runs · seed 42/);
    const days = sim("days");
    expect(histogramDistribution(days)?.unit).toBe("days");
    expect(renderHistogram(days, { columns: 80 })).toMatch(/8h days · 5,000 runs/);
  });
});

describe("criticalPath unit (#356.1)", () => {
  const DAG = [
    { name: "A", duration: 2, predecessors: [] as string[] },
    { name: "B", duration: 3, predecessors: ["A"] },
    { name: "C", duration: 1, predecessors: ["A"] },
  ];

  it("days by default reproduces the legacy ×8 conversion", () => {
    const r = criticalPath(DAG);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.unit).toBe("days");
    expect(r.data.total_duration).toBe(5);
    expect(r.data.estimatedHours).toBe(40);
    expect(r.data.estimatedTokenCost).toBe(2000000);
    expect(r.data.slack_per_task).toEqual({ A: 0, B: 0, C: 2 });
  });

  it.each([
    ["minutes", 0.08, 4166.67],
    ["hours", 5, 250000],
    ["weeks", 200, 10000000],
  ] as const)("%s converts once at the boundary", (unit, hours, tokens) => {
    const r = criticalPath(DAG, unit);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.unit).toBe(unit);
    expect(r.data.total_duration).toBe(5); // in `unit`, not rescaled
    expect(r.data.estimatedHours).toBe(hours);
    expect(r.data.estimatedTokenCost).toBe(tokens);
  });

  it("rejects zero/negative durations before converting", () => {
    expect(criticalPath([{ name: "A", duration: 0, predecessors: [] }], "hours").ok).toBe(false);
    expect(criticalPath([{ name: "A", duration: -1, predecessors: [] }], "minutes").ok).toBe(false);
  });
});
