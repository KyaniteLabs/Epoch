import EpochLean

/-!
# Planted counterexample: `sorry`

The science lab's note on this card (comment 15458, item 3) requires the
planted counterexample to cover `sorry` as well as a planted `axiom` and
`native_decide`.

This file is deliberately broken. It is *not* part of the library build
(`lakefile.toml` does not list it as a target and it lives outside the
library root), and `lean/audit.sh` and the CI job assert that it is caught:
`lake build --wfail` rejects it, because `sorry` is a warning that `--wfail`
turns into an error, and the axiom audit reports `sorryAx`.

The false statement is the one the card's theorem list forbids: that the
median of an even number of samples takes the *upper* middle value. The exact
rule takes the lower one, index `m - 1` for `2 * m` samples.

Do not fix this file. It is the evidence that the gate has teeth.
-/

/-- The false claim: the median of an even sample takes the upper middle
value, index `m` for `2 * m` samples. The exact rule takes `m - 1`. -/
theorem planted_sorry_even_median_is_upper (m : Nat) (hm : 1 ≤ m) :
    EpochLean.percentileIndex (2 * m) 50 = m := by
  sorry
