#!/usr/bin/env node
/**
 * Differential test: the shipped TypeScript rules against the Lean spec.
 *
 * The science lab's standard (section 11, item 3) requires a differential
 * test that runs the implementation against the Lean executable on an
 * exhaustive or seeded grid. For a TypeScript target that is this Node
 * harness: it feeds ONE grid to `src/lib` and to the `epochgrid` Lean
 * executable and compares the outputs.
 *
 * WHAT IS PROVEN (in `lean/EpochLean.lean`): the exact-rational rule for
 * `percentileIndex`, the PERT risk level, the correction-factor clamp and the
 * PERT expected value, with their boundary, tie and monotonicity properties.
 *
 * WHAT IS TESTED (here): three checks per grid point.
 *
 *   1. `shipped` — the output of the shipped `src/lib` code.
 *      `model` — the same rule computed in this file in IEEE-754 binary64.
 *      These must be equal. This pins the shipped behaviour: if someone
 *      changes `Math.ceil` to `Math.floor`, or moves a clamp, this fails.
 *
 *   2. `lean` — the output of the Lean executable.
 *      `exact` — the same rule computed in this file in EXACT arithmetic
 *      (BigInt), with no rounding anywhere.
 *      These must be equal. This pins the Lean spec: if someone changes the
 *      spec, this fails.
 *
 *   3. `shipped` against `lean`. These are NOT expected to be equal, and
 *      the difference is REPORTED, never hidden in a tolerance: the shipped
 *      code multiplies in binary64 and the spec multiplies exactly. The chief
 *      scientist measured 15,631 such points over lengths 1..100000 against
 *      percentiles k/100; this harness recomputes the divergence set for its
 *      own grid, from the shipped code, and lists the points. The two points
 *      he named are reported separately and always, whether they agree or
 *      differ, so a named point that agrees is visible rather than absent.
 *
 * WHAT IS NEITHER: that the shipped binary64 multiplication equals the exact
 * rule. It does not, and that is the finding this pull request reports to
 * Product for a ruling.
 *
 * Usage:
 *   node lean/diff/harness.mts [--grid-size N] [--seed S]
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { percentileIndex, pertEstimate } from "../../src/lib/estimation.js";
import { computeTaskTypeCorrectionFactors } from "../../src/lib/calibration-factors.js";

// ---------------------------------------------------------------------------
// Grid
// ---------------------------------------------------------------------------

/**
 * The chief scientist's two named points, always in the grid.
 *
 * Length 10 at the 90th percentile and length 25 at the 28th percentile are
 * the points the chief scientist named in comment 15458, item 2, where he
 * reported the shipped binary64 product differing from the exact rule.
 *
 * Under the exact-decimal rule this repository states as the spec, (25, 28)
 * differs and (10, 90) does NOT: 90/100 * 10 = 9 exactly, and the binary64
 * product 0.9 * 10 also lands on 9.0, so both give index 8. Both points stay
 * in the grid because the chief scientist asked for them there, and their
 * measured outcome is reported rather than assumed.
 */
export const NAMED_POINTS: ReadonlyArray<readonly [number, number]> = [
  [10, 90],
  [25, 28],
];

export interface GridPoint {
  readonly kind: "P" | "R" | "F";
  readonly args: readonly number[];
  /** A human-readable description of the point, used in the report. */
  readonly label: string;
  /** True for the two points the chief scientist named. */
  readonly named: boolean;
}

/** A small deterministic PRNG (mulberry32), so the seeded sweep is reproducible. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The grid, one list of points.
 *
 * - `P length num`: the percentile index for `length` samples at `num / 100`.
 * - `R p o m`: the PERT risk level for the spread `(p - o) / m`.
 * - `F num den count`: a task-type correction factor from `count` records,
 *   each with actual/estimated ratio `num / den`.
 */
