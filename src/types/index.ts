// ---------------------------------------------------------------------------
// Epoch MCP Server — Core Type Definitions
// KyaniteLabs | Time Estimation for LLMs
// ---------------------------------------------------------------------------

import type { TIME_UNITS } from "../lib/units.js";

// ---- Primitives & Enums ---------------------------------------------------

/** How urgent the estimate window is, used for PERT output categorization. */
export type UrgencyCategory = "short" | "medium" | "long";

/** Confidence qualifier attached to estimates and forecasts. */
export type ConfidenceLevel = "likely" | "optimistic" | "pessimistic";

/** Time units understood across all estimation tools — derived from the single unit table in lib/units.ts, so the type, the zod enum and the hour conversion cannot drift. */
export type TimeUnit = (typeof TIME_UNITS)[number];

// ---- Branded Types (Matt Pocock Pattern) ----------------------------------

type Brand<T, B extends string> = T & { readonly __brand: B };

/** Branded number representing hours. */
export type Hours = Brand<number, "Hours">;
/** Branded number representing calendar days. */
export type Days = Brand<number, "Days">;
/** Branded number representing weeks. */
export type Weeks = Brand<number, "Weeks">;
/** Branded number representing thousands of lines of code. */
export type Kloc = Brand<number, "Kloc">;
/** Branded number representing USD cost. */
export type CostUsd = Brand<number, "CostUsd">;
/** Branded number representing a token count. */
export type Tokens = Brand<number, "Tokens">;
/** Branded number representing tokens per second throughput. */
export type TokensPerSecond = Brand<number, "TokensPerSecond">;
/** Branded number representing a percentage (0-100). */
export type Percentage = Brand<number, "Percentage">;

// ---- Brand constructors (use at module boundaries only) ---------------------

export function hours(n: number): Hours { return n as Hours; }
export function days(n: number): Days { return n as Days; }
export function weeks(n: number): Weeks { return n as Weeks; }
export function kloc(n: number): Kloc { return n as Kloc; }
export function costUsd(n: number): CostUsd { return n as CostUsd; }
export function tokens(n: number): Tokens { return n as Tokens; }
export function tokensPerSecond(n: number): TokensPerSecond { return n as TokensPerSecond; }
export function percentage(n: number): Percentage { return n as Percentage; }

// ---- Temporal Layer -------------------------------------------------------

export interface TemporalResult {
  /** ISO-8601 timestamp (e.g. "2025-07-12T14:30:00.000Z"). */
  readonly iso: string;
  /** Human-readable representation (e.g. "Saturday, July 12, 2025 at 2:30 PM"). */
  readonly humanReadable: string;
  /** IANA timezone identifier (e.g. "America/New_York"). */
  readonly timezone: string;
  /** UTC offset string (e.g. "-04:00"). */
  readonly utcOffset: string;
}

// ---- Duration Layer -------------------------------------------------------

export interface DurationResult {
  /** The original input string that was parsed. */
  readonly input: string;
  /** Total duration expressed in seconds. */
  readonly totalSeconds: number;
  /** Human-readable form (e.g. "2 hours 30 minutes"). */
  readonly humanReadable: string;
}

// ---- Business Day Layer ---------------------------------------------------

export interface BusinessDayResult {
  /** Start date in ISO format. */
  readonly startDate: string;
  /** End date in ISO format. */
  readonly endDate: string;
  /** Number of business days between start and end (inclusive). */
  readonly businessDays: number;
  /** ISO-3166-1-alpha-2 country code used for holiday calculation. */
  readonly countryCode: string;
  /**
   * Holiday-table version stamp (CALENDAR_VERSION, "YYYY.MM") that produced
   * this result — lets consumers detect when a holiday-rule correction
   * (observed/substitute days, equinox tables) shifts saved forecasts.
   */
  readonly calendarVersion: string;
  /** Human-readable summary (e.g. "19 business days between May 1, 2026 and May 31, 2026 (US)"). */
  readonly humanReadable: string;
}

// ---- PERT Estimation Layer ------------------------------------------------

