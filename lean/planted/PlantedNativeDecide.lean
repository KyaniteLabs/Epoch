import EpochLean

/-!
# Planted counterexample: `native_decide` on a false claim

The science lab's note on this card (comment 15458, item 3) requires the
planted counterexample to cover `native_decide` beside `sorry` and a planted
`axiom`. `PlantedNativeDecideCompiles.lean` covers the other half of that
case: a `native_decide` proof that compiles and that only the audit shows.

This file is deliberately broken. It is *not* part of the library build, and
`check.sh` asserts that it is caught for the right reason: `native_decide`
evaluates the claim, finds it false, and fails.

The claim is a closed instance of the one the card's theorem list forbids:
that the median of an even number of samples takes the *upper* middle value.
With ten samples the exact rule gives index 4; this claims 5. The claim has
no free variables, so `native_decide` can evaluate it. (A claim with a
universally quantified variable is rejected by `native_decide` before any
evaluation, for an unrelated reason; that would not show what this file
shows.)

`native_decide` compiles a decision procedure to the host binary, so a proof
it accepts is checked by the compiler rather than by Lean's own kernel. For a
rule that decides dates and risk, CI must not accept such a proof; a false
one fails here, and a true one is rejected by the axiom audit there.

Do not fix this file. It is the evidence that the gate has teeth.
-/

/-- The false claim, "decided" by the host binary rather than by Lean's
kernel: the median of ten samples takes the upper middle value, index 5.
The exact rule gives 4. -/
theorem planted_native_even_median_is_upper :
    EpochLean.percentileIndex 10 50 = 5 := by
  native_decide
