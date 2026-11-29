import EpochLean

/-!
# Planted counterexample: a planted `axiom`

The science lab's note on this card (comment 15458, item 3) requires the
planted counterexample to cover a planted `axiom` beside `sorry` and
`native_decide`.

This file is deliberately broken. It is *not* part of the library build, and
the axiom audit reports the planted axiom by name, so the CI job can assert
that the audit catches it.

The claim is the same false one as in `PlantedSorry.lean`: the median of an
even sample takes the upper middle value. Here it is "proved" from an axiom
that simply asserts it, so the file compiles but the audit shows the proof
rests on `plantedUpperMiddleMedian`.

Do not fix this file. It is the evidence that the gate has teeth.
-/

/-- The planted axiom: the median of an even sample takes the upper middle
value. It is false; the exact rule takes the lower one. -/
axiom plantedUpperMiddleMedian (m : Nat) (hm : 1 ≤ m) :
    EpochLean.percentileIndex (2 * m) 50 = m

/-- The false claim, "proved" from the planted axiom. -/
theorem planted_axiom_even_median_is_upper (m : Nat) (hm : 1 ≤ m) :
    EpochLean.percentileIndex (2 * m) 50 = m := by
  exact plantedUpperMiddleMedian m hm

#print axioms planted_axiom_even_median_is_upper