export interface PertResult {
  readonly optimistic: number;
  readonly mostLikely: number;
  readonly pessimistic: number;
  readonly expected: number;
  readonly variance: number;
  readonly stdDeviation: number;
  /** 95 % confidence interval as [lower, upper]. */
  readonly confidence95: readonly [number, number];
  /** 99 % confidence interval as [lower, upper]. */
  readonly confidence99: readonly [number, number];
  readonly unit: TimeUnit;
  readonly urgencyCategory: UrgencyCategory;
  /** Risk level based on estimate spread (pessimistic-optimistic)/mostLikely. */
  readonly riskLevel: "low" | "medium" | "high";
  /** Human-readable summary (e.g. "Expected: 7 hours. 95% confidence: 1 to 13 hours."). */
  readonly humanReadable: string;
}

// ---- COCOMO Estimation Layer ----------------------------------------------

export interface CocomoResult {
  /** Thousands of lines of code. */
  readonly kloc: number;
  /** Nominal effort in person-months (classic COCOMO). */
  readonly personMonthsNominal: number;
  /** Effort adjusted for LLM-assisted workflows. */
  readonly personMonthsLlmAdjusted: number;
  /** Multiplier details that were applied. */
  readonly effortMultipliers: Readonly<Record<string, number>>;
  /** Documented assumptions behind the estimate. */
  readonly assumptions: readonly string[];
  /** AI speedup factor (nominal / LLM-adjusted). */
  readonly aiSpeedup: number;
  /** Qualitative speedup category. */
  readonly speedupCategory: "moderate" | "significant" | "extreme";
}

// ---- Sprint Forecast Layer ------------------------------------------------

export interface SprintForecastResult {
  /** Total story/effort points in the backlog. */
  readonly backlogPoints: number;
  /** Rolling average velocity from historical data. */
  readonly averageVelocity: number;
  /** Number of sprints required at average velocity. */
  readonly requiredSprints: number;
  /** Lower-bound sprint count (optimistic velocity). */
  readonly optimisticSprints: number;
  /** Upper-bound sprint count (pessimistic velocity). */
  readonly pessimisticSprints: number;
  /** Estimated hours per story point. */
  readonly hoursPerPoint: number;
  /** Total estimated hours to clear the backlog. */
  readonly totalHours: number;
  /** Calendar days to completion assuming no gaps. */
  readonly completionDays: number;
  /** Length of a single sprint in calendar days. */
  readonly sprintLengthDays: number;
  /** Forecast confidence based on velocity history size and consistency. */
  readonly confidence: "low" | "medium" | "high";
  /** Coefficient of variation of velocity history (0 if single sprint). */
  readonly velocityCv: number;
  /** Estimated AI token cost (50k tokens/hour × totalHours). */
  readonly estimatedTokenCost: number;
}

// ---- Token-Time Bridge Layer ----------------------------------------------

export interface TokenTimeBreakdown {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly toolOverheadSeconds: number;
}

export interface TokenTimeMapping {
  /** Number of tokens in the request. */
  readonly tokens: number;
  /** Model identifier used for the estimate. */
  readonly model: string;
  /** Estimated wall-clock seconds. */
  readonly estimatedSeconds: number;
  /** Estimated wall-clock minutes (derived). */
  readonly estimatedMinutes: number;
  /** Confidence level of the estimate. */
  readonly confidence: ConfidenceLevel;
  /** Urgency bucket derived from estimated wall-clock time. */
  readonly urgency: UrgencyCategory;
  /** Breakdown of where time is spent. */
  readonly breakdown: TokenTimeBreakdown;
  /** Human-readable summary (e.g. "Approximately 21 minutes for 100,000 tokens with claude-sonnet-4."). */
  readonly humanReadable: string;
  /** Estimated AI token cost (50k tokens/hour × estimatedHours). */
  readonly estimatedTokenCost: number;
}

// ---- Monte Carlo Layer ----------------------------------------------------

