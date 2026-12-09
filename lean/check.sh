#!/usr/bin/env bash
# The gate the CI job runs: build, audit, and the planted counterexamples.
#
# Every check here fails closed. A step that did not run, or ran and printed
# nothing the gate recognises, fails the script rather than passing it.
set -euo pipefail

cd "$(dirname "$0")"
mkdir -p evidence

lake build --wfail

# 1. Audit every constant of every built module; accept only Lean's standard
#    foundation. verify-axioms.sh fails on an empty or unrecognised log;
#    verify-audit-coverage.sh fails when a built module was not audited.
axiom_log="evidence/axiom-audit.txt"
lake env lean audit/Audit.lean >"$axiom_log" 2>&1
bash audit/verify-axioms.sh <"$axiom_log"
bash audit/verify-audit-coverage.sh "$axiom_log"

# 2. Planted counterexamples. Each must be caught, and for the stated reason.

# 2a. `sorry`: the false upper-middle median claim must fail under the normal
#     warning-as-error build.
plant_log="evidence/planted-counterexample.txt"
if lake env lean -D warningAsError=true planted/PlantedSorry.lean >"$plant_log" 2>&1; then
  echo "FAIL: false upper-middle median claim unexpectedly compiled" >&2
  exit 1
fi
if ! grep -F 'declaration uses `sorry`' "$plant_log" >/dev/null; then
  echo "FAIL: planted sorry failed for an unexpected reason; inspect $plant_log" >&2
  exit 1
fi
printf 'EXPECTED FAILURE (sorry): ' && cat "$plant_log"

# 2b. A planted axiom lets the false claim compile; the axiom gate must reject
#     the proof that rests on it.
axiom_log="evidence/planted-axiom-audit.txt"
lake env lean planted/PlantedAxiom.lean >"$axiom_log" 2>&1
if bash audit/verify-axioms.sh <"$axiom_log" >/dev/null 2>&1; then
  echo "FAIL: the axiom gate accepted a proof resting on a planted axiom" >&2
  exit 1
fi
printf 'EXPECTED REJECTION (axiom): ' && cat "$axiom_log"

# 2c. The same plant under an ordinary name, in the production namespace. The
#     gate must still reject it. A gate that searched for known bad names
#     would pass it, which is why the gate compares against an allowed set.
prod_log="evidence/planted-production-axiom-audit.txt"
lake env lean planted/PlantedProductionAxiom.lean >"$prod_log" 2>&1
if bash audit/verify-axioms.sh <"$prod_log" >/dev/null 2>&1; then
  echo "FAIL: the axiom gate accepted a proof resting on an axiom under an ordinary name" >&2
  exit 1
fi
if grep -Eq 'sorryAx|Lean\.ofReduceBool|plantedUpperMiddleMedian' "$prod_log"; then
  echo "FAIL: the name-based pattern unexpectedly matched; this plant no longer shows the blind spot" >&2
  exit 1
fi
printf 'EXPECTED REJECTION (axiom under an ordinary name): ' && cat "$prod_log"

# 2d. `native_decide` on a false closed claim: it must evaluate the claim,
#     find it false, and fail.
native_log="evidence/planted-native-decide.txt"
if lake env lean planted/PlantedNativeDecide.lean >"$native_log" 2>&1; then
  echo "FAIL: native_decide proved the false upper-middle median claim" >&2
  exit 1
fi
if ! grep -F 'native_decide' "$native_log" >/dev/null || ! grep -Fx 'is false' "$native_log" >/dev/null; then
  echo "FAIL: native_decide plant failed for an unexpected reason; inspect $native_log" >&2
  exit 1
fi
printf 'EXPECTED FAILURE (native_decide, false claim): ' && cat "$native_log"

# 2e. `native_decide` on a TRUE claim compiles. Nothing but the audit shows
#     it, and the axiom gate must reject the axiom the tactic introduces.
native_true_log="evidence/planted-native-decide-compiles.txt"
lake env lean planted/PlantedNativeDecideCompiles.lean >"$native_true_log" 2>&1
if bash audit/verify-axioms.sh <"$native_true_log" >/dev/null 2>&1; then
  echo "FAIL: the axiom gate accepted a native_decide proof" >&2
  exit 1
fi
if grep -Eq 'sorryAx|Lean\.ofReduceBool|plantedUpperMiddleMedian' "$native_true_log"; then
  echo "NOTE: the name-based pattern matched this native_decide proof; the toolchain reports its axiom under a listed name"
fi
printf 'EXPECTED REJECTION (native_decide, true claim): ' && cat "$native_true_log"

echo "OK: build, axiom audit and all five planted counterexamples behaved as required"