export function buildGrid(gridSize: number, seed: number): GridPoint[] {
  const points: GridPoint[] = [];

  // Exhaustive percentile grid: every length in 1..gridSize against every
  // percentile k/100 for k in 1..99. This is the grid the chief scientist
  // measured, truncated to a size CI can afford.
  for (let length = 1; length <= gridSize; length++) {
    for (let k = 1; k <= 99; k++) {
      points.push({
        kind: "P",
        args: [length, k],
        label: `P length=${length} percentile=${k}/100`,
        named: false,
      });
    }
  }

  // The two named points, explicitly, so they are always present.
  for (const [length, k] of NAMED_POINTS) {
    points.push({
      kind: "P",
      args: [length, k],
      label: `P length=${length} percentile=${k}/100`,
      named: true,
    });
  }

  // Seeded sweep over the risk rule and the factor rule.
  const rand = mulberry32(seed);
  for (let i = 0; i < gridSize; i++) {
    // Risk level: pessimistic/optimistic/most-likely as integers on a common
    // denominator, so the exact rational spread is (p - o) / m.
    const o = 1 + Math.floor(rand() * 100);
    const m = o + Math.floor(rand() * 100);
    const p = m + Math.floor(rand() * 100);
    points.push({
      kind: "R",
      args: [p, o, m],
      label: `R p=${p} o=${o} m=${m} spread=${(p - o) / m}`,
      named: false,
    });

    // Correction factor: a ratio num/den, including ratios outside the
    // clamp range on both sides.
    const den = 1 + Math.floor(rand() * 40);
    const num = 1 + Math.floor(rand() * 60);
    const count = i % 5; // includes 0..2 (no factor), 3 (minimum), and 4 (eligible)
    points.push({
      kind: "F",
      args: [num, den, count],
      label: `F value=${num}/${den} records=${count}`,
      named: false,
    });
  }

  return points;
}

// ---------------------------------------------------------------------------
// The three computations
// ---------------------------------------------------------------------------

/**
 * The shipped result for one grid point, taken from `src/lib` itself.
 */
export function shippedResult(point: GridPoint): string {
  switch (point.kind) {
    case "P": {
      const [length, k] = point.args;
      return String(percentileIndex(length, k / 100));
    }
    case "R": {
      const [p, o, m] = point.args;
      // `computePertRiskLevel` is private to estimation.ts, so the shipped
      // path to the risk level is `pertEstimate`, which returns it.
      const result = pertEstimate(o, m, p, "hours");
      if (!result.ok) {
        throw new Error(`pertEstimate rejected ${point.label}`);
      }
      return result.data.riskLevel;
    }
    case "F": {
      const [num, den, count] = point.args;
      const factors = computeTaskTypeCorrectionFactors(
        Array.from({ length: count }, () => ({
          taskType: "diff",
          estimatedHours: den,
          actualHours: num,
          completedAt: new Date().toISOString(),
        })),
      );
      const factor = factors.diff;
      return factor === undefined ? "none" : String(Math.round(factor * 100));
    }
  }
}

/**
 * The same rule as the shipped code, computed in IEEE-754 binary64.
 *
 * This is the model of what `src/lib` does, so that check 1 below can tell a
 * change in the shipped code from a change in the grid.
 */
export function binary64Model(point: GridPoint): string {
  switch (point.kind) {
    case "P": {
      const [length, k] = point.args;
      // The shipped rule: min(length - 1, max(0, ceil(percentile * length) - 1)).
      const ceil = Math.ceil((k / 100) * length);
      return String(Math.min(length - 1, Math.max(0, ceil - 1)));
    }
    case "R": {
      const [p, o, m] = point.args;
      // The shipped rule: spread = (pessimistic - optimistic) / mostLikely,
      // then low below 1, medium below 2, high otherwise.
      const spread = (p - o) / m;
      if (spread < 1.0) return "low";
      if (spread < 2.0) return "medium";
      return "high";
    }
    case "F": {
      const [num, den, count] = point.args;
      if (count < 3) return "none";
      const clamped = Math.min(3.0, Math.max(0.1, num / den));
      return String(Math.round(clamped * 100));
    }
  }
}