export interface RiskEvent {
  /** Human-readable risk description. */
  readonly description: string;
  /** Probability of occurrence (0-1): share of simulations where the task exceeded 1.5x its PERT expected duration. */
  readonly probability: number;
  /**
   * Expected schedule impact in days for THIS task: the mean per-simulation
   * excess of the task's sampled duration beyond 1.5x its PERT expected value
   * (E[(X - 1.5*E[X])+] over all simulations). Per-task by construction —
   * never the project-level p95-p50 spread.
   */
  readonly impactDays: number;
}

export interface MonteCarloResult {
  /** Time unit of the p10–p95 percentiles, riskEvents impact and the distribution (default days). */
  readonly unit: TimeUnit;
  /** 10th-percentile completion duration (optimistic), in `unit`. */
  readonly p10: string;
  /** 50th-percentile completion duration (median), in `unit`. */
  readonly p50: string;
  /** 80th-percentile completion duration, in `unit`. */
  readonly p80: string;
  /** 90th-percentile completion duration, in `unit`. */
  readonly p90: string;
  /** 95th-percentile completion duration (conservative), in `unit`. */
  readonly p95: string;
  /** Median estimate converted to working hours (p50 × hours per unit). Enables feedback token. */
  readonly estimatedHours: number;
  /** Rough AI token budget at p50 (50k tokens/hour × estimatedHours). A token count, not money.
   * `estimatedCost` — a deprecated alias of this field that was a token count despite its
   * name — was removed in 0.9 as its schema documented. */
  readonly estimatedTokens: number;
  /**
   * P(total duration ≤ target_hours): the probability the simulated project
   * fits within the caller-supplied deadline, where target_hours is always in
   * working hours and task durations are in `unit` (targetHours / hours-per-unit). `null` when no `target_hours`
   * was supplied — the metric is only reported against a real deadline,
   * never a fabricated target. (Previously this field always read ~0.80
   * because the "target" was the simulation's own p80 — a tautology.)
   */
  readonly criticalPathProbability: number | null;
  /** The caller-supplied deadline in hours that criticalPathProbability was computed against, when one was supplied. */
  readonly targetHours?: number;
  /** Whether p50 converged (difference between first and second half < 5%). */
  readonly converged: boolean;
  /** Identified risk events and their characteristics. */
  readonly riskEvents: readonly RiskEvent[];
  /** Human-readable summary (e.g. "Median (p50): 7.99 days. Conservative (p95): 12.81 days."). */
  readonly humanReadable: string;
}

// ---- Error Handling -------------------------------------------------------

/** Structured error returned when a tool invocation fails. */
export interface ToolError {
  readonly isError: true;
  readonly message: string;
  readonly retryHint?: string;
}

/** Discriminated-union result wrapper — every tool returns this shape. */
export type ToolResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: ToolError };

// ---- Reference Class Estimation -------------------------------------------

export type TaskType =
  | "feature"
  | "bugfix"
  | "refactor"
  | "migration"
  | "infrastructure"
  | "documentation"
  | "testing"
  | "design";

// ---- LLM Model Identifiers -----------------------------------------------

/**
 * An LLM model identifier. Any string is accepted: models with an entry in
 * the MODEL_CALIBRATIONS table (src/lib/analytics.ts) use their calibrated
 * throughput, and unknown models fall back to the documented generic default
 * (75 tps, GENERIC_MODEL_CALIBRATION) with a "pessimistic" confidence label
 * rather than being rejected. (This was previously written as
 * `keyof typeof MODEL_CALIBRATIONS`, which is also `string` because the table
 * is typed `Record<string, ModelCalibration>`; defining it here keeps this
 * types module free of imports from src/lib.)
 */
export type LLMModel = string;

// ---- Token Time Reasoning Depth -------------------------------------------

export type ReasoningDepth = "shallow" | "moderate" | "deep";

// ---- Additional Temporal Types ---------------------------------------------

export interface DateDiffResult {
  readonly days: number;
  readonly hours: number;
  readonly minutes: number;
  readonly total_seconds: number;
}

// ---- Critical Path Method (CPM) ------------------------------------------

