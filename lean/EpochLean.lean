/-!
# Epoch decision rules, specified exactly

This file states the rules Epoch's dispatch reads, over exact integer
arithmetic, and proves the properties the decision depends on.

The rules live in `lean/` because the science lab's experiment-design standard
(section 11) requires that deciding math carries a proof, not only a test.
Nothing here is copied from a test: each definition is a transcription of the
shipped TypeScript, and each theorem is about that definition.

## Sources of the shipped behaviour (head ca5e809)

* `percentileIndex` — `src/lib/estimation.ts:453-456`
* `computePertRiskLevel` — `src/lib/estimation.ts:620-625`
* `pertEstimate` — `src/lib/estimation.ts:26-75` (formula at line 43)
* `roundFactor`, `MIN_RECORDS_PER_FACTOR` — `src/lib/calibration-factors.ts:9-19`

## Which of the three percentile functions this file specifies

The chief scientist's note on this card (comment 15458) records that
`percentileIndex` is three different functions until the specification says
which one it means:

* (a) the product: the percentile as the binary64 number the program holds,
  multiplied by the length with binary64 rounding, then `ceil`;
* (b) that same binary64 percentile, multiplied exactly;
* (c) the percentile as the exact decimal that was typed.

**This file specifies (c)**: the percentile is the exact rational `num / 100`,
the product is exact, the ceiling is exact. That is the mathematical meaning
of "the p-th percentile of n sorted samples", and it is the only one of the
three that is a function of the number rather than of the representation.

The gap between (a) and (c) is not cosmetic and is not hidden. Measured by the
chief scientist on lengths 1..100000 against percentiles `k/100`, the two
disagree at 15,631 of 9,900,000 points; for example length 25 at the 28th
percentile multiplies to 7.000000000000001 in binary64 and takes index 7,
where the exact rule takes index 6. The differential harness in `lean/diff/`
reproduces that divergence set from the shipped code and reports it.

## Why the denominator is 100

`percentileIndex` is stated with the percentile as `num / 100`. That is not a
narrowing of the rule, it is the rule at the scale the product uses: every
percentile the product passes to `percentileIndex` is a hundredth (0.5, 0.1,
0.8, 0.9, 0.95), and every percentile on the differential grid is `k/100`.
Fixing the denominator at 100 keeps the whole specification in integer
arithmetic that core Lean discharges without Mathlib — and section 11 counts
CI build minutes as waste.
-/
namespace EpochLean

/-! ## Rule 1 — `percentileIndex`

Shipped code (`src/lib/estimation.ts:453-456`):

```ts
export function percentileIndex(length: number, percentile: number): number {
  if (length <= 0) return 0;
  return Math.min(length - 1, Math.max(0, Math.ceil(percentile * length) - 1));
}
```

The exact rule: the percentile is the rational `num / 100`, the product
`percentile * length` is exact, the ceiling is exact, and the two clamps are
exact.

The shipped `Math.max(0, ...)` needs no counterpart here: the ceiling of a
non-negative product is non-negative, so `Math.max(0, c - 1)` is `c - 1` in
the integers, which is what `Nat` subtraction gives (and `Nat` subtraction at
zero gives 0, which is also what `Math.max(0, -1)` gives). -/

/-- The exact ceiling of `p / 100`. -/
def ceil100 (p : Nat) : Nat := (p + 99) / 100

/-- `ceil100 p ≤ y` exactly when `p ≤ y * 100`.

This is the characterisation the whole percentile proof rests on: it turns a
question about a ceiling into a question about integers. -/
theorem ceil100_le_iff (p y : Nat) : ceil100 p ≤ y ↔ p ≤ y * 100 := by
  have h1 : (p + 99) / 100 ≤ y ↔ (p + 99) / 100 < y + 1 := by omega
  have h2 : (p + 99) / 100 < y + 1 ↔ p + 99 < (y + 1) * 100 :=
    Nat.div_lt_iff_lt_mul (by omega)
  constructor
  · intro h
    have h3 : p + 99 < (y + 1) * 100 := h2.mp (h1.mp h)
    omega
  · intro h
    have h3 : p + 99 < (y + 1) * 100 := by omega
    exact h1.mpr (h2.mpr h3)

/-- `y ≤ ceil100 p` exactly when `y * 100 ≤ p + 99`.

The other half of the characterisation, used where a lower bound on the
ceiling is needed. -/
theorem le_ceil100_iff (y p : Nat) : y ≤ ceil100 p ↔ y * 100 ≤ p + 99 := by
  have h : y ≤ (p + 99) / 100 ↔ y * 100 ≤ p + 99 :=
    Nat.le_div_iff_mul_le (k := 100) (by omega)
  exact h