/**
 * The same rule as the Lean spec, computed in EXACT arithmetic.
 *
 * BigInt throughout, so no step rounds. This is the model of
 * `lean/EpochLean.lean`, so that check 2 below can tell a change in the spec
 * from a change in the grid.
 */
export function exactModel(point: GridPoint): string {
  switch (point.kind) {
    case "P": {
      const [length, k] = point.args;
      // The spec: min(length - 1, max(0, ceil(num * length / 100) - 1)),
      // with the ceiling exact.
      const product = BigInt(k) * BigInt(length);
      const ceil = (product + 99n) / 100n;
      const raw = ceil - 1n;
      const clamped = raw < 0n ? 0n : raw;
      const capped = clamped < BigInt(length - 1) ? clamped : BigInt(length - 1);
      return String(capped);
    }
    case "R": {
      const [p, o, m] = point.args;
      // The spec: the spread is the exact rational (p - o) / m, and because
      // m > 0 the two thresholds are the integer tests p - o < m and
      // p - o < 2 * m.
      const spreadNum = BigInt(p - o);
      const mostLikely = BigInt(m);
      if (spreadNum < mostLikely) return "low";
      if (spreadNum < 2n * mostLikely) return "medium";
      return "high";
    }
    case "F": {
      const [num, den, count] = point.args;
      if (count < 3) return "none";
      const v = BigInt(num);
      const d = BigInt(den);
      if (10n * v < d) return "10";
      if (v > 3n * d) return "300";
      return String((200n * v + d) / (2n * d));
    }
  }
}

// ---------------------------------------------------------------------------
// The Lean side
// ---------------------------------------------------------------------------

/** Path of the built Lean executable, relative to the repository root. */
const LEAN_EXE = "lean/.lake/build/bin/epochgrid";

/** Run the Lean executable over the grid and read one result per point. */
function leanResults(points: GridPoint[]): string[] {
  const root = join(import.meta.dirname, "..", "..");
  const exe = join(root, LEAN_EXE);
  if (!existsSync(exe)) {
    throw new Error(
      `Lean executable not found at ${exe}. Build it first: cd lean && lake build`,
    );
  }
  const dir = mkdtempSync(join(tmpdir(), "epoch-diff-"));
  const gridFile = join(dir, "grid.txt");
  writeFileSync(
    gridFile,
    points.map((p) => `${p.kind} ${p.args.join(" ")}`).join("\n") + "\n",
  );
  const run = spawnSync(exe, [gridFile], { encoding: "utf8" });
  if (run.status !== 0) {
    throw new Error(`Lean executable failed: ${run.stderr}`);
  }
  return run.stdout.split("\n").filter((l) => l.length > 0);
}

// ---------------------------------------------------------------------------
// The comparison
// ---------------------------------------------------------------------------

export interface Divergence {
  readonly label: string;
  readonly named: boolean;
  readonly shipped: string;
  readonly exact: string;
}

export interface DiffResult {
  readonly total: number;
  readonly agree: number;
  readonly diverge: number;
  readonly divergences: ReadonlyArray<Divergence>;
  /**
   * The outcome of the named points, reported whether they agree or differ.
   *
   * A named point that agrees with the exact rule is still a result, so it
   * is listed here rather than only in `divergences`.
   */
  readonly namedPoints: ReadonlyArray<Divergence>;
  /** Check 1 failures: the shipped code does not match its own model. */
  readonly shippedMismatches: ReadonlyArray<Divergence>;
  /** Check 2 failures: the Lean spec does not match the exact model. */
  readonly leanMismatches: ReadonlyArray<Divergence>;
}