/** Task node used in critical-path calculations. */
export interface CpmTask {
  readonly name: string;
  readonly duration: number;
  readonly predecessors: readonly string[];
}

/** Result of a critical-path analysis. */
export interface CpmResult {
  /** Ordered list of task names on the critical path. */
  readonly critical_path: readonly string[];
  /** Slack (float) per task in the same unit as duration. */
  readonly slack_per_task: Readonly<Record<string, number>>;
  /** Total project duration, in `unit` (default days, 8 working hours). */
  readonly total_duration: number;
  /** Cumulative merge-bias adjustment applied. */
  readonly merge_bias_adjustment: number;
  /** Time unit of `total_duration` and `slack_per_task` (default "days"). */
  readonly unit: TimeUnit;
  /** Total duration converted to working hours (total_duration × hours per unit). Enables feedback token. */
  readonly estimatedHours: number;
  /** Estimated token cost for AI-assisted work (tokens/hour × estimatedHours). */
  readonly estimatedTokenCost: number;
}

// ---- Monte Carlo Task Input -----------------------------------------------

/** Task with three-point estimate for Monte Carlo simulation. */
export interface MonteCarloTask {
  readonly name: string;
  readonly optimistic: number;
  readonly mostLikely: number;
  readonly pessimistic: number;
}

// ---- Accuracy Metrics -----------------------------------------------------

/** Calibration metrics computed from historical estimation data. */
export interface AccuracyMetrics {
  /** Mean Absolute Percentage Error across all samples. */
  readonly mape: number;
  /** Median Absolute Percentage Error — robust to outliers. */
  readonly mdape: number;
  /** MdAPE with individual errors capped at 500% — avoids extreme outliers inflating the median. */
  readonly cappedMdape: number;
  /** Mean bias (positive = underestimation, negative = overestimation). */
  readonly bias: number;
  /** Variance of the bias distribution. */
  readonly variance: number;
  /** Number of samples used in the calculation. */
  readonly sample_size: number;
  /** Whether accuracy is improving, degrading, or stable over time. */
  readonly trend: "improving" | "degrading" | "stable";
}

// ---- Supported Countries --------------------------------------------------

export type SupportedCountry = "US" | "UK" | "FR" | "DE" | "JP";

// ---- Cost Estimation (Feature 1) -----------------------------------------

export interface TokenCostEstimate {
  readonly tokens: number;
  readonly model: string;
  readonly estimatedSeconds: number;
  readonly estimatedMinutes: number;
  readonly estimatedCost: number;
  readonly costBreakdown: {
    readonly inputCost: number;
    readonly outputCost: number;
    readonly toolCallOverheadCost: number;
  };
  readonly timeBreakdown: TokenTimeBreakdown;
  readonly confidence: ConfidenceLevel;
  readonly urgency: UrgencyCategory;
  /** "table" = priced from the bundled model table; "fallback" = model unknown, generic $3/$15 per 1M applied. */
  readonly pricingSource: "table" | "fallback";
  readonly humanReadable: string;
}

// ---- Model Comparison (Feature 2) ----------------------------------------

export type QualityTier = "fast" | "standard" | "premium";

export interface ModelComparisonEntry {
  readonly model: string;
  readonly estimatedSeconds: number;
  readonly estimatedMinutes: number;
  readonly estimatedCost: number;
  readonly costAvailable: boolean;
  readonly qualityTier: QualityTier;
  readonly tokensPerSecond: number;
}

export interface ModelComparison {
  readonly tokens: number;
  readonly models: readonly ModelComparisonEntry[];
  readonly sortBy: string;
  readonly humanReadable: string;
}

// ---- Accuracy Trend (Feature 3) ------------------------------------------

export interface AccuracyWindow {
  readonly period: string;
  readonly dateRange?: string;
  readonly mape: number;
  readonly mdape: number;
  readonly bias: number;
  readonly sampleSize: number;
}

export interface AccuracyTrend {
  readonly windows: readonly AccuracyWindow[];
  readonly overallTrend: "improving" | "degrading" | "stable";
  readonly currentMape: number;
  readonly industryBaselineMape: number;
  readonly improvementVsIndustry: number;
  readonly totalEstimates: number; // total matched estimate-actual pairs analyzed
  readonly totalWithActuals: number; // same as totalEstimates (all records are matched)
  readonly humanReadable: string;
}

