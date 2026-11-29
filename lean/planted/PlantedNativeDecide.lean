import EpochLean

/-!
# Planted counterexample: `native_decide`

The science lab's note on this card (comment 15458, item 3) requires the
planted counterexample to cover `native_decide` beside `sorry` and a planted
`axiom`.

This file is deliberately broken. It is *not* part of the library build, and
the axiom audit reports the `native_decide` axiom
(`Lean.ofReduceBool`), so the CI job can assert that the audit catches it.
`native_decide` compiles a decision procedure to the host binary, so its
proof is checked by the compiler's kernel rather than by Lean's own kernel —
a proof that CI must not accept for a rule that decides dates and risk.

The claim is the same false one as in `PlantedSorry.lean`: the median of an
even sample takes the upper middle value.

Do not fix this file. It is the evidence that the gate has teeth.
-/

/-- The false claim, "decided" by the host binary rather than by Lean's
kernel: the median of an even sample takes the upper middle value. -/
theorem planted_native_even_median_is_upper (m : Nat) (hm : 1 ≤ m) :
    EpochLean.percentileIndex (2 * m) 50 = m := by
  native_decide
