import EpochLean

/-!
# Planted counterexample: a `native_decide` proof that compiles

`PlantedNativeDecide.lean` shows `native_decide` rejecting a false claim.
This file shows the case that can enter a library unnoticed: a TRUE claim
"proved" by `native_decide`. It compiles, `lake build --wfail` would accept
it, and nothing in the source says the proof rests on the host binary. Only
the axiom audit shows it: the proof depends on the axiom the tactic
introduces, which is not in the allowed set, so `audit/verify-axioms.sh`
must reject it. On Lean 4.36.0 that axiom is reported under the proof's own
name (`<proof>._native.native_decide.ax_1_1`), so a gate that searched for
the name `Lean.ofReduceBool` would not see it. `check.sh` records that.

`native_decide` compiles a decision procedure to the host binary, so the
proof is checked by the compiler rather than by Lean's own kernel. For a rule
that decides dates and risk, that is not an accepted kind of proof.

This file is *not* part of the library build. Do not "fix" it by deleting the
audit line; it is the evidence that the gate has teeth.
-/

/-- A true claim (the exact rule gives 4 for ten samples at the 50th
percentile), proved by the host binary rather than by Lean's kernel. -/
theorem planted_native_even_median_is_lower :
    EpochLean.percentileIndex 10 50 = 4 := by
  native_decide

#print axioms planted_native_even_median_is_lower
