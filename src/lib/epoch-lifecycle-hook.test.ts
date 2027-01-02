import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	constants,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmSync,
	rmdirSync,
	statSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

// ---------------------------------------------------------------------------
// Integration coverage for scripts/epoch-lifecycle-hook.mjs — the supported
// agent-lifecycle hook. The hook must keep producing estimate/actual pairs
// after the Epoch checkout moves (the 2026-05 regression: the old hook
// hardcoded ~/workspaces/kyanite-labs/Epoch/dist/index.js and every call
// failed `Cannot find module` while only estimate_failed JSON lines were
// logged), and it must fail loudly when a configured CLI path is wrong.
//
// Ported from the qualified candidate bridge (card t_39b11886): exact-owner
// binding, the Kimi hold, and the version/integrity pin. The last describe
// reproduces the qualification's 16 fixture groups against this hook.
// ---------------------------------------------------------------------------

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const HOOK_SOURCE_PATH = join(REPO_ROOT, "scripts", "epoch-lifecycle-hook.mjs");
const HOOK_SOURCE = readFileSync(HOOK_SOURCE_PATH, "utf8");
const DIST_ENTRY = join(REPO_ROOT, "dist", "index.js");
const PACKAGE_JSON = JSON.parse(
	readFileSync(join(REPO_ROOT, "package.json"), "utf8"),
) as { name: string; version: string; bin: { epoch: string } };
const PACKAGE_VERSION = PACKAGE_JSON.version;

const PIN_BLOCK = /\/\* runtime-pin:begin \*\/[\s\S]*?\/\* runtime-pin:end \*\//;
const HOLD_LINE = "const KIMI_NATIVE_CONTRACT_VERIFIED = false;";
const KIMI = "kimi_code_cli";
const STUB_VERSION = "0.0.0-fixture";

type Event = Record<string, unknown>;
type Payload = Record<string, unknown>;
interface RuntimePin {
	name: string;
	version: string;
	files: Record<string, string>;
}

const tempRoots: string[] = [];

/**
 * The hook refuses a runtime whose every ancestor up to / is not owned by
 * root or the current user and not group/other-writable (Security round 2,
 * R4). Linux /tmp is 1777 — and test-setup.ts puts the hermetic HOME there —
 * and a checkout's own directories may be group-writable under umask 002, so
 * fixtures live under the first base whose chain is clean; when none is, the
 * failure names the ancestor rather than skipping. The dedicated base sits in
 * the account's home (os.userInfo, not the overridden $HOME), is created 0755
 * and removed when empty.
 */
const DEDICATED_BASE = join(userInfo().homedir, ".epoch-hook-tests");
const TEMP_BASE = (() => {
	const self = process.getuid?.();
	const ancestorProblem = (dir: string): string | null => {
		for (let d = dir; ; d = dirname(d)) {
			const st = statSync(d);
			if (self !== undefined && st.uid !== 0 && st.uid !== self)
				return `owned by uid ${st.uid}: ${d}`;
			if ((st.mode & 0o022) !== 0) return `writable by group or others: ${d}`;
			if (dirname(d) === d) return null;
		}
	};
	const problems: string[] = [];
	for (const candidate of [tmpdir(), DEDICATED_BASE]) {
		try {
			mkdirSync(candidate, { recursive: true });
			// Only the directory this file created is chmodded.
			if (candidate === DEDICATED_BASE) chmodSync(candidate, 0o755);
			const real = realpathSync(candidate);
			const problem = ancestorProblem(real);
			if (!problem) return real;
			problems.push(`${real}: ${problem}`);
		} catch (err) {
			problems.push(`${candidate}: ${String(err)}`);
		}
	}
	throw new Error(`no temp base with a clean ancestor chain: ${problems.join("; ")}`);
})();

function tempRoot(prefix: string): string {
	const root = mkdtempSync(join(TEMP_BASE, prefix));
	chmodSync(root, 0o755);
	tempRoots.push(root);
	return root;
}

/** mkdir -p, with every level below the temp base at 0755 (a runtime ancestor). */
function mkdirTrusted(dir: string): void {
	mkdirSync(dir, { recursive: true });
	for (let d = dir; d !== TEMP_BASE && d.startsWith(TEMP_BASE); d = dirname(d))
		chmodSync(d, 0o755);
}

function sha256(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function readJsonl(path: string): Event[] {
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.split("\n")
		.filter((line) => line.trim() !== "")
		.map((line) => JSON.parse(line) as Event);
}

function lastEvent(events: Event[]): Event {
	const last = events[events.length - 1];
	if (!last) throw new Error("no events were logged");
	return last;
}

function hookEnv(home: string, dataDir: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
	env["EPOCH_DATA_DIR"] = dataDir;
	delete env["EPOCH_BIN"];
	delete env["EPOCH_LIFECYCLE_OPTIMISTIC_HOURS"];
	delete env["EPOCH_LIFECYCLE_MOST_LIKELY_HOURS"];
	delete env["EPOCH_LIFECYCLE_PESSIMISTIC_HOURS"];
	delete env["EPOCH_LIFECYCLE_SESSION_TTL_HOURS"];
	delete env["EPOCH_TELEMETRY"];
	delete env["EPOCH_TELEMETRY_ENDPOINT"];
	delete env["EPOCH_TELEMETRY_SUBMIT_FORCE"];
	delete env["EPOCH_TELEMETRY_SUBMIT_INTERVAL_HOURS"];
	return env;
}

function runHook(
	hookPath: string,
	env: NodeJS.ProcessEnv,
	payload: Payload,
	args: string[] = [],
) {
	return spawnSync(process.execPath, [hookPath, ...args], {
		input: JSON.stringify(payload),
		env,
		encoding: "utf8",
		timeout: 120_000,
	});
}

function writeTrusted(path: string, content: string, mode = 0o644): void {
	// Directories too: under umask 002 a fresh directory is 0775, which the
	// hook's custody check refuses, as it refuses 0664 files — and (R4) every
	// ancestor of the package root up to / must be clean as well.
	mkdirTrusted(dirname(path));
	writeFileSync(path, content);
	chmodSync(path, mode);
}

const CLAIM_LINK = "linkSync(temp, sessionFile);";
const PUTBACK_LINK = "linkSync(closingFile, sessionFile);";
const NO_HARD_LINKS_THROW =
	'throw Object.assign(new Error("fixture: filesystem without hard links"), { code: "EPERM" });';

/**
 * A copy of the hook, optionally with the Kimi hold lifted (the qualification's
 * future-contract fixture), the runtime pin replaced by a fixture pin, a
 * hard-link call made to fail the way a filesystem without hard links answers
 * it (EPERM), and/or one block injected right after an exact line of the
 * source — what another process would do in the gap between a read and the
 * mutation that follows it (Security round 3, R6). Each substitution must
 * actually change the text, so a renamed constant, a dropped pin block or a
 * moved anchor fails here instead of silently testing the wrong hook.
 */
function writeHook(
	dir: string,
	options: {
		liftKimiHold?: boolean;
		pin?: RuntimePin;
		noHardLinks?: "claim" | "put-back" | "all";
		/** A block run where the anchor stands: after it, or before it. */
		interleave?:
			| { anchor: string; injected: string; before?: boolean }
			| Array<{ anchor: string; injected: string; before?: boolean }>;
		/** One exact line replaced by another — a call made to fail where it stands. */
		substitute?: { line: string; replacement: string } | Array<{ line: string; replacement: string }>;
	} = {},
): string {
	mkdirSync(dir, { recursive: true });
	let source = HOOK_SOURCE;
	if (options.liftKimiHold) {
		expect(source).toContain(HOLD_LINE);
		source = source.replace(
			HOLD_LINE,
			"const KIMI_NATIVE_CONTRACT_VERIFIED = true;",
		);
	}
	if (options.pin) {
		expect(source).toMatch(PIN_BLOCK);
		source = source.replace(
			PIN_BLOCK,
			`/* runtime-pin:begin */${JSON.stringify(options.pin, null, "	")}/* runtime-pin:end */`,
		);
	}
	if (options.noHardLinks) {
		const lines =
			options.noHardLinks === "claim"
				? [CLAIM_LINK]
				: options.noHardLinks === "put-back"
					? [PUTBACK_LINK]
					: [CLAIM_LINK, PUTBACK_LINK];
		for (const line of lines) {
			expect(source.split(line)).toHaveLength(2);
			source = source.replace(line, NO_HARD_LINKS_THROW);
		}
	}
	for (const { line, replacement } of [options.substitute ?? []].flat()) {
		expect(source.split(line)).toHaveLength(2);
		expect(line).not.toBe(replacement);
		source = source.replace(line, replacement);
	}
	for (const { anchor, injected, before } of [options.interleave ?? []].flat()) {
		expect(source.split(anchor)).toHaveLength(2);
		source = source.replace(
			anchor,
			before ? `${injected}\n${anchor}` : `${anchor}\n${injected}`,
		);
	}
	const hookPath = join(dir, "epoch-lifecycle-hook.mjs");
	writeFileSync(hookPath, source);
	return hookPath;
}

/** The pin the hook would carry for exactly these bytes. */
function pinFor(root: string): RuntimePin {
	const manifest = JSON.parse(
		readFileSync(join(root, "package.json"), "utf8"),
	) as { name: string; version: string };
	const files: Record<string, string> = {
		"package.json": sha256(join(root, "package.json")),
	};
	const walk = (dir: string, rel: string) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const abs = join(dir, entry.name);
			const relPath = rel ? `${rel}/${entry.name}` : entry.name;
			if (entry.isDirectory()) walk(abs, relPath);
			else files[relPath] = sha256(abs);
		}
	};
	walk(join(root, "dist"), "dist");
	return { name: manifest.name, version: manifest.version, files };
}

/**
 * A stub @kyanitelabs/epoch package: package.json with the real name and
 * bin shape, a dist/ tree that answers pert-estimate and --version, and a
 * record of every invocation (argv, the EPOCH_/HOME/PATH variables it saw,
 * and its cwd).
 */
function installStubRuntime(
	root: string,
	callsPath: string,
	options: {
		versionOutput?: string;
		pertDelayMs?: number;
		recordDelayMs?: number;
		recordExit?: number;
		/** pert-estimate answers synthetic-id-1, -2, … instead of one fixed id. */
		distinctEstimateIds?: boolean;
		/** record-actual exits with this code on its first call only. */
		recordExitOnce?: number;
		/**
		 * The real CLI's one-actual rule: a second actual for an estimate is
		 * refused with exit 2 and the sentence from tool-registry.ts.
		 */
		oneActualRule?: boolean;
	} = {},
): void {
	const distinct = Boolean(options.distinctEstimateIds);
	const exit = Number(options.recordExit ?? 0);
	const exitOnce = Number(options.recordExitOnce ?? 0);
	const oneActual = Boolean(options.oneActualRule);
	const cli = [
		'const fs = require("node:fs");',
		'const path = require("node:path");',
		"const args = process.argv.slice(2);",
		'const seen = Object.keys(process.env)',
		'	.filter((k) => k.startsWith("EPOCH_") || k === "HOME" || k === "PATH")',
		"	.sort();",
		`const callsPath = ${JSON.stringify(callsPath)};`,
		'const recordedPath = path.join(path.dirname(callsPath), "recorded.txt");',
		'fs.appendFileSync(callsPath, JSON.stringify({ args, env: seen, cwd: process.cwd() }) + "\\n");',
		"// Calls logged before this one; this call is already logged above.",
		'const prior = (name) =>',
		'	fs.readFileSync(callsPath, "utf8")',
		'		.split("\\n")',
		'		.filter((line) => line.includes(JSON.stringify(name))).length - 1;',
		"const answer = () => {",
		'	if (args[0] === "pert-estimate") {',
		`		const id = ${distinct ? '`synthetic-id-${prior("pert-estimate") + 1}`' : '"synthetic-id"'};`,
		'		process.stdout.write(JSON.stringify({ data: { feedbackRef: id, expected: 1 } }) + "\\n");',
		"	}",
		'	if (args[0] === "--version")',
		`		process.stdout.write(${JSON.stringify(`${options.versionOutput ?? STUB_VERSION}\n`)});`,
		'	if (args[0] === "record-actual") {',
		'		const id = args[args.indexOf("--estimate-id") + 1];',
		`		if (${exit} !== 0) process.exit(${exit});`,
		`		if (${exitOnce} !== 0 && prior("record-actual") === 0) process.exit(${exitOnce});`,
		`		if (${oneActual}) {`,
		'			const recorded = fs.existsSync(recordedPath)',
		'				? fs.readFileSync(recordedPath, "utf8").split("\\n")',
		'				: [];',
		"			if (recorded.includes(id)) {",
		'				process.stderr.write(JSON.stringify({ ok: false, error: { isError: true, message: "An actual for estimate " + id + " already exists. Each estimate can only have one actual." } }) + "\\n");',
		"				process.exit(2);",
		"			}",
		'			fs.appendFileSync(recordedPath, id + "\\n");',
		"		}",
		'		process.stdout.write(JSON.stringify({ ok: true, data: { recorded: true } }) + "\\n");',
		"	}",
		"};",
		`const delay = args[0] === "pert-estimate" ? ${Number(options.pertDelayMs ?? 0)} : args[0] === "record-actual" ? ${Number(options.recordDelayMs ?? 0)} : 0;`,
		"if (delay > 0) setTimeout(answer, delay); else answer();",
	].join("\n");
	writeTrusted(
		join(root, "package.json"),
		JSON.stringify(
			{
				name: "@kyanitelabs/epoch",
				version: STUB_VERSION,
				bin: { epoch: "dist/index.js" },
			},
			null,
			"\t",
		),
	);
	writeTrusted(join(root, "dist", "index.js"), cli);
	writeTrusted(join(root, "dist", "chunk-fixture.js"), "// fixture chunk\n");
}

let sharedNodeModules: string | undefined;

/**
 * The repository's node_modules as a copy under the clean temp base, every
 * directory 0755 and every file 0644 (an executable keeps its x bit). The
 * hook custody-checks every node_modules on the package root's path (Security
 * round 3, R5), and the checkout's own chain is group-writable under umask
 * 002, so the real CLI's dependencies are linked from here. Made once per
 * run; removed with the other temp roots.
 */
function trustedNodeModules(): string {
	if (sharedNodeModules) return sharedNodeModules;
	const target = join(tempRoot("epoch-hook-nm-"), "node_modules");
	cpSync(join(REPO_ROOT, "node_modules"), target, {
		recursive: true,
		verbatimSymlinks: true,
		mode: constants.COPYFILE_FICLONE,
	});
	const normalize = (dir: string) => {
		chmodSync(dir, 0o755);
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const abs = join(dir, entry.name);
			if (entry.isSymbolicLink()) continue;
			if (entry.isDirectory()) normalize(abs);
			else if (entry.isFile())
				chmodSync(abs, statSync(abs).mode & 0o100 ? 0o755 : 0o644);
		}
	};
	normalize(target);
	sharedNodeModules = target;
	return target;
}

/**
 * The real built CLI as a moved package: dist/ copied (mode 0644 so the trust
 * check passes under any umask), the repository's package.json, and data/
 * linked so the CLI finds its supplementary data the way an install does.
 */