// ---- Schedule Risk (Feature 4) -------------------------------------------

export type RiskLevel = "low" | "medium" | "high" | "critical";

export interface ScheduleRiskAssessment {
  readonly estimatedHours: number;
  readonly estimatedTokenCost: number;
  readonly riskLevel: RiskLevel;
  readonly confidenceIntervals: {
    readonly p50: number;
    readonly p80: number;
    readonly p90: number;
    readonly p95: number;
  };
  readonly historicalAccuracy: {
    readonly mape: number;
    readonly mdape: number;
    readonly sampleSize: number;
  };
  readonly cappedMdape: number;
  readonly recommendation: string;
  /** Risk level breakdown by task type from historical data. */
  readonly taskTypeBreakdown?: Readonly<Record<string, { readonly riskLevel: RiskLevel; readonly mdape: number; readonly sampleSize: number }>>;
  readonly humanReadable: string;
}

// ---- COCOMO Validation (Feature 5) --------------------------------------

export interface CocomoValidationReport {
  readonly projectsEvaluated: number;
  readonly mape: number;
  readonly bias: number;
  readonly byProjectType: Readonly<Record<string, { readonly mape: number; readonly count: number }>>;
  readonly recommendedAdjustments: ReadonlyArray<{
    readonly parameter: string;
    readonly currentValue: number;
    readonly recommendedValue: number;
    readonly reason: string;
  }>;
  readonly humanReadable: string;
}

// ---- Developer Profile (Feature 6) --------------------------------------

export interface DeveloperProfile {
  readonly mode: "ai_native" | "human" | "hybrid";
  readonly aiRatio: number;
  readonly featureDevTimeDays: number;
  readonly bugfixTimeHours: number;
  readonly sprintVelocityPoints: number;
  readonly estimationMape: number;
  readonly underestimationBias: number;
  readonly correctionFactor: number;
}

// ---- Exhaustiveness Check --------------------------------------------------

/** Compile-time exhaustiveness check for switch statements. */
export function assertNever(x: never, message?: string): never {
  throw new Error(message ?? `Unexpected value: ${JSON.stringify(x)}`);
}

// ---- Re-exports from lib ---------------------------------------------------


export interface WaitBoundResult {
  /** Which of the three clocks this wait rides: fleet (agent-only), world (external 1:1), ceo (named ladder). */
  readonly clockClass: "fleet" | "world" | "ceo";
  readonly cycleSeconds?: number;
  readonly cyclesK?: number;
  readonly externalAnchor?: string;
  readonly ceoRung?: string;
  readonly rungHours?: number;
  readonly turnPert?: {
    optimisticMinutes: number;
    mostLikelyMinutes: number;
    pessimisticMinutes: number;
    expectedMinutes: number;
    stdDeviationMinutes: number;
  };
  /** The derived bound in seconds: k x cycle + PERT(turn) + 1 sd (fleet), PERT(turn) (world), rung (ceo). */
  readonly boundSeconds: number;
  readonly derivedDeadlineUtc: string;
  readonly derivedDeadlineLocal: string;
  readonly timeZone: string;
  /** Envelope-ready TTL integer (hours, ceil, min 1). */
  readonly ttlHours: number;
  readonly lawNote: string;
}

export interface HistoricalRecord {
  readonly taskType: string;
  readonly estimatedHours: number;
  readonly actualHours: number;
  readonly teamId?: string;
  readonly tool?: string;
  readonly complexity?: number;
  readonly completedAt: string;
  readonly calibrationProvenance?:
    | "prospective"
    | "backfilled_real_session"
    | "backfilled_calibration"
    | "synthetic"
    | "smoke"
    | "unknown"
    | "auto_wallclock"
    | "git_derived"
    | "git_derived_review_inclusive";
  readonly calibrationUsage?: "correction" | "baseline" | "exclude";
}