/-- The ceiling of a hundredth never decreases as the numerator rises. -/
theorem ceil100_mono {p p' : Nat} (h : p ≤ p') : ceil100 p ≤ ceil100 p' := by
  have h2 : p + 99 ≤ p' + 99 := by omega
  exact Nat.div_le_div_right h2

/-- The exact nearest-rank (ceil-rank) percentile index.

`num / 100` is the percentile, `length` is the number of samples. The result
is clamped into `[0, length - 1]`, exactly as the shipped code clamps into
`[0, length - 1]` with `Math.min` and `Math.max`.

`length = 0` returns 0, exactly as the shipped guard `length <= 0` does. -/
def percentileIndex (length num : Nat) : Nat :=
  if length = 0 then 0
  else min (length - 1) (ceil100 (num * length) - 1)

/-- The index never leaves `[0, length - 1]`, for every percentile at all.

This is the two clamps, stated exactly. It holds for percentiles outside
`[0, 1]` too, which is why it needs no hypothesis on the percentile. -/
theorem percentileIndex_bounds (length num : Nat) (hlen : 1 ≤ length) :
    percentileIndex length num ≤ length - 1 := by
  have hl : length ≠ 0 := by omega
  simp only [percentileIndex, hl, ↓reduceIte]
  exact Nat.min_le_left _ _

/-- The index is never negative. -/
theorem percentileIndex_nonneg (length num : Nat) : 0 ≤ percentileIndex length num := by
  exact Nat.zero_le _

/-- The index never decreases as the percentile rises.