function installRealRuntime(root: string): void {
	mkdirTrusted(root);
	cpSync(join(REPO_ROOT, "dist"), join(root, "dist"), { recursive: true });
	for (const entry of readdirSync(join(root, "dist"))) {
		chmodSync(join(root, "dist", entry), 0o644);
	}
	chmodSync(join(root, "dist"), 0o755);
	writeTrusted(
		join(root, "package.json"),
		readFileSync(join(REPO_ROOT, "package.json"), "utf8"),
	);
	// The CLI runs from its own package root, so its bare imports must resolve
	// from there: link a custody-clean node_modules and the repository's data/
	// into the copy.
	symlinkSync(trustedNodeModules(), join(root, "node_modules"), "dir");
	symlinkSync(join(REPO_ROOT, "data"), join(root, "data"), "dir");
}

/**
 * Simulate the checkout move: the old hardcoded path
 * (~/workspaces/kyanite-labs/Epoch) does not exist, the checkout is at
 * ~/workspaces/Epoch, and the hook script itself lives outside the repo so
 * its own `../dist` candidate cannot mask discovery. The hook copy carries the
 * pin for exactly the moved package's bytes.
 */
function makeMovedCheckoutHome(): {
	home: string;
	hookPath: string;
	dataDir: string;
} {
	const home = tempRoot("epoch-hook-home-");
	const moved = join(home, "workspaces", "Epoch");
	installRealRuntime(moved);
	const pin = pinFor(moved);
	const hookPath = writeHook(join(home, "hook"), { pin });
	return { home, hookPath, dataDir: join(home, ".epoch") };
}

// --- receipts -------------------------------------------------------------

function receiptPath(dataDir: string, sessionId: string): string {
	return join(dataDir, "agent-lifecycle", `active-${sessionId}.json`);
}

function writeReceipt(dataDir: string, sessionId: string, receipt: Payload) {
	mkdirSync(join(dataDir, "agent-lifecycle"), { recursive: true });
	writeFileSync(receiptPath(dataDir, sessionId), JSON.stringify(receipt, null, 2));
}

function readReceipt(dataDir: string, sessionId: string): string {
	return readFileSync(receiptPath(dataDir, sessionId), "utf8");
}

function ageReceipt(dataDir: string, sessionId: string, hoursAgo: number) {
	const path = receiptPath(dataDir, sessionId);
	const receipt = JSON.parse(readFileSync(path, "utf8")) as {
		startedAt: string;
	};
	receipt.startedAt = new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
	writeFileSync(path, JSON.stringify(receipt, null, 2));
}

// --- payloads ---------------------------------------------------------------

function kimiStop(home: string, overrides: Payload = {}): Payload {
	return {
		hook_event_name: "Stop",
		session_id: "fixture-main",
		cwd: home,
		client_type: KIMI,
		agent_id: "main",
		...overrides,
	};
}

function kimiPrompt(sessionId: string, cwd: string, overrides: Payload = {}): Payload {
	return {
		hook_event_name: "UserPromptSubmit",
		session_id: sessionId,
		cwd,
		client_type: KIMI,
		prompt: "synthetic task requiring a new estimate",
		...overrides,
	};
}

/** Codex's documented payload: no client_type, no agent_id on a main Stop. */
function codexPayload(eventName: string, sessionId: string, cwd: string): Payload {
	return { hook_event_name: eventName, session_id: sessionId, cwd };
}

function assertNothingRecorded(events: Event[]): void {
	for (const name of [
		"session_started",
		"session_recorded",
		"record_actual_failed",
		"estimate_failed",
	]) {
		expect(events.map((event) => event["event"])).not.toContain(name);
	}
}

// --- fixtures ---------------------------------------------------------------

/** The qualification's ownership fixture: a fresh Kimi receipt, no runtime. */
function ownershipFixture(liftKimiHold = true): {
	home: string;
	dataDir: string;
	hookPath: string;
	env: NodeJS.ProcessEnv;
	log: string;
} {
	const home = tempRoot("epoch-hook-owner-");
	const dataDir = join(home, ".epoch");
	const hookPath = writeHook(join(home, "hook"), { liftKimiHold });
	writeReceipt(dataDir, "fixture-main", {
		estimateId: "fixture-not-real",
		sessionId: "fixture-main",
		cwd: home,
		startedAt: new Date().toISOString(),
		lifecycleClient: "kimi",
	});
	return {
		home,
		dataDir,
		hookPath,
		env: hookEnv(home, dataDir),
		log: join(dataDir, "agent-lifecycle.log"),
	};
}

/** A stub runtime at ~/workspaces/Epoch and a hook pinned to it. */
function runtimeFixture(
	options: { explicit?: string | true | ((home: string) => string); hold?: "production" } = {},
): {
	home: string;
	dataDir: string;
	hookPath: string;
	env: NodeJS.ProcessEnv;
	stubRoot: string;
	callsPath: string;
	log: string;
} {
	const home = tempRoot("epoch-hook-runtime-");
	const dataDir = join(home, "data");
	const callsPath = join(home, "calls.jsonl");
	const stubRoot = join(home, "workspaces", "Epoch");
	installStubRuntime(stubRoot, callsPath);
	const hookPath = writeHook(join(home, "hook"), {
		liftKimiHold: options.hold !== "production",
		pin: pinFor(stubRoot),
	});
	const env = hookEnv(home, dataDir);
	if (options.explicit !== undefined) {
		const explicit = options.explicit;
		env["EPOCH_BIN"] =
			explicit === true
				? join(stubRoot, "dist", "index.js")
				: typeof explicit === "function"
					? explicit(home)
					: explicit;
	}
	return { home, dataDir, hookPath, env, stubRoot, callsPath, log: join(dataDir, "agent-lifecycle.log") };
}

function calls(path: string): Array<{ args: string[]; env: string[]; cwd: string }> {
	return readJsonl(path).map((call) => ({
		args: call["args"] as string[],
		env: call["env"] as string[],
		cwd: call["cwd"] as string,
	}));
}

beforeAll(() => {
	// `pnpm test` runs before the build in CI; build once so the hook drives
	// the real CLI rather than a stub.
	if (!existsSync(DIST_ENTRY)) {
		execFileSync(
			process.execPath,
			[join(REPO_ROOT, "node_modules", "tsup", "dist", "cli-default.js")],
			{ cwd: REPO_ROOT, stdio: "pipe", timeout: 180_000 },
		);
	}
	expect(existsSync(DIST_ENTRY)).toBe(true);
}, 200_000);

