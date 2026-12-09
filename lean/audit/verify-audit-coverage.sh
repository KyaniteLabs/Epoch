#!/usr/bin/env bash
# The audit-coverage gate.
#
# The axiom audit (`audit/Audit.lean`) names the modules it covers. A module
# Lake built but the audit does not name is never audited, and the axiom gate
# would still pass: the hole is invisible from the audit log alone.
#
# This gate takes the audit log as its only argument and fails when:
#   - Lake built no modules (the build did not run), or
#   - the set of built modules differs from the audited module list, or
#   - an audited module has no summary line in the log.
#
# The built modules are read from the `.olean` files under
# `.lake/build/lib/lean`: Lake writes one per module of this package, and
# none for the package's dependencies.
set -euo pipefail
export LC_ALL=C

cd "$(dirname "$0")/.."

log="${1:-}"
audit="audit/Audit.lean"

if [ -z "$log" ] || [ ! -f "$log" ]; then
  echo "FAIL: usage: verify-audit-coverage.sh <audit-log>; the audit log is missing" >&2
  exit 1
fi
if [ ! -f "$audit" ]; then
  echo "FAIL: the audit file ${audit} is missing; the audit cannot be checked" >&2
  exit 1
fi

built="$(find .lake/build/lib/lean -name '*.olean' 2>/dev/null \
  | sed -e 's|^\.lake/build/lib/lean/||' -e 's|\.olean$||' -e 's|/|.|g' | sort -u)"
if [ -z "$built" ]; then
  echo "FAIL: no built modules under .lake/build/lib/lean; the build did not run" >&2
  exit 1
fi

audited_line="$(sed -n 's/^def auditedModules : List Name := \[\(.*\)\][[:space:]]*$/\1/p' "$audit")"
if [ -z "$audited_line" ]; then
  echo "FAIL: could not read the audited module list from ${audit}" >&2
  exit 1
fi
audited="$(printf '%s' "$audited_line" | tr -d '` ' | tr ',' '\n' | sort -u)"

if [ "$built" != "$audited" ]; then
  echo "FAIL: the audited module list differs from the modules Lake built" >&2
  echo "  built:   $(printf '%s' "$built" | tr '\n' ' ')" >&2
  echo "  audited: $(printf '%s' "$audited" | tr '\n' ' ')" >&2
  exit 1
fi

missing=0
while IFS= read -r module; do
  [ -z "$module" ] && continue
  if ! grep -Eq "^audited module ${module}: [0-9]+ constants\$" "$log"; then
    echo "FAIL: audited module ${module} has no summary line in ${log}; the audit did not cover it" >&2
    missing=1
  fi
done <<<"$audited"
if [ "$missing" -ne 0 ]; then
  exit 1
fi

count="$(grep -c -E "^'.*(depends on axioms|does not depend on any axioms)" "$log" || true)"
if [ "$count" -eq 0 ]; then
  echo "FAIL: the audit log ${log} names no audited constant" >&2
  exit 1
fi

echo "OK: the axiom audit covers every module Lake built ($(printf '%s' "$audited" | tr '\n' ' ')) and names ${count} constants."
