import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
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

function tempRoot(prefix: string): string {
	const root = mkdtempSync(join(tmpdir(), prefix));
	tempRoots.push(root);
	return root;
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
	// hook's custody check refuses, as it refuses 0664 files.
	mkdirSync(dirname(path), { recursive: true });
	chmodSync(dirname(path), 0o755);
	writeFileSync(path, content);
	chmodSync(path, mode);
}

/**
 * A copy of the hook, optionally with the Kimi hold lifted (the qualification's
 * future-contract fixture) and/or the runtime pin replaced by a fixture pin.
 * Each substitution must actually change the text, so a renamed constant or a
 * dropped pin block fails here instead of silently testing the wrong hook.
 */
function writeHook(
	dir: string,
	options: { liftKimiHold?: boolean; pin?: RuntimePin } = {},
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
			`/* runtime-pin:begin */${JSON.stringify(options.pin, null, "\t")}/* runtime-pin:end */`,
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
	} = {},
): void {
	const cli = [
		'const fs = require("node:fs");',
		"const args = process.argv.slice(2);",
		'const seen = Object.keys(process.env)',
		'	.filter((k) => k.startsWith("EPOCH_") || k === "HOME" || k === "PATH")',
		"	.sort();",
		`fs.appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify({ args, env: seen, cwd: process.cwd() }) + "\\n");`,
		"const answer = () => {",
		'if (args[0] === "pert-estimate")',
		'	process.stdout.write(JSON.stringify({ data: { feedbackRef: "synthetic-id", expected: 1 } }) + "\\n");',
		'if (args[0] === "--version")',
		`	process.stdout.write(${JSON.stringify(`${options.versionOutput ?? STUB_VERSION}\n`)});`,
		`if (args[0] === "record-actual" && ${Number(options.recordExit ?? 0)} !== 0) process.exit(${Number(options.recordExit ?? 0)});`,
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

/**
 * The real built CLI as a moved package: dist/ copied (mode 0644 so the trust
 * check passes under any umask), the repository's package.json, and data/
 * linked so the CLI finds its supplementary data the way an install does.
 */
function installRealRuntime(root: string): void {
	mkdirSync(root, { recursive: true });
	chmodSync(root, 0o755);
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
	// from there: link the repository's node_modules and data/ into the copy.
	symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"), "dir");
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
			expect(result.stdout).toContain(
				join(home, "workspaces", "Epoch", "dist", "index.js"),
			);
			expect(result.stdout.trim().endsWith(PACKAGE_VERSION)).toBe(true);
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
		mkdirSync(dirname(other), { recursive: true });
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
		mkdirSync(join(fx.home, "workspaces", "kyanite-labs"), { recursive: true });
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
	function spawnHook(hookPath: string, env: NodeJS.ProcessEnv, payload: Payload) {
		return new Promise<{ status: number | null; stderr: string }>((resolve) => {
			const child = spawn(process.execPath, [hookPath], { env, stdio: ["pipe", "pipe", "pipe"] });
			let stderr = "";
			child.stderr.setEncoding("utf8");
			child.stderr.on("data", (chunk: string) => {
				stderr += chunk;
			});
			child.on("close", (status) => resolve({ status, stderr }));
			child.stdin.end(JSON.stringify(payload));
		});
	}

	function raceFixture(options: Parameters<typeof installStubRuntime>[2] = {}) {
		const home = tempRoot("epoch-hook-race-");
		const dataDir = join(home, "data");
		const callsPath = join(home, "calls.jsonl");
		const stubRoot = join(home, "pkg");
		installStubRuntime(stubRoot, callsPath, options);
		const hookPath = writeHook(join(home, "hook"), { pin: pinFor(stubRoot) });
		const env = hookEnv(home, dataDir);
		env["EPOCH_BIN"] = join(stubRoot, "dist", "index.js");
		return { home, dataDir, callsPath, stubRoot, hookPath, env, log: join(dataDir, "agent-lifecycle.log") };
	}

	const receiptNames = (dataDir: string) =>
		readdirSync(join(dataDir, "agent-lifecycle")).sort();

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
		writeTrusted(
			join(fx.stubRoot, "dist", "index.js"),
			readFileSync(join(fx.stubRoot, "dist", "index.js"), "utf8").replace(
				'feedbackRef: "synthetic-id", expected: 1',
				"expected: 1",
			),
		);
		const hookPath = writeHook(join(fx.home, "hook"), { pin: pinFor(fx.stubRoot) });
		const result = runHook(hookPath, fx.env, codexPayload("UserPromptSubmit", "s1", fx.home));
		expect(result.status).toBe(0);
		expect(lastEvent(readJsonl(fx.log))["event"]).toBe("estimate_failed");
		expect(receiptNames(fx.dataDir)).toEqual([]);
	});
});
