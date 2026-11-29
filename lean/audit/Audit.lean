import EpochLean

/-!
# Axiom audit

The science lab's note on this card (comment 15458, item 3) requires that the
CI job audits the axioms of the proved theorems, and that the planted
counterexample covers three cases: `sorry`, a planted `axiom`, and
`native_decide`.

This file prints the axiom dependencies of every theorem in `EpochLean`.
`lean/audit.sh` reads this output and fails when a theorem depends on
anything outside the standard set (`propext`, `Classical.choice`,
`Quot.sound`) or on `sorryAx` / `Lean.ofReduceBool` (the axiom
`native_decide` introduces).

Run it directly with:

    lake env lean audit/Audit.lean
-/

#print axioms EpochLean.ceil100_le_iff
#print axioms EpochLean.le_ceil100_iff
#print axioms EpochLean.ceil100_mono
#print axioms EpochLean.percentileIndex_bounds
#print axioms EpochLean.percentileIndex_nonneg
#print axioms EpochLean.percentileIndex_mono
#print axioms EpochLean.percentileIndex_zero
#print axioms EpochLean.percentileIndex_one
#print axioms EpochLean.percentileIndex_even_median
#print axioms EpochLean.riskRank_bounds
#print axioms EpochLean.riskRank_ge_medium
#print axioms EpochLean.riskRank_eq_high
#print axioms EpochLean.riskRank_mono
#print axioms EpochLean.pertRiskLevel_rank
#print axioms EpochLean.pertRiskLevel_mono
#print axioms EpochLean.pertRiskLevel_spread_one
#print axioms EpochLean.pertRiskLevel_spread_two
#print axioms EpochLean.pertRiskLevel_zero_mostLikely
#print axioms EpochLean.pertEstimate_mostLikely_positive
#print axioms EpochLean.factorHundredths_bounds
#print axioms EpochLean.groupHasFactor_iff
#print axioms EpochLean.pert_expected_between
