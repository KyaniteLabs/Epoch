import EpochLean

/-!
# Planted counterexample: an axiom in the PRODUCTION library, under an
# ordinary name.

The science lab's note on this card (comment 15458, item 3) requires the
planted counterexample to cover a planted `axiom` beside `sorry` and
`native_decide`. `PlantedAxiom.lean` covers that. This file covers the harder
case that a name-based gate would miss.

`lean/audit/verify-axioms.sh` is the gate: it rejects any axiom outside
`{propext, Classical.choice, Quot.sound}`. A gate that instead searched for
the names `sorryAx` and `plantedUpperMiddleMedian` would pass this file,
because the axiom here is called `someOtherUntrustedAxiom` and no name-based
pattern would match it.

The axiom asserts the false claim (the median of an even sample takes the
UPPER middle value), and a theorem in the production namespace is proved from
it. The file compiles, so only the audit line below shows what the proof
rests on. `lean/check.sh` pipes that line through the gate, which must reject
it, and confirms that the old name-based pattern would have let it through.

Do not fix this file. It is the evidence that the gate has teeth.
-/
namespace EpochLean
namespace PlantCheck

/-- The planted axiom, under a name no name-based pattern would look for. -/
axiom someOtherUntrustedAxiom (m : Nat) (hm : 1 ≤ m) :
    percentileIndex (2 * m) 50 = m

/-- A theorem in the production namespace that depends on the planted axiom.
This is what the audit reads: a production theorem resting on an axiom that
is not one of Lean's standard three. -/
theorem planted_production_depends_on_axiom (m : Nat) (hm : 1 ≤ m) :
    percentileIndex (2 * m) 50 = m := by
  exact someOtherUntrustedAxiom m hm

#print axioms planted_production_depends_on_axiom

end PlantCheck
end EpochLean
