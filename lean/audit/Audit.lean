import EpochLean
import Main
import Lean

/-!
# Axiom audit

`check.sh` runs this file and pipes its output through `audit/verify-axioms.sh`,
which accepts only Lean's standard foundation (`propext`, `Classical.choice`,
`Quot.sound`) and fails on anything else, including an empty or unrecognised
log.

The audit keeps no list of theorem names. It asks the environment for every
constant whose declaring module is one of the package's modules, and prints
the axioms each depends on, in the `#print axioms` format. A theorem added to
the library is audited on its next build without anyone remembering to list
it. `audit/verify-audit-coverage.sh` checks the other side: that the audited
module list is exactly the set of modules Lake built, and that each appears
in the log.

Output, one summary line per audited module and one line per constant:

    audited module EpochLean: 118 constants
    'EpochLean.foo' depends on axioms: [propext, Classical.choice, Quot.sound]
    'EpochLean.bar' does not depend on any axioms
-/

open Lean Elab Command

/-- The modules this audit covers: the package's library and its executable,
the two roots named in `lakefile.toml`. `audit/verify-audit-coverage.sh` fails
when Lake built a module that is not in this list, and when a module in this
list has no summary line in the log. -/
def auditedModules : List Name := [`EpochLean, `Main]

run_cmd do
  let env ← getEnv
  let mut counts : List (Name × Nat) := auditedModules.map (·, 0)
  let mut names : Array Name := #[]
  for (n, _) in env.constants.toList do
    match env.getModuleIdxFor? n with
    | some idx =>
      if let some mod := auditedModules.find? (· == env.header.moduleNames[idx.toNat]!) then
        names := names.push n
        counts := counts.map fun (m, c) => if m == mod then (m, c + 1) else (m, c)
    | none => pure ()
  for (mod, count) in counts do
    logInfo m!"audited module {mod}: {count} constants"
  for n in names.qsort Name.lt do
    let axs ← collectAxioms n
    if axs.isEmpty then
      logInfo m!"'{n}' does not depend on any axioms"
    else
      logInfo m!"'{n}' depends on axioms: {axs.qsort Name.lt |>.map MessageData.ofConstName |>.toList}"