afterAll(() => {
	for (const root of tempRoots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
	if (TEMP_BASE === DEDICATED_BASE) {
		try {
			rmdirSync(TEMP_BASE);
		} catch {
			/* left non-empty by an earlier run; harmless */
		}
	}
});

describe("epoch lifecycle hook", () => {
	it(
		"resolves a moved checkout and completes an estimate→actual round trip",
		() => {
			const { home, hookPath, dataDir } = makeMovedCheckoutHome();
			const env = hookEnv(home, dataDir);

			const start = runHook(hookPath, env, codexPayload("UserPromptSubmit", "round-trip-session", home));
			expect(start.status, start.stderr).toBe(0);

			const estimates = readJsonl(join(dataDir, "estimates.jsonl"));
			expect(estimates).toHaveLength(1);
			const estimateId = String(estimates[0]?.["id"]);
			expect(estimateId).toMatch(/[0-9a-f-]{36}/);

			const sessionPath = receiptPath(dataDir, "round-trip-session");
			expect(existsSync(sessionPath)).toBe(true);
			const receipt = JSON.parse(readFileSync(sessionPath, "utf8")) as Record<string, unknown>;
			expect(receipt["sessionId"]).toBe("round-trip-session");
			expect(receipt["cwd"]).toBe(home);
			expect(receipt["lifecycleClient"]).toBe("codex");

			// Make the run look 30 minutes long, then fire Stop.
			const session = receipt as { startedAt: string };
			session.startedAt = new Date(Date.now() - 30 * 60_000).toISOString();
			writeFileSync(sessionPath, JSON.stringify(session), "utf8");

			const stop = runHook(hookPath, env, codexPayload("Stop", "round-trip-session", home));
			expect(stop.status, stop.stderr).toBe(0);

			const feedback = readJsonl(join(dataDir, "feedback.jsonl"));
			expect(feedback).toHaveLength(1);
			expect(feedback[0]?.["estimateId"]).toBe(estimateId);
			expect(Number(feedback[0]?.["actualHours"])).toBeCloseTo(0.5, 2);

			const events = readJsonl(join(dataDir, "agent-lifecycle.log"));
			expect(events.map((event) => event["event"])).toEqual(
				expect.arrayContaining(["session_started", "session_recorded"]),
			);
			expect(existsSync(sessionPath)).toBe(false);
		},
		120_000,
	);

	it(
		"fails loudly, and keeps one hook_failed line, when EPOCH_BIN does not resolve",
		() => {
			const home = tempRoot("epoch-hook-missing-");
			const hookPath = writeHook(join(home, "hook"));
			const dataDir = join(home, ".epoch");
			const missingCli = join(home, "no-such-checkout", "dist", "index.js");

			const env = hookEnv(home, dataDir);
			env["EPOCH_BIN"] = missingCli;

			const result = runHook(hookPath, env, codexPayload("UserPromptSubmit", "missing-cli", home));

			// A hook must not break the agent session — but it must say so.
			expect(result.status).toBe(0);
			expect(result.stderr).toContain("epoch-lifecycle-hook: ERROR");
			expect(result.stderr).toContain("EPOCH_BIN");
			expect(result.stderr).toContain(missingCli);

			const events = readJsonl(join(dataDir, "agent-lifecycle.log"));
			expect(events).toHaveLength(1);
			expect(events[0]?.["event"]).toBe("hook_failed");
			expect(events[0]?.["reason"]).toBe("epoch_bin_invalid");
			expect(existsSync(join(dataDir, "estimates.jsonl"))).toBe(false);
		},
		120_000,
	);

	it(
		"--check prints the resolved CLI and its version from a moved checkout",
		() => {
			const { home, hookPath, dataDir } = makeMovedCheckoutHome();
			const result = runHook(hookPath, hookEnv(home, dataDir), {}, ["--check"]);

			expect(result.status, result.stderr).toBe(0);
			const firstLine = result.stdout.trim().split("\n")[0] ?? "";
			expect(firstLine.startsWith(join(home, "workspaces", "Epoch", "dist", "index.js"))).toBe(true);
			expect(firstLine.endsWith(` ${PACKAGE_VERSION}`)).toBe(true);
			// --check then says exactly what it verified: the pinned files, and
			// the dependency tree it custody-checked but did not content-pin
			// (Security round 3, R5) — here the linked node_modules, by target.
			expect(result.stdout).toContain("NOT content-pinned:");
			expect(result.stdout).toContain(
				`  ${join(home, "workspaces", "Epoch", "node_modules")} -> `,
			);
		},
		120_000,
	);

	it("--check exits 2 when nothing valid resolves and 3 on a version mismatch", () => {
		const none = runtimeFixture({ explicit: "nowhere/dist/index.js" });
		const missing = runHook(none.hookPath, none.env, {}, ["--check"]);
		expect(missing.status).toBe(2);
		expect(missing.stderr).toContain("epoch-lifecycle-hook: ERROR");

		const home = tempRoot("epoch-hook-check-");
		const stubRoot = join(home, "pkg");
		installStubRuntime(stubRoot, join(home, "calls.jsonl"), { versionOutput: "9.9.9" });
		const hookPath = writeHook(join(home, "hook"), { pin: pinFor(stubRoot) });
		const env = hookEnv(home, join(home, "data"));
		env["EPOCH_BIN"] = join(stubRoot, "dist", "index.js");
		const wrong = runHook(hookPath, env, {}, ["--check"]);
		expect(wrong.status).toBe(3);
		expect(wrong.stderr).toContain(`not ${STUB_VERSION}`);
	});
});

describe("exact-owner binding", () => {
	it("a Stop from another cwd cannot finalize the receipt", () => {
		const fx = runtimeFixture({ explicit: true });
		writeReceipt(fx.dataDir, "s1", {
			estimateId: "fixture-not-real",
			sessionId: "s1",
			cwd: fx.home,
			startedAt: new Date(Date.now() - 3_600_000).toISOString(),
			lifecycleClient: "codex",
		});
		const before = readReceipt(fx.dataDir, "s1");
		const result = runHook(fx.hookPath, fx.env, codexPayload("Stop", "s1", "/tmp"));
		expect(result.status, result.stderr).toBe(0);
		const events = readJsonl(fx.log);
		expect(lastEvent(events)["event"]).toBe("skip_other_owner");
		assertNothingRecorded(events);
		expect(readReceipt(fx.dataDir, "s1")).toBe(before);
		expect(calls(fx.callsPath)).toHaveLength(0);
	});

	it("a Start never reuses another owner's receipt, even with a CLI present", () => {
		const fx = runtimeFixture({ explicit: true });
		writeReceipt(fx.dataDir, "s1", {
			estimateId: "fixture-not-real",
			sessionId: "s1",
			cwd: fx.home,
			startedAt: new Date().toISOString(),
			lifecycleClient: "kimi",
		});
		const before = readReceipt(fx.dataDir, "s1");
		const result = runHook(fx.hookPath, fx.env, codexPayload("UserPromptSubmit", "s1", fx.home));
		expect(result.status, result.stderr).toBe(0);
		const events = readJsonl(fx.log);
		expect(lastEvent(events)["event"]).toBe("skip_other_owner");
		expect(events.map((event) => event["event"])).not.toContain("skip_existing_session");
		expect(readReceipt(fx.dataDir, "s1")).toBe(before);
		expect(calls(fx.callsPath)).toHaveLength(0);
	});

	it("the receipt carries the owner triple and the ledger names the client", () => {
		const fx = runtimeFixture({ explicit: true });
		const result = runHook(fx.hookPath, fx.env, kimiPrompt("s1", fx.home));
		expect(result.status, result.stderr).toBe(0);
		const receipt = JSON.parse(readReceipt(fx.dataDir, "s1")) as Record<string, unknown>;
		expect(receipt["sessionId"]).toBe("s1");
		expect(receipt["cwd"]).toBe(fx.home);
		expect(receipt["lifecycleClient"]).toBe("kimi");
		const started = readJsonl(fx.log).find((event) => event["event"] === "session_started");
		expect(started?.["lifecycleClient"]).toBe("kimi");
	});

	it("an unsupported event is ignored without resolving or spawning anything", () => {
		const fx = runtimeFixture({ explicit: true });
		const result = runHook(fx.hookPath, fx.env, {
			hook_event_name: "PreToolUse",
			session_id: "s1",
			cwd: fx.home,
		});
		expect(result.status, result.stderr).toBe(0);
		const events = readJsonl(fx.log);
		expect(lastEvent(events)["event"]).toBe("hook_ignored");
		expect(calls(fx.callsPath)).toHaveLength(0);
	});
});

describe("Kimi hold (source constant, no environment bypass)", () => {
	it("the shipped hook holds Kimi and reads no env var that could lift it", () => {
		expect(HOOK_SOURCE).toContain(HOLD_LINE);
		expect(HOOK_SOURCE).not.toMatch(/process\.env\[[^\]]*[Kk][Ii][Mm][Ii]/);
	});

	it("the production hook refuses Kimi start and stop and spawns nothing", () => {
		const fx = runtimeFixture({ explicit: true, hold: "production" });
		const start = runHook(fx.hookPath, fx.env, kimiPrompt("s1", fx.home));
		const stop = runHook(fx.hookPath, fx.env, kimiStop(fx.home, { session_id: "s1" }));
		expect(start.status, start.stderr).toBe(0);
		expect(stop.status, stop.stderr).toBe(0);
		const events = readJsonl(fx.log);
		expect(events.map((event) => event["event"])).toEqual([
			"skip_non_main_lifecycle",
			"skip_non_main_lifecycle",
		]);
		expect(events[0]?.["reason"]).toBe("kimi_hold");
		expect(calls(fx.callsPath)).toHaveLength(0);
		expect(existsSync(receiptPath(fx.dataDir, "s1"))).toBe(false);
	});
});

describe("runtime pin", () => {
	it("the shipped pin names 0.8.0 / v0.8.0 and the qualification's digests", () => {
		const pin = JSON.parse(
			HOOK_SOURCE.match(PIN_BLOCK)?.[0]
				?.replace("/* runtime-pin:begin */", "")
				.replace("/* runtime-pin:end */", "") ?? "null",
		) as RuntimePin & Record<string, unknown>;
		expect(pin.name).toBe("@kyanitelabs/epoch");
		expect(pin.version).toBe("0.8.0");
		expect(pin.tag).toBe("v0.8.0");
		expect(pin.releaseCommit).toBe("13e37fb94f78e68409aa11d2a445921278b33688");
		expect(pin.tarballSha256).toBe(
			"65feee0fe6acee974f45c8d3d17b1ca83683554c9ad6e51e3b7edbf62e1a17f7",
		);
		expect(pin.npmIntegrity).toBe(
			"sha512-tJYaUuUMQfTNe4+JOxbqBvWJJspDdc9ca/DtdYG5cyux7UL3Vo/DiqTeSHpxF6rXteT/qb+vAv23DFE34AXQ5w==",
		);
		// Platform F: every file under dist/ (20) plus package.json.
		expect(Object.keys(pin.files)).toHaveLength(21);
		expect(
			Object.keys(pin.files).filter((path) => path.startsWith("dist/")),
		).toHaveLength(20);
		expect(pin.files["dist/index.js"]).toBe(
			"e89aea915f02a0a0dc49449a915942e8808dd446359470735d5ba5ab4efd1e28",
		);
	});

	it("refuses a wrong package version", () => {
		const fx = runtimeFixture({ explicit: true });
		const manifest = JSON.parse(readFileSync(join(fx.stubRoot, "package.json"), "utf8")) as {
			version: string;
		};
		manifest.version = "0.0.0-other";
		writeTrusted(join(fx.stubRoot, "package.json"), JSON.stringify(manifest));
		const result = runHook(fx.hookPath, fx.env, kimiPrompt("s1", fx.home));
		expect(result.status).toBe(0);
		expect(result.stderr).toContain(`not @kyanitelabs/epoch@${STUB_VERSION}`);
		expect(lastEvent(readJsonl(fx.log))["reason"]).toBe("epoch_bin_invalid");
		expect(calls(fx.callsPath)).toHaveLength(0);
	});

	it("refuses a changed sibling chunk, not only index.js (Platform F)", () => {
		const fx = runtimeFixture({ explicit: true });
		writeTrusted(join(fx.stubRoot, "dist", "chunk-fixture.js"), "// tampered chunk\n");
		const result = runHook(fx.hookPath, fx.env, kimiPrompt("s1", fx.home));
		expect(result.stderr).toContain("sha256 differs");
		expect(result.stderr).toContain("dist/chunk-fixture.js");
		expect(lastEvent(readJsonl(fx.log))["reason"]).toBe("epoch_bin_invalid");
		expect(calls(fx.callsPath)).toHaveLength(0);
	});

	it("refuses an extra or a missing file under dist/", () => {
		const fx = runtimeFixture({ explicit: true });
		writeTrusted(join(fx.stubRoot, "dist", "chunk-extra.js"), "// extra\n");
		const extra = runHook(fx.hookPath, fx.env, kimiPrompt("s1", fx.home));
		expect(extra.stderr).toContain("extra: dist/chunk-extra.js");
		unlinkSync(join(fx.stubRoot, "dist", "chunk-extra.js"));
		unlinkSync(join(fx.stubRoot, "dist", "chunk-fixture.js"));
		const missing = runHook(fx.hookPath, fx.env, kimiPrompt("s1", fx.home));
		expect(missing.stderr).toContain("missing: dist/chunk-fixture.js");
		expect(calls(fx.callsPath)).toHaveLength(0);
	});

	it("EPOCH_BIN set to the empty string is not 'unset' and fails closed (Security E2)", () => {
		const fx = runtimeFixture({ explicit: "" });
		const result = runHook(fx.hookPath, fx.env, kimiPrompt("s1", fx.home));
		expect(result.status).toBe(0);
		expect(result.stderr).toContain("EPOCH_BIN=");
		expect(lastEvent(readJsonl(fx.log))["reason"]).toBe("epoch_bin_invalid");
		expect(calls(fx.callsPath)).toHaveLength(0);
	});

	it("a set-but-invalid EPOCH_BIN never falls back to a valid default runtime", () => {
		const fx = runtimeFixture({ explicit: "relative.js" });
		const result = runHook(fx.hookPath, fx.env, kimiPrompt("s1", fx.home));
		expect(lastEvent(readJsonl(fx.log))["reason"]).toBe("epoch_bin_invalid");
		expect(result.stderr).toContain("no other install is used");
		expect(calls(fx.callsPath)).toHaveLength(0);
	});

	it("two different valid runtimes are ambiguous; two paths to one are one", () => {
		const fx = runtimeFixture();
		const other = join(fx.home, "workspaces", "kyanite-labs", "Epoch");
		installStubRuntime(other, fx.callsPath);
		const ambiguous = runHook(fx.hookPath, fx.env, kimiPrompt("s1", fx.home));
		expect(lastEvent(readJsonl(fx.log))["reason"]).toBe("epoch_runtime_ambiguous");
		expect(ambiguous.stderr).toContain("set EPOCH_BIN to one of");
		expect(calls(fx.callsPath)).toHaveLength(0);

		rmSync(other, { recursive: true, force: true });
		mkdirTrusted(dirname(other));
		symlinkSync(fx.stubRoot, other, "dir");
		const deduped = runHook(fx.hookPath, fx.env, kimiPrompt("s1", fx.home));
		expect(deduped.status, deduped.stderr).toBe(0);
		expect(lastEvent(readJsonl(fx.log))["event"]).toBe("session_started");
		expect(calls(fx.callsPath)).toHaveLength(1);
	});

	it("a group-writable runtime file is refused", () => {
		const fx = runtimeFixture({ explicit: true });
		chmodSync(join(fx.stubRoot, "dist", "index.js"), 0o666);
		const result = runHook(fx.hookPath, fx.env, kimiPrompt("s1", fx.home));
		expect(result.stderr).toContain("writable by group or others");
		expect(lastEvent(readJsonl(fx.log))["reason"]).toBe("epoch_bin_invalid");
		expect(calls(fx.callsPath)).toHaveLength(0);
	});
});

describe("spawn environment and file modes", () => {
	it("the spawned CLI sees no telemetry or rate-limit variable, only the allow-list (Security A, Platform G)", () => {
		const fx = runtimeFixture({ explicit: true });
		fx.env["EPOCH_TELEMETRY"] = "1";
		fx.env["EPOCH_TELEMETRY_ENDPOINT"] = "https://telemetry.invalid/collect";
		fx.env["EPOCH_TELEMETRY_SUBMIT_FORCE"] = "1";
		fx.env["EPOCH_TELEMETRY_SUBMIT_INTERVAL_HOURS"] = "0";
		fx.env["EPOCH_LIFECYCLE_MOST_LIKELY_HOURS"] = "7";
		const result = runHook(fx.hookPath, fx.env, kimiPrompt("s1", fx.home));
		expect(result.status, result.stderr).toBe(0);
		const seen = calls(fx.callsPath);
		expect(seen).toHaveLength(1);
		expect(seen[0]?.env.filter((name) => name.startsWith("EPOCH_TELEMETRY"))).toEqual([]);
		expect(seen[0]?.env.filter((name) => name.startsWith("EPOCH_"))).toEqual(["EPOCH_DATA_DIR"]);
		expect(seen[0]?.env).toContain("HOME");
		expect(seen[0]?.env).toContain("PATH");
		// cwd is the package root, so no project-relative data is read.
		expect(seen[0]?.cwd).toBe(fx.stubRoot);
	});

	it("record-actual carries the estimate id and hours only — no --notes (Security B)", () => {
		const fx = runtimeFixture({ explicit: true });
		runHook(fx.hookPath, fx.env, kimiPrompt("s1", fx.home));
		ageReceipt(fx.dataDir, "s1", 1);
		runHook(fx.hookPath, fx.env, kimiStop(fx.home, { session_id: "s1", cwd: fx.home }));
		const argv = calls(fx.callsPath).map((call) => call.args);
		expect(argv).toEqual([
			[
				"pert-estimate",
				"--optimistic",
				"0.25",
				"--most-likely",
				"1",
				"--pessimistic",
				"3",
				"--format",
				"json",
			],
			["record-actual", "--estimate-id", "synthetic-id", "--actual-hours", "1", "--format", "json"],
		]);
		expect(argv.flat()).not.toContain("--notes");
		expect(argv.some((args) => args[0] === "telemetry")).toBe(false);
	});

	it("receipts are 0600, their directory 0700 and the ledger 0600 (Security B)", () => {
		const fx = runtimeFixture({ explicit: true });
		runHook(fx.hookPath, fx.env, kimiPrompt("s1", fx.home));
		const mode = (path: string) => lstatSync(path).mode & 0o777;
		expect(mode(receiptPath(fx.dataDir, "s1"))).toBe(0o600);
		expect(mode(join(fx.dataDir, "agent-lifecycle"))).toBe(0o700);
		expect(mode(fx.log)).toBe(0o600);
	});

	it("null stdin exits 0 with one hook_skipped line and no uncaught error (Security E1)", () => {
		const home = tempRoot("epoch-hook-null-");
		const hookPath = writeHook(join(home, "hook"));
		const dataDir = join(home, ".epoch");
		const result = spawnSync(process.execPath, [hookPath], {
			env: hookEnv(home, dataDir),
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: 60_000,
		});
		expect(result.status, result.stderr).toBe(0);
		expect(result.stderr).toBe("");
		const events = readJsonl(join(dataDir, "agent-lifecycle.log"));
		expect(events).toHaveLength(1);
		expect(events[0]?.["event"]).toBe("hook_skipped");
		expect(events[0]?.["reason"]).toBe("empty_payload");
	});
});

// ---------------------------------------------------------------------------
// The qualification's 16 fixture groups (t_39b11886: test_ownership.py and
// test_runtime.py), reproduced against this hook. Event names follow this
// hook's ledger vocabulary; the claim each group makes is unchanged.
// ---------------------------------------------------------------------------
describe("qualified fixture groups from t_39b11886", () => {
	it("test_subagent_before_main", () => {
		const fx = ownershipFixture();
		const before = readReceipt(fx.dataDir, "fixture-main");
		const sub = runHook(fx.hookPath, fx.env, kimiStop(fx.home, { agent_id: "subagent" }));
		expect(sub.status, sub.stderr).toBe(0);
		let events = readJsonl(fx.log);
		assertNothingRecorded(events);
		expect(lastEvent(events)["event"]).toBe("skip_non_main_lifecycle");
		expect(readReceipt(fx.dataDir, "fixture-main")).toBe(before);

		const main = runHook(fx.hookPath, fx.env, kimiStop(fx.home));
		expect(main.status, main.stderr).toBe(0);
		events = readJsonl(fx.log);
		assertNothingRecorded(events);
		expect(lastEvent(events)["event"]).toBe("session_skipped");
		expect(lastEvent(events)["reason"]).toBe("below_minimum_actual");
		expect(existsSync(receiptPath(fx.dataDir, "fixture-main"))).toBe(false);
	});

	it("test_missing_agent", () => {
		const fx = ownershipFixture();
		const before = readReceipt(fx.dataDir, "fixture-main");
		const payload = kimiStop(fx.home);
		delete payload["agent_id"];
		const result = runHook(fx.hookPath, fx.env, payload);
		expect(result.status, result.stderr).toBe(0);
		const events = readJsonl(fx.log);
		assertNothingRecorded(events);
		expect(lastEvent(events)["event"]).toBe("skip_non_main_lifecycle");
		expect(lastEvent(events)["reason"]).toBe("kimi_stop_without_main_agent");
		expect(readReceipt(fx.dataDir, "fixture-main")).toBe(before);
	});

	it("test_unknown_agent_ids", () => {
		const fx = ownershipFixture();
		const before = readReceipt(fx.dataDir, "fixture-main");
		for (const agent of ["unknown", "MAIN", " main ", null, 42, ""]) {
			const result = runHook(fx.hookPath, fx.env, kimiStop(fx.home, { agent_id: agent }));
			expect(result.status, result.stderr).toBe(0);
			const events = readJsonl(fx.log);
			assertNothingRecorded(events);
			expect(lastEvent(events)["event"], `agent_id ${String(agent)}`).toBe("skip_non_main_lifecycle");
			expect(readReceipt(fx.dataDir, "fixture-main")).toBe(before);
		}
	});

	it("test_unknown_or_missing_client_cannot_steal_kimi_session", () => {
		const fx = ownershipFixture();
		const before = readReceipt(fx.dataDir, "fixture-main");
		const unknown = runHook(fx.hookPath, fx.env, kimiStop(fx.home, { client_type: "unknown" }));
		expect(unknown.status, unknown.stderr).toBe(0);
		let events = readJsonl(fx.log);
		assertNothingRecorded(events);
		expect(lastEvent(events)["event"]).toBe("skip_non_main_lifecycle");
		expect(lastEvent(events)["reason"]).toBe("unknown_client");
		expect(readReceipt(fx.dataDir, "fixture-main")).toBe(before);

		const payload = kimiStop(fx.home);
		delete payload["client_type"];
		const missing = runHook(fx.hookPath, fx.env, payload);
		expect(missing.status, missing.stderr).toBe(0);
		events = readJsonl(fx.log);
		assertNothingRecorded(events);
		expect(lastEvent(events)["event"]).toBe("skip_other_owner");
		expect(readReceipt(fx.dataDir, "fixture-main")).toBe(before);
	});

	it("test_missing_owner_or_other_session", () => {
		const fx = ownershipFixture();
		const before = readReceipt(fx.dataDir, "fixture-main");
		const expectLast = (overrides: Payload, event: string) => {
			const result = runHook(fx.hookPath, fx.env, kimiStop(fx.home, overrides));
			expect(result.status, result.stderr).toBe(0);
			const events = readJsonl(fx.log);
			assertNothingRecorded(events);
			expect(lastEvent(events)["event"], JSON.stringify(overrides)).toBe(event);
			expect(readReceipt(fx.dataDir, "fixture-main")).toBe(before);
		};
		expectLast({ session_id: "" }, "skip_missing_owner");
		expectLast({ cwd: "relative" }, "skip_missing_owner");
		// Per-session receipts: another session has its own slot, so it is
		// `stop_no_session` here where the single-file candidate said
		// `skip_other_owner`; the fixture-main receipt is untouched either way.
		expectLast({ session_id: "different" }, "stop_no_session");
		expectLast({ cwd: "/tmp" }, "skip_other_owner");
	});

	it("test_nonmain_prompt_skip", () => {
		const fx = ownershipFixture();
		const before = readReceipt(fx.dataDir, "fixture-main");
		const result = runHook(
			fx.hookPath,
			fx.env,
			kimiPrompt("fixture-main", fx.home, { agent_id: "subagent", prompt: "status" }),
		);
		expect(result.status, result.stderr).toBe(0);
		const events = readJsonl(fx.log);
		assertNothingRecorded(events);
		expect(lastEvent(events)["event"]).toBe("skip_non_main_lifecycle");
		expect(lastEvent(events)["reason"]).toBe("non_main_agent");
		expect(readReceipt(fx.dataDir, "fixture-main")).toBe(before);
	});

	it("test_main_kimi_prompt_without_agent_id_is_session_level", () => {
		// The candidate's terminal event was `skip_trivial_prompt`; the
		// trivial-prompt classifier is not ported (it would change what the
		// Codex path starts an estimate for). The claim under test stands: the
		// event passes the main-lifecycle gate as a session-level prompt,
		// nothing is started or recorded, and the receipt is untouched.
		const fx = ownershipFixture();
		const before = readReceipt(fx.dataDir, "fixture-main");
		const result = runHook(
			fx.hookPath,
			fx.env,
			kimiPrompt("fixture-main", fx.home, { prompt: "status" }),
		);
		expect(result.status, result.stderr).toBe(0);
		const events = readJsonl(fx.log);
		expect(events.map((event) => event["event"])).not.toContain("skip_non_main_lifecycle");
		assertNothingRecorded(events);
		expect(lastEvent(events)["event"]).toBe("skip_existing_session");
		expect(readReceipt(fx.dataDir, "fixture-main")).toBe(before);
		expect(existsSync(join(fx.dataDir, "estimates.jsonl"))).toBe(false);
	});

	it("test_codex_legacy_receipt_compatibility", () => {
		const fx = ownershipFixture();
		writeReceipt(fx.dataDir, "fixture-main", {
			estimateId: "fixture-not-real",
			sessionId: "fixture-main",
			cwd: fx.home,
			startedAt: new Date().toISOString(),
		});
		const before = readReceipt(fx.dataDir, "fixture-main");
		const kimi = runHook(fx.hookPath, fx.env, kimiStop(fx.home));
		expect(kimi.status, kimi.stderr).toBe(0);
		let events = readJsonl(fx.log);
		assertNothingRecorded(events);
		expect(lastEvent(events)["event"]).toBe("skip_other_owner");
		expect(readReceipt(fx.dataDir, "fixture-main")).toBe(before);

		// The production hook (hold on) still serves Codex on an untagged receipt.
		const production = writeHook(join(fx.home, "hook-production"));
		const codex = runHook(production, fx.env, codexPayload("Stop", "fixture-main", fx.home));
		expect(codex.status, codex.stderr).toBe(0);
		events = readJsonl(fx.log);
		assertNothingRecorded(events);
		expect(lastEvent(events)["event"]).toBe("session_skipped");
		expect(lastEvent(events)["reason"]).toBe("below_minimum_actual");
		expect(existsSync(receiptPath(fx.dataDir, "fixture-main"))).toBe(false);
	});

	// --- test_runtime.py ----------------------------------------------------

	it("test_explicit_runtime_exact_main_only_mock_telemetry", () => {
		const fx = runtimeFixture({ explicit: true });
		const start = runHook(fx.hookPath, fx.env, kimiPrompt("synthetic-session", fx.home));
		expect(start.status, start.stderr).toBe(0);
		const receiptPath_ = receiptPath(fx.dataDir, "synthetic-session");
		expect(existsSync(receiptPath_)).toBe(true);
		const receipt = JSON.parse(readFileSync(receiptPath_, "utf8")) as Record<string, unknown>;
		expect(receipt["lifecycleClient"]).toBe("kimi");
		expect(receipt["cwd"]).toBe(fx.home);
		expect(calls(fx.callsPath)).toHaveLength(1);
		ageReceipt(fx.dataDir, "synthetic-session", 1);

		const sub = runHook(fx.hookPath, fx.env, kimiStop(fx.home, { session_id: "synthetic-session", agent_id: "subagent" }));
		expect(sub.status, sub.stderr).toBe(0);
		expect(existsSync(receiptPath_)).toBe(true);
		expect(calls(fx.callsPath)).toHaveLength(1);
		expect(lastEvent(readJsonl(fx.log))["event"]).toBe("skip_non_main_lifecycle");

		const main = runHook(fx.hookPath, fx.env, kimiStop(fx.home, { session_id: "synthetic-session" }));
		expect(main.status, main.stderr).toBe(0);
		expect(existsSync(receiptPath_)).toBe(false);
		expect(lastEvent(readJsonl(fx.log))["event"]).toBe("session_recorded");
		const argv = calls(fx.callsPath).map((call) => call.args);
		expect(argv.map((args) => args[0])).toEqual(["pert-estimate", "record-actual"]);
		// The canonical hook never submits telemetry from the lifecycle path.
		expect(argv.some((args) => args[0] === "telemetry")).toBe(false);
	});

	it("test_kimi_contract_hold_skips_both_start_stop", () => {
		const fx = runtimeFixture({ explicit: true, hold: "production" });
		runHook(fx.hookPath, fx.env, kimiPrompt("synthetic-session", fx.home));
		runHook(fx.hookPath, fx.env, kimiStop(fx.home, { session_id: "synthetic-session" }));
		expect(existsSync(receiptPath(fx.dataDir, "synthetic-session"))).toBe(false);
		expect(calls(fx.callsPath)).toHaveLength(0);
		expect(readJsonl(fx.log).map((event) => event["event"])).toEqual([
			"skip_non_main_lifecycle",
			"skip_non_main_lifecycle",
		]);
	});

	it("test_missing_runtime_does_not_invoke_cli", () => {
		const fx = runtimeFixture({ explicit: (home) => join(home, "missing", "dist", "index.js") });
		const result = runHook(fx.hookPath, fx.env, kimiPrompt("synthetic-session", fx.home));
		expect(result.status, result.stderr).toBe(0);
		expect(result.stderr).toContain("epoch-lifecycle-hook: ERROR");
		expect(result.stderr).toContain("EPOCH_BIN");
		expect(lastEvent(readJsonl(fx.log))["reason"]).toBe("epoch_bin_invalid");
		expect(calls(fx.callsPath)).toHaveLength(0);
		expect(existsSync(receiptPath(fx.dataDir, "synthetic-session"))).toBe(false);
	});

	it("test_explicit_invalid_no_implicit_fallback", () => {
		const fx = runtimeFixture({ explicit: "relative.js" });
		const result = runHook(fx.hookPath, fx.env, kimiPrompt("synthetic-session", fx.home));
		expect(result.status, result.stderr).toBe(0);
		expect(lastEvent(readJsonl(fx.log))["reason"]).toBe("epoch_bin_invalid");
		expect(calls(fx.callsPath)).toHaveLength(0);
	});

	it("test_ambiguous_default_candidates_refused", () => {
		const fx = runtimeFixture();
		installStubRuntime(join(fx.home, "workspaces", "kyanite-labs", "Epoch"), fx.callsPath);
		const result = runHook(fx.hookPath, fx.env, kimiPrompt("synthetic-session", fx.home));
		expect(result.status, result.stderr).toBe(0);
		expect(lastEvent(readJsonl(fx.log))["reason"]).toBe("epoch_runtime_ambiguous");
		expect(result.stderr).toContain("EPOCH_BIN");
		expect(calls(fx.callsPath)).toHaveLength(0);
	});

	it("test_dedup_symlink_default_candidates", () => {
		const fx = runtimeFixture();
		mkdirTrusted(join(fx.home, "workspaces", "kyanite-labs"));
		symlinkSync(fx.stubRoot, join(fx.home, "workspaces", "kyanite-labs", "Epoch"), "dir");
		const result = runHook(fx.hookPath, fx.env, kimiPrompt("synthetic-session", fx.home));
		expect(result.status, result.stderr).toBe(0);
		expect(lastEvent(readJsonl(fx.log))["event"]).toBe("session_started");
		expect(calls(fx.callsPath)).toHaveLength(1);
	});

	it("test_untrusted_metadata_refused", () => {
		const fx = runtimeFixture({ explicit: true });
		chmodSync(join(fx.stubRoot, "dist", "index.js"), 0o666);
		const result = runHook(fx.hookPath, fx.env, kimiPrompt("synthetic-session", fx.home));
		expect(result.status, result.stderr).toBe(0);
		expect(lastEvent(readJsonl(fx.log))["reason"]).toBe("epoch_bin_invalid");
		expect(calls(fx.callsPath)).toHaveLength(0);
	});

	it("test_missing_runtime_preserves_old_receipt", () => {
		const fx = runtimeFixture({ explicit: (home) => join(home, "missing", "dist", "index.js") });
		writeReceipt(fx.dataDir, "synthetic-session", {
			estimateId: "fixture-not-real",
			sessionId: "synthetic-session",
			cwd: fx.home,
			startedAt: new Date(Date.now() - 3_600_000).toISOString(),
			lifecycleClient: "kimi",
		});
		const before = readReceipt(fx.dataDir, "synthetic-session");
		const result = runHook(fx.hookPath, fx.env, kimiStop(fx.home, { session_id: "synthetic-session" }));
		expect(result.status, result.stderr).toBe(0);
		expect(result.stderr).toContain("left in place");
		expect(lastEvent(readJsonl(fx.log))["reason"]).toBe("epoch_bin_invalid");
		expect(readReceipt(fx.dataDir, "synthetic-session")).toBe(before);
		expect(calls(fx.callsPath)).toHaveLength(0);
	});
});

// ---------------------------------------------------------------------------
// Security intake at the first head (e216763f): receipt ownership, the
// record-actual/estimate steps and receipt removal are separate asynchronous
// operations. These tests hold the hook to: one estimate per session however
// many Starts overlap, one actual however many Stops overlap or repeat,
// receipts that are never observed half-written, unreadable receipts that are
// never destroyed, and custody of the package directories between pin
// verification and execution.
// ---------------------------------------------------------------------------
describe("concurrency, atomicity and custody", () => {
	const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

	/** Poll until `ready()` returns a truthy value; names `what` on timeout. */
	async function waitFor<T>(ready: () => T | undefined | null | false, what: string, timeoutMs = 10_000): Promise<T> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const value = ready();
			if (value) return value as T;
			if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
			await sleep(20);
		}
	}

	/**
	 * The hook as a live process: `child` to signal, `done` when it has exited.
	 * With `hold`, stdin stays open until `release()` so several hooks can be
	 * started first and then set off within a millisecond of each other.
	 */
	function startHook(
		hookPath: string,
		env: NodeJS.ProcessEnv,
		payload: Payload,
		options: { hold?: boolean } = {},
	) {
		const child = spawn(process.execPath, [hookPath], { env, stdio: ["pipe", "pipe", "pipe"] });
		let stderr = "";
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			stderr += chunk;
		});
		const done = new Promise<{ status: number | null; stderr: string }>((resolve) => {
			child.on("close", (status) => resolve({ status, stderr }));
		});
		const release = () => child.stdin.end(JSON.stringify(payload));
		if (!options.hold) release();
		return { child, done, release };
	}

	function spawnHook(hookPath: string, env: NodeJS.ProcessEnv, payload: Payload) {
		return startHook(hookPath, env, payload).done;
	}

	function raceFixture(
		options: Parameters<typeof installStubRuntime>[2] = {},
		hookOptions: Parameters<typeof writeHook>[1] = {},
	) {
		const home = tempRoot("epoch-hook-race-");
		const dataDir = join(home, "data");
		const callsPath = join(home, "calls.jsonl");
		const stubRoot = join(home, "pkg");
		installStubRuntime(stubRoot, callsPath, options);
		const hookPath = writeHook(join(home, "hook"), { pin: pinFor(stubRoot), ...hookOptions });
		const env = hookEnv(home, dataDir);
		env["EPOCH_BIN"] = join(stubRoot, "dist", "index.js");
		return { home, dataDir, callsPath, stubRoot, hookPath, env, log: join(dataDir, "agent-lifecycle.log") };
	}

	const receiptNames = (dataDir: string) =>
		readdirSync(join(dataDir, "agent-lifecycle")).sort();
	const closingNames = (dataDir: string) =>
		receiptNames(dataDir).filter((name) => name.startsWith("closing-"));
	const closingReceipt = (dataDir: string, name: string): Payload =>
		JSON.parse(readFileSync(join(dataDir, "agent-lifecycle", name), "utf8")) as Payload;

	it("two overlapping Starts for one session produce one estimate and one whole receipt", async () => {
		const fx = raceFixture({ pertDelayMs: 400 });
		const results = await Promise.all([
			spawnHook(fx.hookPath, fx.env, codexPayload("UserPromptSubmit", "s1", fx.home)),
			spawnHook(fx.hookPath, fx.env, codexPayload("UserPromptSubmit", "s1", fx.home)),
		]);
		expect(results.map((r) => r.status)).toEqual([0, 0]);
		expect(calls(fx.callsPath).map((call) => call.args[0])).toEqual(["pert-estimate"]);
		// No half-written or temporary file survives; the receipt is complete.
		expect(receiptNames(fx.dataDir)).toEqual(["active-s1.json"]);
		expect(JSON.parse(readReceipt(fx.dataDir, "s1"))["estimateId"]).toBe("synthetic-id");
		expect(readJsonl(fx.log).filter((event) => event["event"] === "session_started")).toHaveLength(1);
	});

	it("a Stop during the in-flight estimate leaves the pending receipt for a later Stop", async () => {
		const fx = raceFixture({ pertDelayMs: 400 });
		// The Start claims its slot within its first ~100 ms and the estimate
		// takes 400 ms: the Stop lands after the claim and before the estimate.
		const start = spawnHook(fx.hookPath, fx.env, codexPayload("UserPromptSubmit", "s1", fx.home));
		await new Promise((resolve) => setTimeout(resolve, 200));
		const stop = await spawnHook(fx.hookPath, fx.env, codexPayload("Stop", "s1", fx.home));
		await start;
		expect(stop.status).toBe(0);
		expect(calls(fx.callsPath).map((call) => call.args[0])).toEqual(["pert-estimate"]);
		expect(receiptNames(fx.dataDir)).toEqual(["active-s1.json"]);
		expect(readJsonl(fx.log).map((event) => event["event"])).toContain("stop_before_estimate");
		// The later Stop finalizes the pair exactly once.
		ageReceipt(fx.dataDir, "s1", 1);
		const later = runHook(fx.hookPath, fx.env, codexPayload("Stop", "s1", fx.home));
		expect(later.status, later.stderr).toBe(0);
		expect(calls(fx.callsPath).map((call) => call.args[0])).toEqual(["pert-estimate", "record-actual"]);
		expect(receiptNames(fx.dataDir)).toEqual([]);
	});

	it("two duplicate Stops record the actual once; a later duplicate is a no-op", async () => {
		const fx = raceFixture({ recordDelayMs: 400 });
		runHook(fx.hookPath, fx.env, codexPayload("UserPromptSubmit", "s1", fx.home));
		ageReceipt(fx.dataDir, "s1", 1);
		const results = await Promise.all([
			spawnHook(fx.hookPath, fx.env, codexPayload("Stop", "s1", fx.home)),
			spawnHook(fx.hookPath, fx.env, codexPayload("Stop", "s1", fx.home)),
		]);
		expect(results.map((r) => r.status)).toEqual([0, 0]);
		expect(calls(fx.callsPath).map((call) => call.args[0])).toEqual(["pert-estimate", "record-actual"]);
		const events = readJsonl(fx.log).map((event) => event["event"]);
		expect(events.filter((name) => name === "session_recorded")).toHaveLength(1);
		expect(events.filter((name) => name === "stop_no_session")).toHaveLength(1);
		expect(events).not.toContain("record_actual_failed");
		expect(receiptNames(fx.dataDir)).toEqual([]);

		const again = runHook(fx.hookPath, fx.env, codexPayload("Stop", "s1", fx.home));
		expect(again.status).toBe(0);
		expect(lastEvent(readJsonl(fx.log))["event"]).toBe("stop_no_session");
		expect(calls(fx.callsPath)).toHaveLength(2);
	});

	it("a failed record-actual puts the receipt back for a retry, unless a new turn claimed the slot", () => {
		// The stub refuses record-actual (exit 2) from the start, so the pin covers it.
		const fx = raceFixture({ recordExit: 2 });
		writeReceipt(fx.dataDir, "s1", {
			estimateId: "fixture-not-real",
			sessionId: "s1",
			cwd: fx.home,
			startedAt: new Date(Date.now() - 3_600_000).toISOString(),
			lifecycleClient: "codex",
		});
		const failed = runHook(fx.hookPath, fx.env, codexPayload("Stop", "s1", fx.home));
		expect(failed.status).toBe(0);
		expect(lastEvent(readJsonl(fx.log))["event"]).toBe("record_actual_failed");
		expect(receiptNames(fx.dataDir)).toEqual(["active-s1.json"]);
		expect(JSON.parse(readReceipt(fx.dataDir, "s1"))["estimateId"]).toBe("fixture-not-real");
	});

	it("an unreadable receipt at Stop is logged and left in place (fail-safe)", () => {
		const fx = raceFixture();
		mkdirSync(join(fx.dataDir, "agent-lifecycle"), { recursive: true });
		writeFileSync(receiptPath(fx.dataDir, "s1"), "{not json", { mode: 0o600 });
		const result = runHook(fx.hookPath, fx.env, codexPayload("Stop", "s1", fx.home));
		expect(result.status).toBe(0);
		expect(lastEvent(readJsonl(fx.log))["event"]).toBe("session_unreadable");
		expect(readReceipt(fx.dataDir, "s1")).toBe("{not json");
		expect(calls(fx.callsPath)).toHaveLength(0);
	});

	it("an unreadable receipt at Start is skipped while fresh and replaced once older than the pending window", () => {
		const fx = raceFixture();
		mkdirSync(join(fx.dataDir, "agent-lifecycle"), { recursive: true });
		writeFileSync(receiptPath(fx.dataDir, "s1"), "{not json", { mode: 0o600 });
		const fresh = runHook(fx.hookPath, fx.env, codexPayload("UserPromptSubmit", "s1", fx.home));
		expect(fresh.status).toBe(0);
		expect(lastEvent(readJsonl(fx.log))["event"]).toBe("session_unreadable");
		expect(calls(fx.callsPath)).toHaveLength(0);
		expect(readReceipt(fx.dataDir, "s1")).toBe("{not json");

		utimesSync(receiptPath(fx.dataDir, "s1"), new Date(Date.now() - 600_000), new Date(Date.now() - 600_000));
		const stale = runHook(fx.hookPath, fx.env, codexPayload("UserPromptSubmit", "s1", fx.home));
		expect(stale.status, stale.stderr).toBe(0);
		expect(lastEvent(readJsonl(fx.log))["event"]).toBe("session_started");
		expect(calls(fx.callsPath)).toHaveLength(1);
		expect(JSON.parse(readReceipt(fx.dataDir, "s1"))["estimateId"]).toBe("synthetic-id");
		expect(receiptNames(fx.dataDir)).toEqual(["active-s1.json"]);
	});

	it("a group-writable dist/ directory is refused: custody between verification and execution", () => {
		const fx = raceFixture();
		chmodSync(join(fx.stubRoot, "dist"), 0o775);
		const result = runHook(fx.hookPath, fx.env, codexPayload("UserPromptSubmit", "s1", fx.home));
		expect(result.status).toBe(0);
		expect(result.stderr).toContain("writable by group or others");
		expect(result.stderr).toContain("dist/");
		expect(lastEvent(readJsonl(fx.log))["reason"]).toBe("epoch_bin_invalid");
		expect(calls(fx.callsPath)).toHaveLength(0);
	});

	it("a failed estimate leaves no receipt behind, so the next prompt retries at once", () => {
		const fx = raceFixture({ recordExit: 0 });
		installStubRuntime(fx.stubRoot, fx.callsPath, { versionOutput: STUB_VERSION });
		// pert-estimate answers without a feedbackRef
		const stub = readFileSync(join(fx.stubRoot, "dist", "index.js"), "utf8");
		expect(stub).toContain("feedbackRef: id, expected: 1");
		writeTrusted(
			join(fx.stubRoot, "dist", "index.js"),
			stub.replace("feedbackRef: id, expected: 1", "expected: 1"),
		);
		const hookPath = writeHook(join(fx.home, "hook"), { pin: pinFor(fx.stubRoot) });
		const result = runHook(hookPath, fx.env, codexPayload("UserPromptSubmit", "s1", fx.home));
		expect(result.status).toBe(0);
		expect(lastEvent(readJsonl(fx.log))["event"]).toBe("estimate_failed");
		expect(receiptNames(fx.dataDir)).toEqual([]);
	});

	// -------------------------------------------------------------------------
	// Security round 2 at cc633e90 (PR review 6463662035), four defects each
	// reproduced on those bytes: R1 the claim fallback lost exclusivity without
	// hard links; R2 one fixed closing name plus replacing renames let adjacent
	// turns overwrite each other's receipts; R3 a Stop killed mid-record left
	// its receipt forever; R4 the directories above the package root were not
	// checked. Product's ruling (08:14): fix all four, ancestors to /.
	// -------------------------------------------------------------------------
	describe("Security round 2 at cc633e90 (R1–R4)", () => {
		/** A pid that no longer exists: a child this process has already reaped. */
		const deadPid = () =>
			spawnSync(process.execPath, ["-e", "process.exit(0)"]).pid as number;

		/** A closing receipt exactly as a dead Stop leaves it, under a take name. */
		function craftClosing(
			dataDir: string,
			sessionId: string,
			receipt: Payload,
			taken: { pid: number; takenAt: number },
		): string {
			mkdirSync(join(dataDir, "agent-lifecycle"), { recursive: true });
			const name = `closing-${sessionId}-${taken.takenAt}-${taken.pid}-fixture.json`;
			writeFileSync(join(dataDir, "agent-lifecycle", name), JSON.stringify(receipt, null, 2), {
				mode: 0o600,
			});
			return name;
		}

		const receiptOwnedBy = (cwd: string, startedAt: string): Payload => ({
			estimateId: "fixture-leftover",
			sessionId: "s1",
			cwd,
			startedAt,
			lifecycleClient: "codex",
		});

		const recordedIds = (callsPath: string) =>
			calls(callsPath)
				.filter((call) => call.args[0] === "record-actual")
				.map((call) => call.args[call.args.indexOf("--estimate-id") + 1]);

		it("R1: without hard links the claim stays exclusive — eight Starts released together yield one estimate, three rounds (hard-link control alongside)", async () => {
			for (const noHardLinks of [true, false]) {
				const path = noHardLinks ? "exclusive-create path" : "hard-link path";
				for (let round = 1; round <= 3; round++) {
					const fx = raceFixture({ pertDelayMs: 300 }, noHardLinks ? { noHardLinks: "claim" } : {});
					// Boot eight hooks held at stdin, then set them off within a
					// millisecond of each other: all but one must find the slot taken.
					const racers = Array.from({ length: 8 }, () =>
						startHook(fx.hookPath, fx.env, codexPayload("UserPromptSubmit", "s1", fx.home), { hold: true }),
					);
					await sleep(500);
					for (const racer of racers) racer.release();
					const results = await Promise.all(racers.map((racer) => racer.done));
					const label = `${path}, round ${round}`;
					expect(
						results.map((r) => r.status).every((status) => status === 0),
						`${label}: ${results.map((r) => r.stderr).join("\n")}`,
					).toBe(true);
					expect(calls(fx.callsPath).map((call) => call.args[0]), label).toEqual(["pert-estimate"]);
					expect(receiptNames(fx.dataDir), label).toEqual(["active-s1.json"]);
					expect(JSON.parse(readReceipt(fx.dataDir, "s1"))["estimateId"], label).toBe("synthetic-id");
					const events = readJsonl(fx.log).map((event) => event["event"]);
					expect(events.filter((name) => name === "session_started"), label).toHaveLength(1);
					// The seven losers yield without spending anything: they saw the
					// pending claim, or a torn file on the exclusive-create path, and
					// left it alone.
					const allowed = ["session_started", "session_unreadable", "skip_pending_session"];
					expect([...new Set(events)].filter((name) => !allowed.includes(name as string)), label).toEqual([]);
				}
			}
		}, 30_000);

		it("R1/R2: without hard links a failed record-actual still puts the receipt back, exclusively", () => {
			const fx = raceFixture({ recordExit: 2 }, { noHardLinks: "all" });
			writeReceipt(fx.dataDir, "s1", {
				estimateId: "fixture-not-real",
				sessionId: "s1",
				cwd: fx.home,
				startedAt: new Date(Date.now() - 3_600_000).toISOString(),
				lifecycleClient: "codex",
			});
			const failed = runHook(fx.hookPath, fx.env, codexPayload("Stop", "s1", fx.home));
			expect(failed.status, failed.stderr).toBe(0);
			expect(readJsonl(fx.log).map((event) => event["event"])).toEqual(["record_actual_failed"]);
			expect(lastEvent(readJsonl(fx.log))["receipt"]).toBe("restored");
			expect(receiptNames(fx.dataDir)).toEqual(["active-s1.json"]);
			expect(JSON.parse(readReceipt(fx.dataDir, "s1"))["estimateId"]).toBe("fixture-not-real");
		});

		it("R2: adjacent turns with a record in flight — each receipt taken under its own closing name and recorded once", async () => {
			const fx = raceFixture({ recordDelayMs: 1500, distinctEstimateIds: true });
			runHook(fx.hookPath, fx.env, codexPayload("UserPromptSubmit", "s1", fx.home));
			ageReceipt(fx.dataDir, "s1", 1);
			const stop1 = startHook(fx.hookPath, fx.env, codexPayload("Stop", "s1", fx.home));
			// Turn N's record is in flight; its receipt sits under a closing name.
			const taken = await waitFor(() => {
				const names = closingNames(fx.dataDir);
				return names.length === 1 && names;
			}, "turn N's take");
			expect(receiptNames(fx.dataDir)).toEqual(taken);
			runHook(fx.hookPath, fx.env, codexPayload("UserPromptSubmit", "s1", fx.home));
			expect(JSON.parse(readReceipt(fx.dataDir, "s1"))["estimateId"]).toBe("synthetic-id-2");
			ageReceipt(fx.dataDir, "s1", 1);
			const stop2 = startHook(fx.hookPath, fx.env, codexPayload("Stop", "s1", fx.home));
			// Two records in flight under two distinct names: neither Stop can
			// take, overwrite or remove the other's receipt.
			const both = await waitFor(() => {
				const names = closingNames(fx.dataDir);
				return names.length === 2 && names;
			}, "both takes");
			expect(both[0]).toBe(taken[0]);
			const [first, second] = await Promise.all([stop1.done, stop2.done]);
			expect([first.status, second.status]).toEqual([0, 0]);
			expect(recordedIds(fx.callsPath).sort()).toEqual(["synthetic-id-1", "synthetic-id-2"]);
			const events = readJsonl(fx.log).map((event) => event["event"]);
			expect(events.filter((name) => name === "session_recorded")).toHaveLength(2);
			expect(events).not.toContain("record_actual_failed");
			expect(events).not.toContain("receipt_orphaned");
			expect(events).not.toContain("closing_orphan");
			expect(receiptNames(fx.dataDir)).toEqual([]);
		}, 30_000);

		it("R2/R3: the earlier record fails while a newer turn owns the slot — the receipt is orphaned under its own name, then reconciled", async () => {
			const fx = raceFixture({ recordDelayMs: 1500, distinctEstimateIds: true, recordExitOnce: 2 });
			runHook(fx.hookPath, fx.env, codexPayload("UserPromptSubmit", "s1", fx.home));
			ageReceipt(fx.dataDir, "s1", 1);
			const stop1 = startHook(fx.hookPath, fx.env, codexPayload("Stop", "s1", fx.home));
			await waitFor(() => closingNames(fx.dataDir).length === 1, "turn N's take");
			runHook(fx.hookPath, fx.env, codexPayload("UserPromptSubmit", "s1", fx.home));
			expect(JSON.parse(readReceipt(fx.dataDir, "s1"))["estimateId"]).toBe("synthetic-id-2");
			ageReceipt(fx.dataDir, "s1", 1);
			// Turn N's record fails; its put-back finds the slot taken.
			const first = await stop1.done;
			expect(first.status).toBe(0);
			const closing = closingNames(fx.dataDir);
			expect(closing).toHaveLength(1);
			expect(closingReceipt(fx.dataDir, closing[0] as string)["estimateId"]).toBe("synthetic-id-1");
			expect(JSON.parse(readReceipt(fx.dataDir, "s1"))["estimateId"]).toBe("synthetic-id-2");
			let events = readJsonl(fx.log);
			expect(events.map((event) => event["event"])).toEqual([
				"session_started",
				"session_started",
				"record_actual_failed",
				"receipt_orphaned",
			]);
			expect(events[3]?.["estimateId"]).toBe("synthetic-id-1");
			expect(events[3]?.["path"]).toBe(join(fx.dataDir, "agent-lifecycle", closing[0] as string));

			// The next Stop records its own turn, then — N's taker is gone —
			// retries N's actual once and clears the leftover.
			const second = await spawnHook(fx.hookPath, fx.env, codexPayload("Stop", "s1", fx.home));
			expect(second.status, second.stderr).toBe(0);
			events = readJsonl(fx.log);
			expect(events.map((event) => event["event"]).slice(4)).toEqual(["session_recorded", "closing_reconciled"]);
			expect(events[5]?.["estimateId"]).toBe("synthetic-id-1");
			expect(events[5]?.["path"]).toBe(join(fx.dataDir, "agent-lifecycle", closing[0] as string));
			expect(recordedIds(fx.callsPath)).toEqual(["synthetic-id-1", "synthetic-id-2", "synthetic-id-1"]);
			expect(closingNames(fx.dataDir)).toEqual([]);
			expect(receiptNames(fx.dataDir)).toEqual([]);
		}, 30_000);

		it("R3: a Stop killed while recording leaves its closing receipt; the next Start reconciles it and a duplicate refusal counts as recorded", async () => {
			const fx = raceFixture({ recordDelayMs: 1200, oneActualRule: true });
			runHook(fx.hookPath, fx.env, codexPayload("UserPromptSubmit", "s1", fx.home));
			ageReceipt(fx.dataDir, "s1", 1);
			const stop = startHook(fx.hookPath, fx.env, codexPayload("Stop", "s1", fx.home));
			// Taken; the CLI is recording.
			const closing = await waitFor(() => {
				const names = closingNames(fx.dataDir);
				return names.length === 1 && names;
			}, "the take");
			expect(receiptNames(fx.dataDir)).toEqual(closing);
			// Let the CLI start its record first: killing before it is spawned
			// leaves nothing to reconcile, which is the benign crash.
			await waitFor(
				() => calls(fx.callsPath).some((call) => call.args[0] === "record-actual"),
				"the CLI to start recording",
			);
			stop.child.kill("SIGKILL");
			const killed = await stop.done;
			expect(killed.status).not.toBe(0);
			expect(receiptNames(fx.dataDir)).toEqual(closing); // whole, and left behind
			expect(closingReceipt(fx.dataDir, closing[0] as string)["estimateId"]).toBe("synthetic-id");
			expect(readJsonl(fx.log).map((event) => event["event"])).toEqual(["session_started"]);
			// The orphaned CLI finishes its record, as the real one does (the
			// stub's one-actual rule notes the id when it answers).
			const recordedPath = join(fx.home, "recorded.txt");
			await waitFor(
				() => existsSync(recordedPath) && readFileSync(recordedPath, "utf8").includes("synthetic-id"),
				"the orphaned CLI's record",
			);
			expect(calls(fx.callsPath).map((call) => call.args[0])).toEqual(["pert-estimate", "record-actual"]);

			const next = runHook(fx.hookPath, fx.env, codexPayload("UserPromptSubmit", "s1", fx.home));
			expect(next.status, next.stderr).toBe(0);
			const events = readJsonl(fx.log);
			expect(events.map((event) => event["event"]).slice(1)).toEqual(["session_started", "closing_recorded_already"]);
			expect(events[events.length - 1]?.["estimateId"]).toBe("synthetic-id");
			expect(events[events.length - 1]?.["path"]).toBe(join(fx.dataDir, "agent-lifecycle", closing[0] as string));
			expect(closingNames(fx.dataDir)).toEqual([]);
			expect(receiptNames(fx.dataDir)).toEqual(["active-s1.json"]); // the new turn's own
			const retried = calls(fx.callsPath).filter((call) => call.args[0] === "record-actual");
			expect(retried).toHaveLength(2);
			// The hours the killed Stop would have recorded: taken-at minus started-at.
			expect(retried[1]?.args[retried[1].args.indexOf("--actual-hours") + 1]).toBe("1");
		}, 30_000);

		it("R3: the next Stop reconciles a leftover whose taker is gone — a retry that succeeds records it", () => {
			const fx = raceFixture();
			const now = Date.now();
			const closing = craftClosing(
				fx.dataDir,
				"s1",
				receiptOwnedBy(fx.home, new Date(now - 7_200_000).toISOString()),
				{ pid: deadPid(), takenAt: now },
			);
			const result = runHook(fx.hookPath, fx.env, codexPayload("Stop", "s1", fx.home));
			expect(result.status, result.stderr).toBe(0);
			const events = readJsonl(fx.log);
			expect(events.map((event) => event["event"])).toEqual(["stop_no_session", "closing_reconciled"]);
			expect(events[1]?.["estimateId"]).toBe("fixture-leftover");
			expect(events[1]?.["elapsedHours"]).toBe(2);
			expect(events[1]?.["path"]).toBe(join(fx.dataDir, "agent-lifecycle", closing));
			expect(calls(fx.callsPath).map((call) => call.args)).toEqual([
				["record-actual", "--estimate-id", "fixture-leftover", "--actual-hours", "2", "--format", "json"],
			]);
			expect(receiptNames(fx.dataDir)).toEqual([]);
		});

		it("R3: a retry refused for any other reason keeps the receipt under a closing_orphan line; the next event retries once more", () => {
			const fx = raceFixture({ recordExit: 3 });
			const now = Date.now();
			const closing = craftClosing(
				fx.dataDir,
				"s1",
				receiptOwnedBy(fx.home, new Date(now - 7_200_000).toISOString()),
				{ pid: deadPid(), takenAt: now },
			);
			for (const attempt of [1, 2]) {
				const result = runHook(fx.hookPath, fx.env, codexPayload("Stop", "s1", fx.home));
				expect(result.status, result.stderr).toBe(0);
				const orphan = lastEvent(readJsonl(fx.log));
				expect(orphan["event"]).toBe("closing_orphan");
				expect(orphan["reason"]).toBe("record_actual_failed");
				expect(orphan["estimateId"]).toBe("fixture-leftover");
				expect(orphan["exitCode"]).toBe(3);
				expect(orphan["path"]).toBe(join(fx.dataDir, "agent-lifecycle", closing));
				expect(closingNames(fx.dataDir)).toEqual([closing]);
				expect(calls(fx.callsPath)).toHaveLength(attempt);
			}
			expect(readJsonl(fx.log).map((event) => event["event"])).toEqual([
				"stop_no_session",
				"closing_orphan",
				"stop_no_session",
				"closing_orphan",
			]);
		});

		it("R3: a young closing receipt whose taker is alive is a Stop in flight — not touched, not logged", () => {
			const fx = raceFixture();
			const closing = craftClosing(
				fx.dataDir,
				"s1",
				receiptOwnedBy(fx.home, new Date(Date.now() - 7_200_000).toISOString()),
				{ pid: process.pid, takenAt: Date.now() },
			);
			const result = runHook(fx.hookPath, fx.env, codexPayload("Stop", "s1", fx.home));
			expect(result.status, result.stderr).toBe(0);
			expect(readJsonl(fx.log).map((event) => event["event"])).toEqual(["stop_no_session"]);
			expect(closingNames(fx.dataDir)).toEqual([closing]);
			expect(calls(fx.callsPath)).toHaveLength(0);
		});

		it("R3: an unreadable leftover, or one owned by another triple, is logged and left in place", () => {
			const fx = raceFixture();
			const now = Date.now();
			const foreign = craftClosing(
				fx.dataDir,
				"s1",
				receiptOwnedBy("/tmp", new Date(now - 7_200_000).toISOString()),
				{ pid: deadPid(), takenAt: now - 1 },
			);
			const torn = craftClosing(fx.dataDir, "s1", {}, { pid: deadPid(), takenAt: now });
			writeFileSync(join(fx.dataDir, "agent-lifecycle", torn), "{not json", { mode: 0o600 });
			const result = runHook(fx.hookPath, fx.env, codexPayload("Stop", "s1", fx.home));
			expect(result.status, result.stderr).toBe(0);
			const orphans = readJsonl(fx.log).filter((event) => event["event"] === "closing_orphan");
			const byPath = Object.fromEntries(orphans.map((event) => [event["path"], event]));
			expect(orphans).toHaveLength(2);
			expect(byPath[join(fx.dataDir, "agent-lifecycle", foreign)]?.["reason"]).toBe("other_owner");
			expect(byPath[join(fx.dataDir, "agent-lifecycle", torn)]?.["reason"]).toBe("unreadable");
			expect(readJsonl(fx.log).map((event) => event["event"])).toEqual(["stop_no_session", "closing_orphan", "closing_orphan"]);
			expect(closingNames(fx.dataDir).sort()).toEqual([foreign, torn].sort());
			expect(calls(fx.callsPath)).toHaveLength(0);
		});

		it("R4: a group- or other-writable ancestor of the package root is refused by name and --check prints it; restored, it is accepted", () => {
			// The stub root is <home>/pkg, so <home> is the ancestor under test.
			const fx = raceFixture();
			for (const mode of [0o775, 0o777]) {
				chmodSync(fx.home, mode);
				const refused = runHook(fx.hookPath, fx.env, codexPayload("UserPromptSubmit", "s1", fx.home));
				expect(refused.status).toBe(0);
				expect(refused.stderr).toContain(`writable by group or others: ${fx.home} (an ancestor of the package root)`);
				expect(lastEvent(readJsonl(fx.log))["reason"]).toBe("epoch_bin_invalid");
				const check = runHook(fx.hookPath, fx.env, {}, ["--check"]);
				expect(check.status).toBe(2);
				expect(check.stderr).toContain(`writable by group or others: ${fx.home}`);
			}
			expect(calls(fx.callsPath)).toHaveLength(0);
			chmodSync(fx.home, 0o755);
			const accepted = runHook(fx.hookPath, fx.env, codexPayload("UserPromptSubmit", "s1", fx.home));
			expect(accepted.status, accepted.stderr).toBe(0);
			expect(lastEvent(readJsonl(fx.log))["event"]).toBe("session_started");
			expect(calls(fx.callsPath)).toHaveLength(1);
		});
	});

	// ---------------------------------------------------------------------------
	// Security round 3 at 3f1c0f88 (PR review 6466713828), two required changes:
	// R5 the pin did not cover the CLI's dependencies while the hook said it
	// executed "only the pinned bytes"; R6 a receipt was trusted by name, not by
	// identity, on the mutate paths (kai's 25625, points 1 and 2, reproduced as
	// K1 and K2). Product's ruling (25627): walk — custody-check every
	// node_modules on the path from the package root to /; take first, then
	// validate the taken bytes; a removal acts only on a file this process
	// created. No override, no narrower claim.
	// ---------------------------------------------------------------------------
	describe("Security round 3 at 3f1c0f88 (R5, R6)", () => {
		/** An npm-shaped dependency tree under the stub root: one package and a .bin link to it. */
		function installDependencyTree(stubRoot: string): string {
		const tree = join(stubRoot, "node_modules");
		mkdirTrusted(tree);
		writeTrusted(
			join(tree, "commander", "package.json"),
			JSON.stringify({ name: "commander", version: "15.0.0", bin: { commander: "index.js" } }),
		);
		writeTrusted(
			join(tree, "commander", "index.js"),
			"// dependency fixture: custody-checked by the hook, never hashed\n",
		);
		mkdirTrusted(join(tree, ".bin"));
		symlinkSync(join("..", "commander", "index.js"), join(tree, ".bin", "commander"), "file");
		return tree;
		}

		const recordCalls = (callsPath: string) =>
		calls(callsPath)
			.filter((call) => call.args[0] === "record-actual")
			.map((call) => call.args[call.args.indexOf("--estimate-id") + 1]);

		describe("R5: the dependency trees are custody-checked, and the hook says exactly that", () => {
		it("a dependency file writable by group or others refuses the runtime by name — at Start and from --check", () => {
			const fx = raceFixture();
			installDependencyTree(fx.stubRoot);
			const offender = join(fx.stubRoot, "node_modules", "commander", "index.js");
			chmodSync(offender, 0o664);
			const refused = runHook(fx.hookPath, fx.env, codexPayload("UserPromptSubmit", "s1", fx.home));
			expect(refused.status).toBe(0);
			expect(refused.stderr).toContain(
				`writable by group or others: ${offender} (a dependency tree of the runtime`,
			);
			expect(lastEvent(readJsonl(fx.log))["reason"]).toBe("epoch_bin_invalid");
			expect(calls(fx.callsPath)).toHaveLength(0);
			expect(existsSync(receiptPath(fx.dataDir, "s1"))).toBe(false);
			const check = runHook(fx.hookPath, fx.env, {}, ["--check"]);
			expect(check.status).toBe(2);
			expect(check.stderr).toContain(`writable by group or others: ${offender}`);
		});

		it("a group-writable directory inside a dependency tree is refused by name", () => {
			const fx = raceFixture();
			installDependencyTree(fx.stubRoot);
			const offender = join(fx.stubRoot, "node_modules", "commander");
			chmodSync(offender, 0o775);
			const refused = runHook(fx.hookPath, fx.env, codexPayload("UserPromptSubmit", "s1", fx.home));
			expect(refused.stderr).toContain(
				`writable by group or others: ${offender} (a dependency tree of the runtime`,
			);
			expect(calls(fx.callsPath)).toHaveLength(0);
		});

		it("a node_modules above the package root is on the path and is checked too", () => {
			const fx = raceFixture();
			const offender = join(fx.home, "node_modules", "leftover", "index.js");
			writeTrusted(offender, "// stale global-style install\n");
			chmodSync(offender, 0o664);
			const refused = runHook(fx.hookPath, fx.env, codexPayload("UserPromptSubmit", "s1", fx.home));
			expect(refused.stderr).toContain(
				`writable by group or others: ${offender} (a dependency tree of the runtime, resolved from ${join(fx.home, "node_modules")})`,
			);
			expect(calls(fx.callsPath)).toHaveLength(0);
		});

		it("an npm-shaped tree — a .bin symlink inside it — is accepted, and --check states what is and is not verified", () => {
			const fx = raceFixture();
			const tree = installDependencyTree(fx.stubRoot);
			const started = runHook(fx.hookPath, fx.env, codexPayload("UserPromptSubmit", "s1", fx.home));
			expect(started.status, started.stderr).toBe(0);
			expect(lastEvent(readJsonl(fx.log))["event"]).toBe("session_started");
			const check = runHook(fx.hookPath, fx.env, {}, ["--check"]);
			expect(check.status, check.stderr).toBe(0);
			const [first, pinned, trees, ...rest] = check.stdout.trim().split("\n");
			expect(first).toBe(`${join(fx.stubRoot, "dist", "index.js")} ${STUB_VERSION}`);
			expect(pinned).toBe(
				`verified: package.json and 2 files under dist/ match the ${STUB_VERSION} pin (sha256) and are owned by the current user, not writable by group or others; every directory from the package root up to / is owned by root or the current user, not writable by group or others`,
			);
			expect(trees).toBe(
				"dependency trees, custody-checked (every file and directory owned by root or the current user, not writable by group or others; symlinks followed), NOT content-pinned:",
			);
			expect(rest).toEqual([`  ${tree}: files 2, directories 3, symlinks 1`]);
			// Without any node_modules on the path, --check says so rather than implying a tree was checked.
			const bare = raceFixture();
			const bareCheck = runHook(bare.hookPath, bare.env, {}, ["--check"]);
			expect(bareCheck.stdout.trim().split("\n").at(-1)).toBe(
				"dependency trees: none — no node_modules exists on the path from the package root to /",
			);
		});

		it("a symlink is followed to its target: a group-writable target is refused, a clean one accepted, a dangling link refused", () => {
			const fx = raceFixture();
			const tree = installDependencyTree(fx.stubRoot);
			const elsewhere = join(fx.home, "elsewhere");
			mkdirTrusted(elsewhere);
			writeTrusted(join(elsewhere, "index.js"), "// linked dependency\n");
			symlinkSync(elsewhere, join(tree, "linked"), "dir");
			const link = join(tree, "linked");

			chmodSync(elsewhere, 0o775);
			const refused = runHook(fx.hookPath, fx.env, codexPayload("UserPromptSubmit", "s1", fx.home));
			expect(refused.stderr).toContain(
				`writable by group or others: ${elsewhere} (symlinked from ${link})`,
			);
			expect(calls(fx.callsPath)).toHaveLength(0);

			chmodSync(elsewhere, 0o755);
			const accepted = runHook(fx.hookPath, fx.env, codexPayload("UserPromptSubmit", "s1", fx.home));
			expect(accepted.status, accepted.stderr).toBe(0);
			expect(calls(fx.callsPath)).toHaveLength(1);

			unlinkSync(join(tree, "linked"));
			const dangling = join(tree, "dangling");
			symlinkSync(join(tree, "no-such-package", "index.js"), dangling, "file");
			const torn = runHook(fx.hookPath, fx.env, codexPayload("UserPromptSubmit", "s2", fx.home));
			expect(torn.stderr).toContain(`dangling symlink: ${dangling}`);
			expect(calls(fx.callsPath)).toHaveLength(1);
		});
		});

		describe("R6: receipts are acted on by identity — take first, then validate the taken bytes", () => {
		// The lines right before each take: the Stop's in stopTurn, the Start's
		// take of a receipt it judged stale in startTurn. The block lands between
		// the read and the take, where another process can change the name.
		const STOP_TAKE_ANCHOR = "	const closingFile = closingFileFor(sessionId);";
		const START_TAKE_ANCHOR = "			const takeName = closingFileFor(sessionId);";
		/**
		 * What another process does in the gap: with TEST_INTERLEAVE_DEAD_PID, a
		 * Stop takes the receipt and dies (its take name carries the dead pid);
		 * then a receipt read from TEST_INTERLEAVE lands at the active name.
		 */
		const INTERLEAVE = [
			"if (process.env.TEST_INTERLEAVE) {",
			'	const __fs = await import("node:fs");',
			"	if (process.env.TEST_INTERLEAVE_DEAD_PID) {",
			"		__fs.renameSync(sessionFile, `${LOG_DIR}/closing-${safeSessionId(sessionId)}-${Date.now()}-${process.env.TEST_INTERLEAVE_DEAD_PID}-dead.json`);",
			"	}",
			"	__fs.writeFileSync(sessionFile, __fs.readFileSync(process.env.TEST_INTERLEAVE), { mode: 0o600 });",
			"}",
		].join("\n");

		const laterReceipt = (fx: ReturnType<typeof raceFixture>, estimateId: string, hoursAgo: number) => ({
			estimateId,
			sessionId: "s1",
			cwd: fx.home,
			startedAt: new Date(Date.now() - hoursAgo * 3_600_000).toISOString(),
			lifecycleClient: "codex",
		});

		it("K1: between a Stop's read and its take a newer receipt lands at the name — preserved, and nothing recorded from the read", () => {
			const fx = raceFixture({ distinctEstimateIds: true });
			runHook(fx.hookPath, fx.env, codexPayload("UserPromptSubmit", "s1", fx.home));
			ageReceipt(fx.dataDir, "s1", 1);
			const first = String(JSON.parse(readReceipt(fx.dataDir, "s1"))["estimateId"]);
			// Stop D: takes the receipt and dies.
			const deadPid = spawnSync(process.execPath, ["-e", "process.exit(0)"]).pid as number;
			const newer = join(fx.home, "newer.json");
			writeFileSync(newer, JSON.stringify(laterReceipt(fx, "newer-turn", 0.5)));
			const hookPath = writeHook(join(fx.home, "hook-k1"), {
				pin: pinFor(fx.stubRoot),
				interleave: { anchor: STOP_TAKE_ANCHOR, injected: INTERLEAVE },
			});
			const stop = runHook(
				hookPath,
				{ ...fx.env, TEST_INTERLEAVE: newer, TEST_INTERLEAVE_DEAD_PID: String(deadPid) },
				codexPayload("Stop", "s1", fx.home),
			);
			expect(stop.status, stop.stderr).toBe(0);
			// The newer receipt is intact at the active name; the one the dead
			// Stop took is reconciled once — by the ledger, never from the read.
			expect(JSON.parse(readReceipt(fx.dataDir, "s1"))["estimateId"]).toBe("newer-turn");
			expect(receiptNames(fx.dataDir)).toEqual(["active-s1.json"]);
			expect(recordCalls(fx.callsPath)).toEqual([first]);
			const events = readJsonl(fx.log);
			expect(events.map((event) => event["event"])).toEqual([
				"session_started",
				"receipt_take_mismatch",
				"closing_reconciled",
			]);
			expect(events[1]).toMatchObject({
				hookEvent: "Stop",
				expected: `estimate ${first}`,
				found: "estimate newer-turn",
				reason: "different_receipt",
				action: "put_back",
			});
			expect(events[2]).toMatchObject({ estimateId: first });
		}, 30_000);

		it("K2: a Start that judged a receipt stale finds a fresh one at the take — preserved, and no second estimate spent", () => {
			const fx = raceFixture();
			writeReceipt(fx.dataDir, "s1", laterReceipt(fx, "stale-13h", 13));
			const fresh = join(fx.home, "fresh.json");
			writeFileSync(fresh, JSON.stringify(laterReceipt(fx, "fresh-valid", 0.2)));
			const hookPath = writeHook(join(fx.home, "hook-k2"), {
				pin: pinFor(fx.stubRoot),
				interleave: { anchor: START_TAKE_ANCHOR, injected: INTERLEAVE },
			});
			const start = runHook(
				hookPath,
				{ ...fx.env, TEST_INTERLEAVE: fresh },
				codexPayload("UserPromptSubmit", "s1", fx.home),
			);
			expect(start.status, start.stderr).toBe(0);
			expect(JSON.parse(readReceipt(fx.dataDir, "s1"))["estimateId"]).toBe("fresh-valid");
			expect(receiptNames(fx.dataDir)).toEqual(["active-s1.json"]);
			expect(calls(fx.callsPath)).toHaveLength(0);
			const events = readJsonl(fx.log);
			expect(events.map((event) => event["event"])).toEqual([
				"receipt_take_mismatch",
				"skip_existing_session",
			]);
			expect(events[0]).toMatchObject({
				hookEvent: "UserPromptSubmit",
				expected: "estimate stale-13h",
				found: "estimate fresh-valid",
				reason: "skip_existing_session",
				action: "put_back",
			});
		}, 30_000);

		it("after the CLI call, a Start replaces its claim only by identity — a later turn's receipt at the name is neither removed nor overwritten", async () => {
			const fx = raceFixture({ pertDelayMs: 1500, distinctEstimateIds: true });
			const start = startHook(fx.hookPath, fx.env, codexPayload("UserPromptSubmit", "s1", fx.home));
			await waitFor(
				() => existsSync(receiptPath(fx.dataDir, "s1")) && calls(fx.callsPath).length === 1,
				"the claim and the CLI call",
			);
			// The estimate is in flight; a later turn's final receipt takes the name.
			renameSync(receiptPath(fx.dataDir, "s1"), join(fx.home, "displaced-claim.json"));
			writeReceipt(fx.dataDir, "s1", laterReceipt(fx, "later-turn", 1));
			const done = await start.done;
			expect(done.status, done.stderr).toBe(0);
			// The later receipt is untouched. The Start's own final receipt is
			// whole under a closing name, and the ledger names both.
			expect(JSON.parse(readReceipt(fx.dataDir, "s1"))["estimateId"]).toBe("later-turn");
			const closings = closingNames(fx.dataDir);
			expect(closings).toHaveLength(1);
			expect(closingReceipt(fx.dataDir, closings[0] as string)["estimateId"]).toBe("synthetic-id-1");
			const events = readJsonl(fx.log);
			expect(events.map((event) => event["event"])).toEqual([
				"receipt_take_mismatch",
				"receipt_orphaned",
				"session_started",
			]);
			expect(events[0]).toMatchObject({
				expected: expect.stringMatching(/^claim \d+-[0-9a-z]{1,8}$/),
				found: "estimate later-turn",
				reason: "not_this_claim",
				action: "put_back",
			});
			expect(events[2]).toMatchObject({ estimateId: "synthetic-id-1", receipt: "closing" });
			// The next Stop records the later turn and clears the orphan, whose
			// elapsed is below the minimum.
			const stop = await spawnHook(fx.hookPath, fx.env, codexPayload("Stop", "s1", fx.home));
			expect(stop.status, stop.stderr).toBe(0);
			const after = readJsonl(fx.log).slice(3);
			expect(after.map((event) => event["event"])).toEqual(["session_recorded", "session_skipped"]);
			expect(after[1]).toMatchObject({ reason: "below_minimum_actual", estimateId: "synthetic-id-1" });
			expect(receiptNames(fx.dataDir)).toEqual([]);
			expect(recordCalls(fx.callsPath)).toEqual(["later-turn"]);
		}, 30_000);

		it("after a failed estimate, a Start releases only its own claim — a later turn's receipt at the name survives", async () => {
			const fx = raceFixture({ pertDelayMs: 1500 });
			// pert-estimate answers without a feedbackRef: the estimate fails.
			const stub = readFileSync(join(fx.stubRoot, "dist", "index.js"), "utf8");
			expect(stub).toContain("feedbackRef: id, expected: 1");
			writeTrusted(
				join(fx.stubRoot, "dist", "index.js"),
				stub.replace("feedbackRef: id, expected: 1", "expected: 1"),
			);
			const hookPath = writeHook(join(fx.home, "hook"), { pin: pinFor(fx.stubRoot) });
			const start = startHook(hookPath, fx.env, codexPayload("UserPromptSubmit", "s1", fx.home));
			await waitFor(() => calls(fx.callsPath).length === 1, "the CLI call");
			renameSync(receiptPath(fx.dataDir, "s1"), join(fx.home, "displaced-claim.json"));
			writeReceipt(fx.dataDir, "s1", laterReceipt(fx, "later-turn", 1));
			const done = await start.done;
			expect(done.status, done.stderr).toBe(0);
			expect(JSON.parse(readReceipt(fx.dataDir, "s1"))["estimateId"]).toBe("later-turn");
			expect(receiptNames(fx.dataDir)).toEqual(["active-s1.json"]);
			const events = readJsonl(fx.log);
			expect(events.map((event) => event["event"])).toEqual(["estimate_failed", "receipt_take_mismatch"]);
			expect(events[1]).toMatchObject({ reason: "not_this_claim", action: "put_back" });
		}, 30_000);

		it("a duplicate Start inside the final-publication gap yields to the fence: one estimate, the first Start's receipt published", () => {
			const fx = raceFixture({ distinctEstimateIds: true });
			// Injected after the finalizing Start has taken its own claim and
			// before it publishes: the active name is empty at that instant. A
			// full duplicate Start runs to completion inside it.
			const GAP_ANCHOR =
				"\t\tif (outcome !== \"removed\") return orphanFinalReceipt(sessionId, receipt, bytes);";
			const DUPLICATE_START = [
				"if (process.env.TEST_INTERLEAVE_DUPLICATE_START) {",
				'	const __cp = await import("node:child_process");',
				'	const __url = await import("node:url");',
				"	__cp.spawnSync(",
				"		process.execPath,",
				'		[__url.fileURLToPath(import.meta.url), "UserPromptSubmit"],',
				"		{",
				'			input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: sessionId, cwd: receipt.cwd, prompt: "hello" }),',
				"			env: process.env,",
				'			encoding: "utf8",',
				"			timeout: 30000,",
				"		},",
				"	);",
				"}",
			].join("\n");
			const hookPath = writeHook(join(fx.home, "hook-gap"), {
				pin: pinFor(fx.stubRoot),
				interleave: { anchor: GAP_ANCHOR, injected: DUPLICATE_START },
			});
			const start = runHook(
				hookPath,
				{ ...fx.env, TEST_INTERLEAVE_DUPLICATE_START: "1" },
				codexPayload("UserPromptSubmit", "s1", fx.home),
			);
			expect(start.status, start.stderr).toBe(0);
			// The duplicate released its claim and spent nothing; the first
			// Start's final receipt holds the slot; no fence, no orphan remains.
			expect(calls(fx.callsPath).map((call) => call.args[0])).toEqual(["pert-estimate"]);
			expect(receiptNames(fx.dataDir)).toEqual(["active-s1.json"]);
			expect(JSON.parse(readReceipt(fx.dataDir, "s1"))["estimateId"]).toBe("synthetic-id-1");
			const events = readJsonl(fx.log);
			expect(events.map((event) => event["event"])).toEqual([
				"skip_pending_session",
				"session_started",
			]);
			expect(events[0]).toMatchObject({ sessionId: "s1", reason: "finalizing" });
			expect(events[1]).toMatchObject({ estimateId: "synthetic-id-1" });
			expect(events[1]).not.toHaveProperty("receipt");
		}, 30_000);

		it("late finalization when the newer slot was freed: the old estimate's receipt never becomes current", async () => {
			const fx = raceFixture({ pertDelayMs: 1500, distinctEstimateIds: true });
			const start = startHook(fx.hookPath, fx.env, codexPayload("UserPromptSubmit", "s1", fx.home));
			await waitFor(
				() => existsSync(receiptPath(fx.dataDir, "s1")) && calls(fx.callsPath).length === 1,
				"the claim and the CLI call",
			);
			// The claim is displaced by a later turn's receipt, which is then
			// finalized and gone before this Start's estimate returns.
			renameSync(receiptPath(fx.dataDir, "s1"), join(fx.home, "displaced-claim.json"));
			writeReceipt(fx.dataDir, "s1", laterReceipt(fx, "later-turn", 1));
			renameSync(receiptPath(fx.dataDir, "s1"), join(fx.home, "later-turn-taken.json"));
			const done = await start.done;
			expect(done.status, done.stderr).toBe(0);
			// The slot stays empty; the late final receipt is whole under a
			// closing name and the ledger names both.
			expect(receiptNames(fx.dataDir).filter((name) => name.startsWith("active-"))).toEqual([]);
			const closings = closingNames(fx.dataDir);
			expect(closings).toHaveLength(1);
			expect(closingReceipt(fx.dataDir, closings[0] as string)["estimateId"]).toBe("synthetic-id-1");
			const events = readJsonl(fx.log);
			expect(events.map((event) => event["event"])).toEqual([
				"receipt_take_mismatch",
				"receipt_orphaned",
				"session_started",
			]);
			expect(events[0]).toMatchObject({
				expected: expect.stringMatching(/^claim \d+-[0-9a-z]{1,8}$/),
				found: "missing",
				reason: "claim_gone",
				action: "none",
			});
			expect(events[2]).toMatchObject({ estimateId: "synthetic-id-1", receipt: "closing" });
			// The next Stop finds no pair to record and clears the orphan.
			const stop = await spawnHook(fx.hookPath, fx.env, codexPayload("Stop", "s1", fx.home));
			expect(stop.status, stop.stderr).toBe(0);
			expect(readJsonl(fx.log).map((event) => event["event"]).slice(3)).toEqual([
				"stop_no_session",
				"session_skipped",
			]);
			expect(receiptNames(fx.dataDir)).toEqual([]);
			expect(recordCalls(fx.callsPath)).toEqual([]);
		}, 30_000);
		});

	describe("Security round 4 at 39714deb: the handover fence fails closed and names the claim it refuses (R7, R8)", () => {
		// The finalizer's gap: after its own claim is taken, before the publish.
		const GAP_ANCHOR =
			"		if (outcome !== \"removed\") return orphanFinalReceipt(sessionId, receipt, bytes);";
		// The fence write's first argument: replaced by a throw, the write fails where it stands.
		const FENCE_WRITE_ARG = "			fenceFileFor(sessionId, identity.claimId),";
		// The publish itself: a throw right before it, inside the handover, is a receipt write that fails after the estimate was spent.
		const PUBLISH_IN_LOOP = "			published = publishExclusive(sessionFile, bytes);";
		// The claimant's look for the fence or the marker, right after its claim.
		const LOOK = "	const holding = handoverHolding(sessionId, claimId);";
		// The claim: a Start held here has passed its pre-claim look and has not claimed yet.
		const CLAIM = "	let claimed = publishExclusive(sessionFile, claimBytes);";
		// Right before the estimate call: a duplicate spawned here passes the pre-claim look while no fence exists.
		const BEFORE_ESTIMATE =
			"	const pessimistic = envNumber(\"EPOCH_LIFECYCLE_PESSIMISTIC_HOURS\", 3);";
		const syncSleep = (ms: number) =>
			`Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${ms});`;
		const heldUntil = (path: string) =>
			`const deadline = Date.now() + 10000;\n while (!__fs.existsSync(${path}) && Date.now() < deadline) ${syncSleep(2)}`;
		const startArgs = (callsPath: string) =>
			calls(callsPath).map((call) => call.args[0]);

		it("R7: a fence that cannot be written fails closed — the claim stays, the receipt is orphaned, a duplicate Start spends nothing", async () => {
			const fx = raceFixture({ distinctEstimateIds: true });
			// On the previous head a full duplicate Start ran to completion inside
			// the gap and claimed the unfenced slot; it is still spawned there, so
			// a hook that takes the claim without a fence is caught by behaviour.
			const DUPLICATE_START = [
				"if (process.env.TEST_R7_DUPLICATE_START) {",
				'	const __cp = await import("node:child_process");',
				'	const __url = await import("node:url");',
				"	__cp.spawnSync(",
				"		process.execPath,",
				'		[__url.fileURLToPath(import.meta.url), "UserPromptSubmit"],',
				"		{",
				'			input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: sessionId, cwd: receipt.cwd, prompt: "hello" }),',
				'			env: { ...process.env, TEST_R7_DUPLICATE_START: "0" },',
				'			encoding: "utf8",',
				"			timeout: 30000,",
				"		},",
				"	);",
				"}",
			].join("\n");
			const hookPath = writeHook(join(fx.home, "hook-r7"), {
				pin: pinFor(fx.stubRoot),
				substitute: {
					line: FENCE_WRITE_ARG,
					replacement: '(() => { throw Object.assign(new Error("fixture: the fence cannot be written"), { code: "EACCES" }); })(),',
				},
				interleave: { anchor: GAP_ANCHOR, injected: DUPLICATE_START },
			});
			const start = runHook(
				hookPath,
				{ ...fx.env, TEST_R7_DUPLICATE_START: "1" },
				codexPayload("UserPromptSubmit", "s1", fx.home),
			);
			expect(start.status, start.stderr).toBe(0);
			expect(start.stderr).toContain("could not raise the handover fence");
			// The claim is the active name, pending and carrying its id; the
			// receipt is whole under a closing name; no fence was written or left.
			const active = JSON.parse(readReceipt(fx.dataDir, "s1")) as Payload;
			expect(active["estimateId"]).toBeUndefined();
			expect(active["claimId"]).toMatch(/^\d+-[0-9a-z]{1,8}$/);
			const closings = closingNames(fx.dataDir);
			expect(closings).toHaveLength(1);
			expect(closingReceipt(fx.dataDir, closings[0] as string)["estimateId"]).toBe("synthetic-id-1");
			expect(receiptNames(fx.dataDir).filter((name) => name.startsWith("inflight-"))).toEqual([]);
			let events = readJsonl(fx.log);
			expect(events.map((event) => event["event"])).toEqual([
				"handover_refused",
				"receipt_orphaned",
				"session_started",
			]);
			expect(events[0]).toMatchObject({
				sessionId: "s1",
				estimateId: "synthetic-id-1",
				reason: "EACCES",
				claim: "left_in_place",
			});
			expect(events[0]).toMatchObject({ claimId: active["claimId"] });
			expect(events[2]).toMatchObject({ estimateId: "synthetic-id-1", receipt: "closing" });
			// A Start afterwards finds the claim still holding the slot and spends
			// nothing; its reconcile clears the orphan, which is below the minimum actual.
			const second = runHook(hookPath, fx.env, codexPayload("UserPromptSubmit", "s1", fx.home));
			expect(second.status, second.stderr).toBe(0);
			expect(startArgs(fx.callsPath)).toEqual(["pert-estimate"]);
			events = readJsonl(fx.log);
			expect(events.map((event) => event["event"]).slice(3)).toEqual([
				"skip_pending_session",
				"session_skipped",
			]);
			expect(receiptNames(fx.dataDir)).toEqual(["active-s1.json"]);
			// The next Stop has no pair to record and leaves the claim.
			const stop = await spawnHook(hookPath, fx.env, codexPayload("Stop", "s1", fx.home));
			expect(stop.status, stop.stderr).toBe(0);
			expect(readJsonl(fx.log).map((event) => event["event"]).slice(5)).toEqual([
				"stop_before_estimate",
			]);
			expect(receiptNames(fx.dataDir)).toEqual(["active-s1.json"]);
			expect(recordCalls(fx.callsPath)).toEqual([]);
		}, 30_000);

		it("after the estimate is spent, a receipt write that fails never releases the claim unfenced: a duplicate Start spends nothing", () => {
			const fx = raceFixture({ distinctEstimateIds: true });
			const hookPath = writeHook(join(fx.home, "hook-write-fail"), {
				pin: pinFor(fx.stubRoot),
				interleave: {
					anchor: PUBLISH_IN_LOOP,
					injected: 'throw Object.assign(new Error("fixture: no space left on device"), { code: "ENOSPC" });',
					before: true,
				},
			});
			const start = runHook(hookPath, fx.env, codexPayload("UserPromptSubmit", "s1", fx.home));
			expect(start.status, start.stderr).toBe(0);
			expect(start.stderr).toContain("the session claim is restored");
			// The claim is back at the active name, behind the fence, carrying its
			// id; the receipt is whole under a closing name; no fence was left.
			const active = JSON.parse(readReceipt(fx.dataDir, "s1")) as Payload;
			expect(active["estimateId"]).toBeUndefined();
			expect(active["claimId"]).toMatch(/^\d+-[0-9a-z]{1,8}$/);
			const closings = closingNames(fx.dataDir);
			expect(closings).toHaveLength(1);
			expect(closingReceipt(fx.dataDir, closings[0] as string)["estimateId"]).toBe("synthetic-id-1");
			expect(receiptNames(fx.dataDir).filter((name) => name.startsWith("inflight-"))).toEqual([]);
			const events = readJsonl(fx.log);
			expect(events.map((event) => event["event"])).toEqual([
				"handover_incomplete",
				"receipt_orphaned",
				"session_started",
			]);
			expect(events[0]).toMatchObject({
				reason: "ENOSPC",
				estimateId: "synthetic-id-1",
				claim: "restored",
			});
			expect(events[0]).toMatchObject({ claimId: active["claimId"] });
			expect(events[2]).toMatchObject({ estimateId: "synthetic-id-1", receipt: "closing" });
			// A duplicate Start finds the slot held and spends nothing; its
			// reconcile clears the orphan, which is below the minimum actual.
			const second = runHook(hookPath, fx.env, codexPayload("UserPromptSubmit", "s1", fx.home));
			expect(second.status, second.stderr).toBe(0);
			expect(startArgs(fx.callsPath)).toEqual(["pert-estimate"]);
			expect(readJsonl(fx.log).map((event) => event["event"]).slice(3)).toEqual([
				"skip_pending_session",
				"session_skipped",
			]);
			expect(receiptNames(fx.dataDir)).toEqual(["active-s1.json"]);
		}, 30_000);

		it("R8: a duplicate Start held past the publish retries yields on the marker naming its claim: one estimate", async () => {
			const fx = raceFixture({ distinctEstimateIds: true });
			const fixtureDir = join(fx.home, "fixture");
			mkdirSync(fixtureDir, { recursive: true });
			const fixtureFile = (name: string) => `join(process.env.TEST_FIXTURE_DIR, "${name}")`;
			// The first Start spawns a full duplicate before its estimate call and
			// waits until the duplicate has passed its pre-claim look (no fence
			// yet). The duplicate is held before its claim until the first Start
			// has taken its own claim — the gap — claims in that instant, and is
			// held again for 1500 ms, past the publish retries, before it looks
			// for the fence.
			const SPAWN = [
				"if (process.env.TEST_R8_SPAWN === \"1\") {",
				'	const __cp = await import("node:child_process");',
				'	const __url = await import("node:url");',
				'	const __fs = await import("node:fs");',
				`	__fs.writeFileSync(${fixtureFile("duplicate-stdin.txt")}, JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: sessionId, cwd: owner.cwd, prompt: "hello" }) + "\\n");`,
				"	__cp.spawn(",
				"		process.execPath,",
				'		[__url.fileURLToPath(import.meta.url), "UserPromptSubmit"],',
				"		{",
				'			env: { ...process.env, TEST_R8_SPAWN: "0", TEST_R8_HELD: "1" },',
				`			stdio: [__fs.openSync(${fixtureFile("duplicate-stdin.txt")}, "r"), "ignore", "ignore"],`,
				"		},",
				"	).unref();",
				`	${heldUntil(fixtureFile("look-passed.txt"))}`,
				"}",
			].join("\n");
			const HELD_BEFORE_CLAIM = [
				"if (process.env.TEST_R8_HELD === \"1\") {",
				'	const __fs = await import("node:fs");',
				`	__fs.writeFileSync(${fixtureFile("look-passed.txt")}, "1");`,
				`	${heldUntil(fixtureFile("gap-open.txt"))}`,
				"}",
			].join("\n");
			const GAP_SIGNAL = [
				"if (process.env.TEST_R8_SPAWN === \"1\") {",
				'	const __fs = await import("node:fs");',
				`	__fs.writeFileSync(${fixtureFile("gap-open.txt")}, "1");`,
				`	${heldUntil("sessionFile")}`,
				"}",
			].join("\n");
			const HELD_AFTER_CLAIM = `if (process.env.TEST_R8_HELD === "1") ${syncSleep(1500)}`;
			const hookPath = writeHook(join(fx.home, "hook-r8"), {
				pin: pinFor(fx.stubRoot),
				interleave: [
					{ anchor: BEFORE_ESTIMATE, injected: SPAWN },
					{ anchor: CLAIM, injected: HELD_BEFORE_CLAIM, before: true },
					{ anchor: GAP_ANCHOR, injected: GAP_SIGNAL },
					{ anchor: LOOK, injected: HELD_AFTER_CLAIM, before: true },
				],
			});
			const start = await spawnHook(
				hookPath,
				{ ...fx.env, TEST_R8_SPAWN: "1", TEST_FIXTURE_DIR: fixtureDir },
				codexPayload("UserPromptSubmit", "s1", fx.home),
			);
			expect(start.status, start.stderr).toBe(0);
			// The duplicate settles: it yields on the marker, releases its claim,
			// removes the marker, and its own reconcile clears the orphan.
			await waitFor(
				() =>
					readJsonl(fx.log).some((event) => event["event"] === "session_skipped") &&
					receiptNames(fx.dataDir).length === 0,
				"the duplicate's yield and the orphan's clearance",
			);
			expect(startArgs(fx.callsPath)).toEqual(["pert-estimate"]);
			expect(receiptNames(fx.dataDir)).toEqual([]);
			const events = readJsonl(fx.log);
			expect(events.map((event) => event["event"])).toEqual([
				"handover_yield_requested",
				"receipt_orphaned",
				"session_started",
				"skip_pending_session",
				"session_skipped",
			]);
			expect(events[0]).toMatchObject({
				sessionId: "s1",
				estimateId: "synthetic-id-1",
				foreignClaimId: expect.stringMatching(/^\d+-[0-9a-z]{1,8}$/),
				claimId: expect.stringMatching(/^\d+-[0-9a-z]{1,8}$/),
			});
			expect(events[0]).toMatchObject({ foreignClaimId: expect.stringMatching(/^\d+-[0-9a-z]{1,8}$/) });
			expect((events[0] as Event)["foreignClaimId"]).not.toBe((events[0] as Event)["claimId"]);
			expect(events[2]).toMatchObject({ estimateId: "synthetic-id-1", receipt: "closing" });
			expect(events[3]).toMatchObject({ sessionId: "s1", reason: "handed_over" });
			expect(events[3]).not.toHaveProperty("estimateId");
			expect(events[4]).toMatchObject({ estimateId: "synthetic-id-1", reason: "below_minimum_actual" });
		}, 30_000);

		it("a marker naming the claim is honoured while young and cleared once older than the pending window", () => {
			const fx = raceFixture({ distinctEstimateIds: true });
			const MARKER = [
				"if (process.env.TEST_MARKER_AGE_MINUTES) {",
				'	const __fs = await import("node:fs");',
				'	const claim = JSON.parse(__fs.readFileSync(sessionFile, "utf8")).claimId;',
				`	__fs.writeFileSync(join(LOG_DIR, "handed-s1-" + claim + ".json"), JSON.stringify({ sessionId, claimId: claim, at: new Date(Date.now() - Number(process.env.TEST_MARKER_AGE_MINUTES) * 60000).toISOString() }), { mode: 0o600 });`,
				"}",
			].join("\n");
			const hookPath = writeHook(join(fx.home, "hook-marker"), {
				pin: pinFor(fx.stubRoot),
				interleave: { anchor: LOOK, injected: MARKER, before: true },
			});
			// Young: the Start yields, spends nothing, and removes the marker.
			const young = runHook(
				hookPath,
				{ ...fx.env, TEST_MARKER_AGE_MINUTES: "0" },
				codexPayload("UserPromptSubmit", "s1", fx.home),
			);
			expect(young.status, young.stderr).toBe(0);
			expect(startArgs(fx.callsPath)).toEqual([]);
			expect(receiptNames(fx.dataDir)).toEqual([]);
			expect(readJsonl(fx.log)).toMatchObject([{ event: "skip_pending_session", sessionId: "s1", reason: "handed_over" }]);
			// Six minutes old: a leftover — removed, and the Start proceeds.
			const old = runHook(
				hookPath,
				{ ...fx.env, TEST_MARKER_AGE_MINUTES: "6" },
				codexPayload("UserPromptSubmit", "s1", fx.home),
			);
			expect(old.status, old.stderr).toBe(0);
			expect(startArgs(fx.callsPath)).toEqual(["pert-estimate"]);
			expect(receiptNames(fx.dataDir)).toEqual(["active-s1.json"]);
			expect(JSON.parse(readReceipt(fx.dataDir, "s1"))["estimateId"]).toBe("synthetic-id-1");
			expect(readJsonl(fx.log).map((event) => event["event"])).toEqual(["skip_pending_session", "session_started"]);
		}, 30_000);

		it("a claim displaced before the estimate call is neither spent for nor touched", () => {
			const fx = raceFixture({ distinctEstimateIds: true });
			const DISPLACE = [
				'	const __fs = await import("node:fs");',
				'	__fs.renameSync(sessionFile, join(process.env.TEST_FIXTURE_DIR, "displaced-claim.json"));',
				"	// A later turn's receipt now holds the name.",
				'	__fs.writeFileSync(sessionFile, JSON.stringify({ sessionId, cwd: owner.cwd, lifecycleClient: owner.client, claimId: "9999-later", startedAt: new Date().toISOString(), estimateId: "synthetic-id-9", cli: "stub" }), { mode: 0o600 });',
			].join("\n");
			const fixtureDir = join(fx.home, "fixture");
			mkdirSync(fixtureDir, { recursive: true });
			const hookPath = writeHook(join(fx.home, "hook-displaced"), {
				pin: pinFor(fx.stubRoot),
				interleave: { anchor: LOOK, injected: DISPLACE, before: true },
			});
			const start = runHook(
				hookPath,
				{ ...fx.env, TEST_FIXTURE_DIR: fixtureDir },
				codexPayload("UserPromptSubmit", "s1", fx.home),
			);
			expect(start.status, start.stderr).toBe(0);
			expect(startArgs(fx.callsPath)).toEqual([]);
			expect(JSON.parse(readReceipt(fx.dataDir, "s1"))["estimateId"]).toBe("synthetic-id-9");
			expect(readJsonl(fx.log)).toMatchObject([{ event: "skip_pending_session", sessionId: "s1", reason: "claim_displaced" }]);
		}, 30_000);
	});
	});
});