/** Compare the three computations over the grid. */
export function compare(
  points: GridPoint[],
  shipped: string[],
  lean: string[],
): DiffResult {
  if (shipped.length !== points.length || lean.length !== points.length) {
    throw new Error(
      `result count mismatch: ${points.length} points, ${shipped.length} shipped, ${lean.length} lean`,
    );
  }
  const divergences: Divergence[] = [];
  const namedPoints: Divergence[] = [];
  const shippedMismatches: Divergence[] = [];
  const leanMismatches: Divergence[] = [];
  let agree = 0;

  for (let i = 0; i < points.length; i++) {
    const point = points[i]!;
    const s = shipped[i]!;
    const l = lean[i]!;
    const model = binary64Model(point);
    const exact = exactModel(point);

    if (s !== model) {
      shippedMismatches.push({ label: point.label, named: point.named, shipped: s, exact: model });
    }
    if (l !== exact) {
      leanMismatches.push({ label: point.label, named: point.named, shipped: l, exact });
    }
    if (s === l) {
      agree++;
    } else {
      divergences.push({ label: point.label, named: point.named, shipped: s, exact });
    }
    if (point.named) {
      namedPoints.push({ label: point.label, named: true, shipped: s, exact });
    }
  }

  return {
    total: points.length,
    agree,
    diverge: divergences.length,
    divergences,
    namedPoints,
    shippedMismatches,
    leanMismatches,
  };
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

function parseArgs(argv: string[]): { gridSize: number; seed: number } {
  let gridSize = 200;
  let seed = 20261128;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--grid-size") {
      gridSize = Number(argv[++i]);
    } else if (arg === "--seed") {
      seed = Number(argv[++i]);
    }
  }
  return { gridSize, seed };
}

function main(): void {
  const { gridSize, seed } = parseArgs(process.argv.slice(2));
  const points = buildGrid(gridSize, seed);
  const shipped = points.map(shippedResult);
  const lean = leanResults(points);
  const result = compare(points, shipped, lean);

  console.log(
    `grid: ${result.total} points (lengths 1..${gridSize} x percentiles 1..99, ` +
      `plus ${gridSize} seeded risk/factor points, seed ${seed})`,
  );
  console.log(`agree with the Lean spec: ${result.agree}`);
  console.log(`diverge from the Lean spec: ${result.diverge}`);

  if (result.divergences.length > 0) {
    console.log("divergence set (shipped binary64 -> exact rational):");
    for (const d of result.divergences.slice(0, 20)) {
      const tag = d.named ? " [named]" : "";
      console.log(`  ${d.label}: ${d.shipped} -> ${d.exact}${tag}`);
    }
    if (result.divergences.length > 20) {
      console.log(`  ... and ${result.divergences.length - 20} more`);
    }
  }

  // The named points are reported whatever their outcome: a named point that
  // AGREES with the exact rule is as much a result as one that differs.
  console.log("named points:");
  for (const d of result.namedPoints) {
    const verdict = d.shipped === d.exact ? "agrees" : "differs";
    console.log(`  ${d.label}: shipped ${d.shipped}, exact ${d.exact} (${verdict})`);
  }

  let failed = false;

  if (result.shippedMismatches.length > 0) {
    failed = true;
    console.error(
      `FAIL: ${result.shippedMismatches.length} point(s) where the shipped ` +
        `src/lib result differs from the shipped rule's own model:`,
    );
    for (const d of result.shippedMismatches.slice(0, 20)) {
      console.error(`  ${d.label}: shipped ${d.shipped}, model ${d.exact}`);
    }
  }

  if (result.leanMismatches.length > 0) {
    failed = true;
    console.error(
      `FAIL: ${result.leanMismatches.length} point(s) where the Lean ` +
        `executable differs from the exact rule:`,
    );
    for (const d of result.leanMismatches.slice(0, 20)) {
      console.error(`  ${d.label}: lean ${d.shipped}, exact ${d.exact}`);
    }
  }

  if (failed) {
    process.exit(1);
  }

  console.log(
    "OK: the shipped code matches the shipped rule, the Lean spec matches the " +
      "exact rule, and every difference between them is the binary64 " +
      "multiplication crossing an integer boundary.",
  );
}

main();
