#!/usr/bin/env bash
# The axiom gate.
#
# Reads an axiom audit log — the output of `lake env lean <audit file>` — on
# stdin, and fails when it names any axiom outside Lean's standard
# foundation.
#
# The log has one summary line per audited module, then one line per audited
# constant, in one of two forms:
#
#     audited module EpochLean: 118 constants
#     'EpochLean.foo' depends on axioms: [propext, Classical.choice, Quot.sound]
#     'EpochLean.foo' does not depend on any axioms
#
# The standard set is propext, Classical.choice and Quot.sound. Anything else
# is a defect: `sorryAx` from a `sorry`, the axiom `native_decide` introduces,
# and any axiom somebody plants to make a false statement compile.
#
# The gate compares against the ALLOWED SET rather than searching for a list
# of bad names. That distinction is the whole point: a gate that looks for
# `sorryAx` and one known axiom name passes anything else, so a plant slips
# through by being called something ordinary. On Lean 4.36.0 the axiom of a
# `native_decide` proof is reported as `<proof>._native.native_decide.ax_1_1`,
# so even the name `Lean.ofReduceBool` finds nothing. This gate cannot be
# fooled by the name of the plant.
#
# It also fails on an empty log and on any line it does not recognise, so a
# gate that did not run cannot be mistaken for a gate that passed.
set -euo pipefail

ALLOWED='^(propext|Classical\.choice|Quot\.sound)$'

log="$(cat)"

if [ -z "${log//[[:space:]]/}" ]; then
  echo "FAIL: the axiom audit produced no output; the audit did not run" >&2
  exit 1
fi

rejected=""

while IFS= read -r line; do
  if [ -z "${line//[[:space:]]/}" ]; then
    continue
  fi
  case "$line" in
    *"depends on axioms: ["*"]")
      list="${line#*depends on axioms: [}"
      list="${list%]}"
      IFS=',' read -r -a names <<<"$list"
      for name in "${names[@]}"; do
        name="$(printf '%s' "$name" | tr -d '[:space:]')"
        [ -z "$name" ] && continue
        if ! printf '%s' "$name" | grep -Eq "$ALLOWED"; then
          rejected="${rejected}${name}"$'\n'
        fi
      done
      ;;
    *"does not depend on any axioms"*)
      ;;
    "audited module "*" constants")
      ;;
    *)
      echo "FAIL: unrecognised line in the axiom audit: ${line}" >&2
      exit 1
      ;;
  esac
done <<<"$log"

if [ -n "$rejected" ]; then
  echo "FAIL: the axiom audit names axioms outside Lean's standard foundation:" >&2
  printf '%s' "$rejected" | sort -u | sed 's/^/  /' >&2
  exit 1
fi

echo "OK: every audited constant depends only on the standard axioms."