The percentile is the rational `num / 100`; the hypothesis is the comparison
at that scale, which is how a percentile scale is ordered. -/
theorem percentileIndex_mono (length num num' : Nat) (hlen : 1 ≤ length)
    (h : num ≤ num') :
    percentileIndex length num ≤ percentileIndex length num' := by
  have hprod : num * length ≤ num' * length := Nat.mul_le_mul h (Nat.le_refl length)
  have hc : ceil100 (num * length) ≤ ceil100 (num' * length) := ceil100_mono hprod
  have hl : length ≠ 0 := by omega
  simp only [percentileIndex, hl, ↓reduceIte]
  have hmin : min (length - 1) (ceil100 (num * length) - 1)
      ≤ min (length - 1) (ceil100 (num' * length) - 1) := by
    apply Nat.le_min.mpr
    constructor
    · exact Nat.min_le_left _ _
    · exact Nat.le_trans (Nat.min_le_right _ _) (by omega)
  exact hmin

/-- Percentile 0 takes index 0: the bottom of the sample. -/
theorem percentileIndex_zero (length : Nat) (hlen : 1 ≤ length) :
    percentileIndex length 0 = 0 := by
  have hl : length ≠ 0 := by omega
  have hc : ceil100 (0 * length) = 0 := by
    apply Nat.le_antisymm
    · exact (ceil100_le_iff _ _).mpr (by omega)
    · exact (le_ceil100_iff _ _).mpr (by omega)
  simp only [percentileIndex, hl, ↓reduceIte]
  rw [hc, Nat.zero_sub]
  exact Nat.min_eq_right (by omega)

/-- Percentile 1 takes index `length - 1`: the top of the sample. -/
theorem percentileIndex_one (length : Nat) (hlen : 1 ≤ length) :
    percentileIndex length 100 = length - 1 := by
  have hl : length ≠ 0 := by omega
  have hc : ceil100 (100 * length) = length := by
    apply Nat.le_antisymm
    · exact (ceil100_le_iff _ _).mpr (by omega)
    · exact (le_ceil100_iff _ _).mpr (by omega)
  simp only [percentileIndex, hl, ↓reduceIte]
  rw [hc]
  exact Nat.min_eq_left (by omega)

/-- With an even number of samples, the median takes the lower middle value.

`length = 2 * m` samples at the 50th percentile take index `m - 1`: the lower
of the two middle order statistics, not the upper one and not their average.
For the shipped grid this is `length = 10` at `percentile = 0.5` giving
index 4. -/
theorem percentileIndex_even_median (m : Nat) (hm : 1 ≤ m) :
    percentileIndex (2 * m) 50 = m - 1 := by
  have hl : 2 * m ≠ 0 := by omega
  have hprod : 50 * (2 * m) = 100 * m := by
    calc 50 * (2 * m) = (50 * 2) * m := (Nat.mul_assoc _ _ _).symm
      _ = 100 * m := by rfl
  have hc : ceil100 (50 * (2 * m)) = m := by
    rw [hprod]
    apply Nat.le_antisymm
    · exact (ceil100_le_iff _ _).mpr (by omega)
    · exact (le_ceil100_iff _ _).mpr (by omega)
  simp only [percentileIndex, hl, ↓reduceIte]
  rw [hc]
  exact Nat.min_eq_right (by omega)

/-! ## Rule 2 — the PERT risk level

Shipped code (`src/lib/estimation.ts:620-625`):

```ts
function computePertRiskLevel(optimistic: number, mostLikely: number, pessimistic: number) {
  const spread = (pessimistic - optimistic) / mostLikely;
  if (spread < 1.0) return "low";
  if (spread < 2.0) return "medium";
  return "high";
}
```

The exact rule. The spread is `(pessimistic - optimistic) / mostLikely`; with
the three inputs on one common denominator `d > 0` the `d` cancels, so the
spread is the exact rational `(p - o) / m`, and because `m > 0` the two
threshold tests are the integer tests `p - o < m` and `p - o < 2 * m`. No
division is needed at all.

A most-likely of zero is the degenerate case: the shipped code divides by
zero, so the comparison against `1.0` and `2.0` is false and it returns
"high". **Decision (engineering, 2026-11-28): "high" is the intended level.**
A most-likely of zero means the estimate has no central case, and "high" is
the conservative answer for a decision that schedules work — an estimate with
no central case must not look like the safest one. That decision is built
into `pertRiskLevel` itself, in the `m <= 0` branch. -/

/-- The three risk levels, ordered. -/
inductive RiskLevel where
  | low | medium | high
  deriving DecidableEq, Repr

/-- Rank of a risk level: `low < medium < high`. -/
def RiskLevel.rank : RiskLevel → Int
  | .low => 0 | .medium => 1 | .high => 2

/-- The rank of the risk level of the exact spread `s / m`.

`0` is "low", `1` is "medium", `2` is "high", matching the shipped
thresholds `spread < 1` and `spread < 2`. A non-positive `m` is the
degenerate zero-most-likely case and ranks "high". -/
def riskRank (s m : Int) : Int :=
  if m ≤ 0 then 2
  else if s < m then 0
  else if s < 2 * m then 1
  else 2

/-- The risk level of the exact spread `(p - o) / m`.

`p`, `o` and `m` are the numerators of the pessimistic, optimistic and
most-likely values on one common denominator; that denominator cancels in the
spread, so it is not a parameter. A non-positive `m` is the degenerate
zero-most-likely case and gives "high". -/
def pertRiskLevel (p o m : Int) : RiskLevel :=
  if m ≤ 0 then .high
  else if p - o < m then .low
  else if p - o < 2 * m then .medium
  else .high

/-- The rank of a risk level agrees with the rank function. -/
theorem pertRiskLevel_rank (p o m : Int) :
    (pertRiskLevel p o m).rank = riskRank (p - o) m := by
  by_cases h0 : m ≤ 0
  · have he : pertRiskLevel p o m = RiskLevel.high := by simp [pertRiskLevel, h0]
    rw [he]; simp [RiskLevel.rank, riskRank, h0]
  · by_cases h1 : p - o < m
    · have he : pertRiskLevel p o m = RiskLevel.low := by simp [pertRiskLevel, h0, h1]
      rw [he]; simp [RiskLevel.rank, riskRank, h0, h1]
    · by_cases h2 : p - o < 2 * m
      · have he : pertRiskLevel p o m = RiskLevel.medium := by simp [pertRiskLevel, h0, h1, h2]
        rw [he]; simp [RiskLevel.rank, riskRank, h0, h1, h2]
      · have he : pertRiskLevel p o m = RiskLevel.high := by simp [pertRiskLevel, h0, h1, h2]
        rw [he]; simp [RiskLevel.rank, riskRank, h0, h1, h2]

/-- The rank of a risk level is between 0 and 2. -/
theorem riskRank_bounds (s m : Int) : 0 ≤ riskRank s m ∧ riskRank s m ≤ 2 := by
  by_cases h0 : m ≤ 0
  · have h1 : riskRank s m = 2 := by simp [riskRank, h0]
    rw [h1]; simp
  · by_cases h1 : s < m
    · have h2 : riskRank s m = 0 := by simp [riskRank, h0, h1]
      rw [h2]; simp
    · by_cases h2 : s < 2 * m
      · have h3 : riskRank s m = 1 := by simp [riskRank, h0, h1, h2]
        rw [h3]; simp
      · have h3 : riskRank s m = 2 := by simp [riskRank, h0, h1, h2]
        rw [h3]; simp

/-- The rank of a risk level is at least "medium" once the spread reaches the
most-likely value. -/
theorem riskRank_ge_medium {s m : Int} (hm : 0 < m) (h : m ≤ s) : 1 ≤ riskRank s m := by
  have h0 : ¬ (m ≤ 0) := by omega
  by_cases h1 : s < m
  · omega
  · by_cases h2 : s < 2 * m
    · have h3 : riskRank s m = 1 := by simp [riskRank, h0, h1, h2]
      rw [h3]; simp
    · have h3 : riskRank s m = 2 := by simp [riskRank, h0, h1, h2]
      rw [h3]; simp

/-- The rank of a risk level is "high" once the spread reaches twice the
most-likely value. -/
theorem riskRank_eq_high {s m : Int} (hm : 0 < m) (h : 2 * m ≤ s) : riskRank s m = 2 := by
  have h0 : ¬ (m ≤ 0) := by omega
  by_cases h1 : s < m
  · omega
  · by_cases h2 : s < 2 * m
    · omega
    · simp [riskRank, h0, h1, h2]

/-- The risk level never decreases as the spread grows. -/
theorem riskRank_mono {s s' m : Int} (hm : 0 < m) (h : s ≤ s') :
    riskRank s m ≤ riskRank s' m := by
  have h0 : ¬ (m ≤ 0) := by omega
  by_cases h1 : s < m
  · have hb := (riskRank_bounds s' m).1
    have h2 : riskRank s m = 0 := by simp [riskRank, h0, h1]
    rw [h2]; exact hb
  · by_cases h2 : s' < m
    · omega
    · by_cases h3 : s < 2 * m
      · have hb := riskRank_ge_medium (s := s') hm (by omega)
        have h4 : riskRank s m = 1 := by simp [riskRank, h0, h1, h3]
        rw [h4]; exact hb
      · have hb := riskRank_eq_high (s := s') hm (by omega)
        have h4 : riskRank s m = 2 := by simp [riskRank, h0, h1, h3]
        rw [h4]; rw [hb]; omega

/-- The risk level never decreases as the spread grows. -/
theorem pertRiskLevel_mono {o m : Int} (hm : 0 < m) {s s' : Int} (h : s ≤ s') :
    (pertRiskLevel (o + s) o m).rank ≤ (pertRiskLevel (o + s') o m).rank := by
  have h1 : (o + s) - o = s := by omega
  have h2 : (o + s') - o = s' := by omega
  rw [pertRiskLevel_rank, pertRiskLevel_rank, h1, h2]
  exact riskRank_mono hm h

/-- A spread of exactly 1 is "medium", not "low". -/
theorem pertRiskLevel_spread_one (m : Int) (hm : 0 < m) :
    pertRiskLevel (m + m) m m = .medium := by
  have h0 : ¬ (m ≤ 0) := by omega
  have hp : m + m - m = m := by omega
  have h1 : ¬ (m < m) := by omega
  have h2 : m < 2 * m := by omega
  simp [pertRiskLevel, h0, hp, h1, h2]

/-- A spread of exactly 2 is "high", not "medium". -/
theorem pertRiskLevel_spread_two (m : Int) (hm : 0 < m) :
    pertRiskLevel (m + 2 * m) m m = .high := by
  have h0 : ¬ (m ≤ 0) := by omega
  have hp : m + 2 * m - m = 2 * m := by omega
  have h1 : ¬ (2 * m < m) := by omega
  simp [pertRiskLevel, h0, hp, h1]

/-- A most-likely of zero is "high".

This is the chosen answer for the degenerate input, stated as a theorem about
the rule itself: with the most-likely at or below zero the spread is not a
number, and the level is "high". -/
theorem pertRiskLevel_zero_mostLikely (p o : Int) : pertRiskLevel p o 0 = .high := by
  simp [pertRiskLevel]

/-- The shipped caller makes the most-likely positive.

This is the reachability fact behind the decision above: the zero-most-likely
case cannot be reached from `pertEstimate`, whose guard is
`0 < optimistic && optimistic <= mostLikely && mostLikely <= pessimistic`.
So the degenerate branch of `pertRiskLevel` is a decision about a rule, not
a description of live behaviour. -/
theorem pertEstimate_mostLikely_positive {optimistic mostLikely pessimistic : Int}
    (guard : 0 < optimistic ∧ optimistic ≤ mostLikely ∧ mostLikely ≤ pessimistic) :
    0 < mostLikely := by omega

/-! ## Rule 3 — the correction-factor clamp

Shipped code (`src/lib/calibration-factors.ts:9-19`):

```ts
export const MIN_RECORDS_PER_FACTOR = 3;
const MIN_FACTOR = 0.1;
const MAX_FACTOR = 3.0;
function roundFactor(value: number): number {
  return Math.round(Math.min(MAX_FACTOR, Math.max(MIN_FACTOR, value)) * 100) / 100;
}
```

The exact rule. The factor is carried in hundredths, so the clamp and the
round are integer arithmetic: clamp the value to `[1/10, 3]`, multiply by
100, round half up, and the result is an integer number of hundredths.

The hypothesis `0 < vDen` records the domain of the rule: the shipped value
is a ratio of positive hours, so its denominator is positive. -/

/-- The exact correction factor, in hundredths, for the value `vNum / vDen`.

`vDen > 0`. The clamp is to `[1/10, 3]` and the rounding is half up, exactly
as `Math.round(clamp * 100)` does for a positive value. -/
def factorHundredths (vNum vDen : Int) (_hden : 0 < vDen) : Int :=
  if 10 * vNum < vDen then 10
  else if vNum > 3 * vDen then 300
  else (200 * vNum + vDen) / (2 * vDen)

/-- The correction factor lies in `[0.1, 3.0]` after rounding.

In hundredths: the result is between 10 and 300 inclusive. This holds for
every input value, including values far outside the clamp range. -/
theorem factorHundredths_bounds (vNum vDen : Int) (hden : 0 < vDen) :
    10 ≤ factorHundredths vNum vDen hden ∧ factorHundredths vNum vDen hden ≤ 300 := by
  have hden2 : 0 < 2 * vDen := by omega
  by_cases hlo : 10 * vNum < vDen
  · simp [factorHundredths, hlo]
  · by_cases hhi : vNum > 3 * vDen
    · simp [factorHundredths, hlo, hhi]
    · have hmid : 10 * vNum ≥ vDen := by omega
      have hmid2 : vNum ≤ 3 * vDen := by omega
      have hscaled : 200 * vNum ≥ 20 * vDen := by omega
      have hge : 10 ≤ (200 * vNum + vDen) / (2 * vDen) := by
        apply (Int.le_ediv_iff_mul_le (c := 2 * vDen) hden2).mpr
        omega
      have hle : (200 * vNum + vDen) / (2 * vDen) ≤ 300 := by
        apply (Int.ediv_le_iff_le_mul (k := 2 * vDen) hden2).mpr
        omega
      simp [factorHundredths, hlo, hhi]
      exact ⟨hge, hle⟩

/-- Does a group of `n` records earn a factor?

Shipped rule (`src/lib/calibration-factors.ts:47`): a task-type group with
fewer than `MIN_RECORDS_PER_FACTOR = 3` records is skipped, so it gets no
factor at all. -/
def groupHasFactor (n : Nat) : Bool := decide (3 ≤ n)

/-- A group with fewer than three records gets no factor; three or more does. -/
theorem groupHasFactor_iff (n : Nat) :
    groupHasFactor n = true ↔ 3 ≤ n := by
  simp [groupHasFactor]

/-! ## Rule 4 — the PERT expected value

Shipped code (`src/lib/estimation.ts:43`):

```ts
const expected = (optimistic + 4 * mostLikely + pessimistic) / 6;
```

The expected value is the weighted mean `(o + 4m + p) / 6`. On a common
denominator `d > 0` that is `(O + 4M + P) / (6d)`, so "is the estimate between
the optimistic and the pessimistic value" is the integer question
`6 * O ≤ O + 4M + P ≤ 6 * P`. -/

/-- The numerator of the PERT expected value, on a common denominator. -/
def pertExpectedNumerator (o m p : Int) : Int := o + 4 * m + p

/-- The PERT estimate lies between the optimistic and the pessimistic value.

When `optimistic ≤ mostLikely ≤ pessimistic`, the weighted mean
`(optimistic + 4 * mostLikely + pessimistic) / 6` lies in that interval.
The statement is scaled by the positive denominator `6d`, so it is exact
integer arithmetic. -/
theorem pert_expected_between (o m p : Int)
    (h1 : o ≤ m) (h2 : m ≤ p) :
    6 * o ≤ pertExpectedNumerator o m p ∧ pertExpectedNumerator o m p ≤ 6 * p := by
  simp only [pertExpectedNumerator]
  constructor <;> omega

/-- The PERT expected value as an exact rational: numerator over `6 * d`.

`o`, `m`, `p` are the numerators of the three inputs on the common
denominator `d`, and the expected value is
`(optimistic + 4 * mostLikely + pessimistic) / 6 = (O + 4M + P) / (6d)`. -/
def pertExpectedRational (o m p d : Int) : Int × Int :=
  (pertExpectedNumerator o m p, 6 * d)

end EpochLean
