/**
 * #356.3 — estimate-from-context task classification.
 *
 * Minimal pairs: a real fix/patch task and a feature that merely mentions
 * patching/regressions must land in different categories, for negation, mixed
 * contexts, case and punctuation, without flattening true bugfix requests.
 */
import { describe, expect, it } from "vitest";
import { classifyContext, TASK_TYPES } from "./context-estimate.js";

// The exact reported context: a greenfield build that talks about patching.
const REPORTED =
  "Build single-segment video patching for greenfield YouTube app. " +
  "No regression (nothing exists to regress against). " +
  "Include an evaluation dataset and compare edit decisions against " +
  "manually-edited references.";

function typeOf(context: string): string {
  return classifyContext(context).taskType;
}

describe("classifyContext — explicit request and negation (#356.3)", () => {
  it("classifies the reported greenfield context as a feature, not a bugfix", () => {
    const r = classifyContext(REPORTED);
    expect(r.taskType).toBe("feature");
    expect(r.signals[0]).toBe("task_type_matched:feature");
    expect(r.confidence).toBeTypeOf("string");
  });

  it.each([
    ["bugfix", "Fix the video patching module so long uploads stop crashing"],
    ["bugfix", "Apply the patch for CVE-2025-1234 to the Ed25519 receipt verifier"],
    ["bugfix", "Hotfix: the Ed25519 receipt verifier accepts a forged signature"],
    ["bugfix", "Debug the greenfield build pipeline: it throws on long inputs"],
    ["bugfix", "The new uploader crashes on files over 2 GB with a null pointer exception"],
    ["bugfix", "Resolve the exception thrown by the patching step"],
    ["feature", "Add support for video patching in the exporter"],
    ["feature", "Build single-segment video patching for the greenfield YouTube app"],
    ["feature", "BUILD: single-segment video patching for a greenfield YouTube app"],
    ["feature", "Task: build regression evals for the agent harness"],
    ["feature", "- [ ] Create a new landing page for the pricing tiers"],
    ["feature", "Implement a new feature flag; also fix the broken regression test"],
    ["feature", "No new features needed here: just document the build"],
    ["bugfix", "No new features: the regression suite fails after the upgrade"],
    ["bugfix", "Tests fail after the upgrade — fix the regression in the ledger"],
    ["migration", "Migrate from Jest to vitest"],
    ["migration", "Upgrade the schema and backfill the ledger"],
    ["infrastructure", "Deploy the new service to prod with Terraform"],
    ["documentation", "Document the build step in the README"],
    ["design", "Redesign the settings UI"],
  ])("%j → %s", (expected, context) => {
    expect(typeOf(context)).toBe(expected);
  });

  it("a negated keyword does not count, a real one still does", () => {
    expect(typeOf("Build a new parser. No errors, no crashes.")).toBe("feature");
    expect(typeOf("New parser has no errors but crashes on empty input")).toBe("bugfix");
    expect(typeOf("Write docs without adding tests")).toBe("documentation");
    expect(typeOf("Write docs, and add tests for the parser")).toBe("documentation");
  });

  it("case and punctuation do not change the verdict", () => {
    for (const variant of [
      "build single-segment video patching for greenfield youtube app",
      "BUILD Single-Segment Video Patching For Greenfield YouTube App.",
      "  Build: single-segment video patching (greenfield YouTube app)",
    ]) {
      expect(typeOf(variant)).toBe("feature");
    }
    for (const variant of ["FIX the patching module", "fix: patching module crashes", "Fix — patching module crashes"]) {
      expect(typeOf(variant)).toBe("bugfix");
    }
  });

  it("returns a known category for empty and unrelated text", () => {
    for (const text of ["", "   ", "Lorem ipsum dolor sit amet"]) {
      expect(TASK_TYPES).toContain(typeOf(text));
    }
  });
});

describe("classifyContext — a fix asked for as the object of a feature verb (SE07-F143)", () => {
  it("the five measured regressions are bugfixes again", () => {
    for (const context of [
      "Add a fix for login crash",
      "Implement a fix for broken auth",
      "Ship a fix for issue #355",
      "Make a fix for timeouts",
      "Create a fix for memory leak",
    ]) {
      const r = classifyContext(context);
      expect(r.taskType, context).toBe("bugfix");
      expect(r.signals[0], context).toBe("task_type_matched:bugfix");
    }
  });

  it.each([
    "Fix login crash",
    "Add a hotfix for the login crash",
    "Implement a bugfix for the timeout in the uploader",
    "Create a patch for issue #355",
    "Add a quick fix to the auth flow",
    "Ship a fix that handles empty input",
    "Add a login crash fix for the uploader",
    "Add a small, targeted fix for the race in the scheduler",
    "Enable a fix for the race condition",
    "Task: Add a fix for login crash",
    "ADD A FIX FOR LOGIN CRASH",
    "- [ ] Build a patch for the exporter",
  ])("true fix request %j → bugfix", (context) => {
    expect(typeOf(context)).toBe("bugfix");
  });

  it.each([
    "Build a video patching feature",
    "Build a fix notification UI",
    "Add a fix notification",
    "Add a fix notification for the settings UI",
    "Add a login fix notification email",
    "Create a fix version bump workflow",
    "Build a patch pipeline for releases",
    "Implement a fix status badge on the dashboard",
    "Build a patching step for the exporter",
    REPORTED,
  ])("fix as a noun modifier, not the thing asked for: %j → feature", (context) => {
    expect(typeOf(context)).toBe("feature");
  });

  it("a fix in a later or negated clause is not what the verb asks for", () => {
    expect(typeOf("Build a login form; the fix for the crash ships separately")).toBe("feature");
    expect(typeOf("Add a feature flag, not a fix for the crash")).toBe("feature");
    expect(typeOf("Add a setting to disable the fix for the crash")).toBe("feature");
    expect(typeOf("Add no fix for the crash: it is intended behaviour")).toBe("feature");
    expect(typeOf("Build a new parser. No fix for the old one is needed.")).toBe("feature");
    expect(typeOf("Create a report of fixes for the release notes")).toBe("feature");
  });

  it("the object window is finite: more words than it admits fall back to the count", () => {
    // Five object words before the fix noun is one past FIX_OBJECT_WINDOW_WORDS.
    expect(typeOf("Add a tiny little quick small fix for the crash")).toBe("feature");
    expect(typeOf("Add a tiny little quick fix for the crash")).toBe("bugfix");
  });

  it("an ask for tests stays testing", () => {
    expect(typeOf("Add unit tests for login")).toBe("testing");
    expect(typeOf("Add tests for the fix to the login crash")).toBe("testing");
  });
});
