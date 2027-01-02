import { describe, expect, it } from "vitest";
import { pertEstimate } from "./estimation.js";
import { extractEstimatedHours, normalizeActualHours } from "./feedback-analytics.js";
import {
  ESTIMATE_UNIT_TO_HOURS,
  TIME_UNITS,
  estimateUnitToHours,
  hoursToEstimateUnit,
  isTimeUnit,
  recordedEstimateValueToHours,
} from "./units.js";
import { pertEstimateSchema } from "../schemas/index.js";

// Issue KyaniteLabs/Epoch#355: `--unit minutes` on pert_estimate, with the
// ledger staying hour-denominated. Reference values are exact PERT arithmetic:
//   E = (26 + 4*38 + 70)/6 = 41.333… min, sd = (70-26)/6 = 7.333… min,
//   var = 53.777… min², 95% = E ± 2sd, 99% = E ± 3sd; hours = minutes/60.
const EXACT_EXPECTED_MIN = (26 + 4 * 38 + 70) / 6;
const EXACT_SD_MIN = (70 - 26) / 6;

describe("unit table (single conversion authority)", () => {
  it("lists minutes first and keeps the legacy 1/8/40/160 hour meanings", () => {
    expect(TIME_UNITS).toEqual(["minutes", "hours", "days", "weeks", "months"]);
    expect(ESTIMATE_UNIT_TO_HOURS).toEqual({ minutes: 1 / 60, hours: 1, days: 8, weeks: 40, months: 160 });
  });

  it("converts both ways without drift for every unit", () => {
    for (const unit of TIME_UNITS) {
      const hours = estimateUnitToHours(41.33, unit);
      expect(hoursToEstimateUnit(hours, unit)).toBeCloseTo(41.33, 10);
    }
    expect(estimateUnitToHours(60, "minutes")).toBe(1);
    expect(estimateUnitToHours(1, "days")).toBe(8);
  });

  it("isTimeUnit recognises exactly the table", () => {
    for (const unit of TIME_UNITS) expect(isTimeUnit(unit)).toBe(true);
    expect(isTimeUnit("fortnights")).toBe(false);
    expect(isTimeUnit(undefined)).toBe(false);
    expect(isTimeUnit(60)).toBe(false);
  });

  it("read-side conversion: no unit means hours, unknown unit is skipped (never hours)", () => {
    expect(recordedEstimateValueToHours(2, undefined)).toBe(2);
    expect(recordedEstimateValueToHours(2, "days")).toBe(16);
    expect(recordedEstimateValueToHours(41.33, "minutes")).toBeCloseTo(0.688833, 5);
    expect(recordedEstimateValueToHours(2, "fortnights")).toBeNull();
    expect(recordedEstimateValueToHours(2, 7)).toBe(2);
  });
});

describe("pert_estimate with minutes (issue #355)", () => {
  it("returns the PERT result in the caller's unit", () => {
    const result = pertEstimate(26, 38, 70, "minutes");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const d = result.data;
    expect(d.unit).toBe("minutes");
    expect(d.expected).toBe(41.33);
    expect(d.stdDeviation).toBe(7.33);
    expect(d.variance).toBe(53.78);
    expect(d.confidence95).toEqual([26.67, 56]);
    expect(d.confidence99).toEqual([19.33, 63.33]);
    expect(d.urgencyCategory).toBe("short");
    expect(d.humanReadable).toContain("41.33 minutes");
    expect(d.humanReadable).toContain("26.67 to 56 minutes");
    // Exact arithmetic behind the 2-dp display rounding.
    expect(EXACT_EXPECTED_MIN).toBeCloseTo(41.333333, 5);
    expect(EXACT_SD_MIN).toBeCloseTo(7.333333, 5);
    expect(EXACT_SD_MIN * EXACT_SD_MIN).toBeCloseTo(53.777777, 5);
  });

  it("matches the hour baseline: 0.688888… h, same urgency and risk", () => {
    const minutes = pertEstimate(26, 38, 70, "minutes");
    const hours = pertEstimate(26 / 60, 38 / 60, 70 / 60, "hours");
    expect(minutes.ok && hours.ok).toBe(true);
    if (!minutes.ok || !hours.ok) return;
    expect(EXACT_EXPECTED_MIN / 60).toBeCloseTo(0.688888, 5);
    // Recorded-basis conversion of the displayed minute value lands within the
    // hour baseline's own 2-dp rounding (0.69 h).
    expect(estimateUnitToHours(minutes.data.expected, "minutes")).toBeCloseTo(hours.data.expected, 2);
    expect(estimateUnitToHours(minutes.data.expected, "minutes")).toBeLessThan(hours.data.expected);
    expect(minutes.data.urgencyCategory).toBe(hours.data.urgencyCategory);
    expect(minutes.data.riskLevel).toBe(hours.data.riskLevel);
    // Confidence bounds are the same instants in both units.
    for (let i = 0; i < 2; i++) {
      expect(estimateUnitToHours(minutes.data.confidence95[i] as number, "minutes"))
        .toBeCloseTo(hours.data.confidence95[i] as number, 2);
    }
  });

  it("keeps legacy unit outputs byte-stable (1/8/40/160)", () => {
    const days = pertEstimate(1, 2, 5, "days");
    expect(days.ok).toBe(true);
    if (!days.ok) return;
    expect(days.data.expected).toBe(2.33);
    expect(estimateUnitToHours(days.data.expected, "days")).toBe(18.64); // displayed 2.33 days × 8 h
    expect(pertEstimate(1, 2, 5, "weeks").ok && estimateUnitToHours(2.33, "weeks")).toBeCloseTo(93.2, 8);
    expect(estimateUnitToHours(1, "months")).toBe(160);
  });

  it("schema accepts minutes and rejects an unknown unit by name", () => {
    const ok = pertEstimateSchema.safeParse({ optimistic: 26, most_likely: 38, pessimistic: 70, unit: "minutes" });
    expect(ok.success).toBe(true);
    const bad = pertEstimateSchema.safeParse({ optimistic: 26, most_likely: 38, pessimistic: 70, unit: "fortnights" });
    expect(bad.success).toBe(false);
    if (bad.success) return;
    expect(bad.error.issues[0]?.message).toContain('"minutes"');
    expect(bad.error.issues[0]?.message).toContain('"months"');
    expect(bad.error.issues[0]?.message).not.toContain("fortnights");
  });
});

describe("hour-denominated ledger stays consistent with minute inputs", () => {
  it("estimate read path converts a minutes row exactly once", () => {
    expect(extractEstimatedHours({ expected: 41.33, unit: "minutes" })).toBeCloseTo(0.688833, 5);
    expect(extractEstimatedHours({ expected: 41.33, unit: "fortnights" })).toBeNull();
    expect(extractEstimatedHours({ expected: 2 })).toBe(2);
  });

  it("actual in minutes and estimate in minutes give the same ratio as the hour baseline", () => {
    const estimateHours = extractEstimatedHours({ expected: 41.33, unit: "minutes" }) as number;
    const actualMinutes = 45;
    const actualHours = normalizeActualHours(actualMinutes, "minutes");
    expect(actualHours).toBe(0.75);
    expect(actualHours / estimateHours).toBeCloseTo(0.75 / (41.33 / 60), 12);
  });
});
