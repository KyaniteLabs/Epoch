/** Single source of truth for estimate time units and their hour conversion.
 *
 * Every consumer that converts a pert_estimate value to or from hours — the
 * PERT kernel (estimation.ts), the live dispatcher intervals
 * (tool-registry.ts), the ledger read paths (calibration-factors.ts,
 * dashboard-data.ts, coverage.ts, feedback-analytics.ts extractEstimatedHours)
 * — imports this table instead of keeping a local copy, so a unit added here
 * is correct end to end and no path silently treats an unknown unit as hours.
 *
 * Conventions (unchanged): days=8h, weeks=40h, months=160h work periods;
 * minutes = 1/60 h exactly (no intermediate rounding).
 */

export const TIME_UNITS = ["minutes", "hours", "days", "weeks", "months"] as const;

export type TimeUnit = (typeof TIME_UNITS)[number];

/** Hours per estimate unit. The Record<TimeUnit, …> shape makes a missing unit a compile error. */
export const ESTIMATE_UNIT_TO_HOURS: Record<TimeUnit, number> = {
  minutes: 1 / 60,
  hours: 1,
  days: 8,
  weeks: 40,
  months: 160,
};

export function isTimeUnit(value: unknown): value is TimeUnit {
  return typeof value === "string" && (TIME_UNITS as readonly string[]).includes(value);
}

/** Convert a value expressed in `unit` to hours. */
export function estimateUnitToHours(value: number, unit: TimeUnit): number {
  return value * ESTIMATE_UNIT_TO_HOURS[unit];
}

/** Convert an hours-denominated value back to `unit`. */
export function hoursToEstimateUnit(hours: number, unit: TimeUnit): number {
  return hours / ESTIMATE_UNIT_TO_HOURS[unit];
}

/**
 * Read-side conversion for a value lifted from a persisted estimate row.
 * A missing unit field means hours (rows predate the field); an unrecognized
 * unit returns null so the caller skips the row rather than scoring it
 * against a unit-corrupted interval.
 */
export function recordedEstimateValueToHours(value: number, unit: unknown): number | null {
  if (unit === undefined || typeof unit !== "string") return value;
  return isTimeUnit(unit) ? estimateUnitToHours(value, unit) : null;
}
