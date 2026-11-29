#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"
mkdir -p evidence

lake build --wfail

# Audit the production theorem set; accept only Lean's standard foundation.
axiom_log="evidence/axiom-audit.txt"
lake env lean audit/Audit.lean >"$axiom_log" 2>&1
if grep -E 'sorryAx|Lean\.ofReduceBool|plantedUpperMiddleMedian' "$axiom_log"; then
  echo "FAIL: production theorem audit found an untrusted proof dependency" >&2
  exit 1
fi

# The false upper-middle claim must fail under the normal warning-as-error build.
plant_log="evidence/planted-counterexample.txt"
if lake env lean -D warningAsError=true planted/PlantedSorry.lean >"$plant_log" 2>&1; then
  echo "FAIL: false upper-middle median claim unexpectedly compiled" >&2
  exit 1
fi
if ! grep -E 'sorry|unsolved goals|error:' "$plant_log" >/dev/null; then
  echo "FAIL: planted sorry failed for an unexpected reason; inspect $plant_log" >&2
  exit 1
fi
printf 'EXPECTED FAILURE: false upper-middle median theorem rejected; log: %s\n' "$plant_log"

# An axiom lets the false claim compile, but #print axioms must expose it.
axiom_log="evidence/planted-axiom-audit.txt"
lake env lean planted/PlantedAxiom.lean >"$axiom_log" 2>&1
if ! grep -q 'plantedUpperMiddleMedian' "$axiom_log"; then
  echo "FAIL: planted axiom was not exposed by the proof dependency audit" >&2
  exit 1
fi
printf 'EXPECTED DETECTION: planted axiom is visible in %s\n' "$axiom_log"

# native_decide must also fail to prove the same false claim.
native_log="evidence/planted-native-decide.txt"
if lake env lean planted/PlantedNativeDecide.lean >"$native_log" 2>&1; then
  echo "FAIL: native_decide proved the false upper-middle median claim" >&2
  exit 1
fi
if ! grep -E 'unsolved goals|error:' "$native_log" >/dev/null; then
  echo "FAIL: native_decide plant failed for an unexpected reason; inspect $native_log" >&2
  exit 1
fi
printf 'EXPECTED FAILURE: native_decide cannot prove the false upper-middle median theorem; log: %s\n' "$native_log"
