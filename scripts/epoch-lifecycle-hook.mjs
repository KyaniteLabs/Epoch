#!/usr/bin/env node
// ---------------------------------------------------------------------------
// Epoch — agent-lifecycle telemetry hook
//
// Wires an agent's prompt/stop lifecycle to Epoch's estimate → actual loop:
//   UserPromptSubmit -> `pert-estimate` (records an estimate + feedbackRef)
//   Stop             -> `record-actual` with the elapsed wall-clock hours
//
// Claude Code config (.claude/settings.json), path is the checkout's script:
//   {
//     "hooks": {
//       "UserPromptSubmit": [{ "hooks": [{ "type": "command",
//         "command": "node /path/to/Epoch/scripts/epoch-lifecycle-hook.mjs" }] }],
//       "Stop": [{ "hooks": [{ "type": "command",
//         "command": "node /path/to/Epoch/scripts/epoch-lifecycle-hook.mjs" }] }]
//     }
//   }
//
// Owner binding — exact, no order heuristic:
//   A receipt is owned by one (session id, resolved cwd, client) triple. All
//   three must match the payload before a Start reuses it or a Stop finalizes
//   it; anything else is logged `skip_other_owner` and the receipt is left
//   untouched. Receipts stay per-session files (active-<safe-session-id>.json);
//   a receipt written before the triple existed is treated as Codex's.
//   A payload without a session id or with a relative cwd is refused.
//
// Receipts are written whole or not at all. A Start claims its slot with a
//   pending receipt before it spends an estimate (exclusive create from a
//   private temp file), a Stop takes the receipt by rename before it records,
//   and the final receipt is linked into place exclusively. Overlapping Starts
//   yield one estimate, duplicate Stops one actual, and a receipt that cannot
//   be read is never destroyed while it is young — it may be another
//   process's write still in flight.
//
// Receipts are acted on by identity, never by name. The active name
//   (active-<safe-session-id>.json) is only read; every change goes through
//   an atomic take — a rename to a name unique to this process and this take
//   (closing-<id>-<taken-at>-<pid>-<rand>.json) — and the decision is made on
//   the bytes taken, never on an earlier read. A Stop that holds something
//   other than what it read puts it back without replacing and logs
//   `receipt_take_mismatch`; nothing is recorded from a read alone. A Start's
//   pending claim carries a claim id (pid + random) and is removed or
//   replaced only after it has been taken and found to carry that id. A Stop
//   that fails puts its receipt back by hard link to the active name, never by
//   replacing it, and when a newer turn already owns the slot the receipt
//   stays under its closing name. A Stop that dies leaves that closing
//   receipt behind; the next Start or Stop for the session reconciles it once
//   the taking process is gone or the take is older than the closing window:
//   record-actual is retried once, the CLI's one-actual rule turns a duplicate
//   refusal into "already recorded", and any other failure keeps the receipt
//   under a `closing_orphan` ledger line. No process renames onto or removes
//   a receipt it did not create, except that reconciliation.
//
//   The handover from a Start's pending claim to its final receipt cannot be
//   one atomic step (link() refuses an occupied name, rename() replaces
//   unconditionally), so the Start raises a fence — inflight-<id>-<claim>.json
//   — before it takes its own claim and removes it once the final receipt is
//   published or orphaned. Fail closed: unless this process wrote the fence
//   file, the claim is not taken — the slot is never emptied unfenced, since
//   a duplicate Start claiming it would spend a second estimate for the turn;
//   the claim stays for the pending window, the receipt is kept under a
//   closing name and a `handover_refused` line says so. A Start that finds
//   the slot empty while a young fence whose process is alive exists is in
//   that instant: it yields (`skip_pending_session`, reason `finalizing`) and
//   spends nothing, and the finalizing Start retries its exclusive publish
//   briefly for that release. A claim that landed in the instant and whose
//   owner does not look until after the fence is lowered is named by the
//   finalizer in a marker — handed-<id>-<claim>.json — before that lowering,
//   when the publish was refused throughout; its owner yields on it (reason
//   `handed_over`) however long it was paused, while the marker is younger
//   than the pending window, and removes it. The turn then has no active
//   receipt: its estimate is orphaned, and the Stop logs `stop_no_session`.
//   Once the estimate is spent, a Start never releases its own claim except
//   behind the fence. A fence whose process is gone, or older than the
//   pending window, and a marker older than it, are leftovers and are
//   removed. A final receipt is published only after the Start's own claim
//   was taken and found to carry its id — never into a slot a later turn
//   owns or has freed, where it would make an old estimate current.
//
// Kimi hold:
//   KIMI_NATIVE_CONTRACT_VERIFIED is a source constant set to false. While it
//   is false, every Kimi event (client_type kimi_code_cli / kimi_code_desktop /
//   kimi_code_web) is refused at Start and Stop with `skip_non_main_lifecycle`.
//   There is no environment bypass. The hold is lifted only by a source change
//   after a native Kimi canary re-verifies the contract at a Kimi upgrade.
//   A payload without client_type is Codex (its documented schema has no
//   client_type, so a Codex allow-list is not possible); unknown values are
//   refused. An agent_id other than "main" is never a main lifecycle event.
//
// Runtime resolution — what is verified before anything executes:
//   1. EPOCH_BIN — explicit entry (dist/index.js). Set means set: "" is not
//      "unset" and is refused, and a set-but-invalid EPOCH_BIN fails loudly
//      without falling back to any other install.
//   2. Otherwise every default candidate is validated — the checkout that
//      ships this hook (../dist/index.js), the checkouts
//      scripts/configure-mac-mini-telemetry.sh probes, and the npm-global
//      layouts — and exactly one distinct runtime must result. Two different
//      valid runtimes are refused as ambiguous; two paths to one runtime are
//      one. Nothing is first-wins.
//   A candidate is valid only when both of these hold:
//   - Own files, content-pinned: package.json is @kyanitelabs/epoch at the
//     pinned version with bin.epoch = dist/index.js, and package.json plus
//     every file under dist/ hash to RUNTIME_PIN (dist/index.js imports 16
//     sibling chunks, so pinning index.js alone would leave code that runs
//     unpinned). Each is owned by the current user and not group/other-
//     writable; the package root, dist/ and every directory under it are
//     trust-checked too, and every directory above the root up to / must be
//     owned by root or the current user and not group- or other-writable — a
//     writable ancestor could rename the verified tree away before it
//     executes.
//   - Dependency trees, custody-checked and NOT content-pinned: every
//     node_modules on the path from the package root up to / that exists (the
//     package's own first) is walked recursively. Each file and directory must
//     be owned by root or the current user and not group/other-writable; a
//     symlink is followed to its target, which must pass the same checks
//     together with the chain above it; a dangling link is refused. The
//     dependencies' bytes are not hashed: a dependency file the current user
//     can write is not detected by this hook. --check prints the trees.
//   The current user is the trust boundary, as for the hook itself. Outside
//   this claim: the node binary (the one running this hook) and Node's
//   built-in modules are not verified.
//
// Spawn: the CLI runs with cwd = its package root and an allow-listed
// environment. No EPOCH_TELEMETRY* or EPOCH_TELEMETRY_SUBMIT_* variable
// reaches it, so consent is the persisted CLI config alone. record-actual
// carries no --notes; the hook stores no prompt text.
//
// A resolution failure is one loud stderr line (surfaced in the agent
// transcript) plus a `hook_failed` ledger line naming every path tried and
// why each was refused. A hook must never break the agent session: every
// failure exits 0.
//
// Flags:
//   --check   resolve and verify the runtime, prove it prints the pinned
//             version, print "<path> <version>", then what was verified — the
//             pinned files and every dependency tree custody-checked, which
//             are not content-pinned — and exit 0. Exits 2 when nothing valid
//             resolves (or more than one does), 3 when the resolved CLI does
//             not print the pinned version (the npm-bin symlink entry-check
//             failure).
//
// Env:
//   EPOCH_BIN                          explicit CLI entry (dist/index.js)
//   EPOCH_DATA_DIR                     ledger dir (default ~/.epoch)
//   EPOCH_LIFECYCLE_OPTIMISTIC_HOURS   PERT optimistic hours (default 0.25)
//   EPOCH_LIFECYCLE_MOST_LIKELY_HOURS  PERT most-likely hours (default 1)
//   EPOCH_LIFECYCLE_PESSIMISTIC_HOURS  PERT pessimistic hours (default 3)
//   EPOCH_LIFECYCLE_SESSION_TTL_HOURS  stale session cutoff (default 12)
// ---------------------------------------------------------------------------

import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	existsSync,
	linkSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	realpathSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const HOME = homedir();
const DATA_DIR =
	process.env["EPOCH_DATA_DIR"] !== undefined
		? resolve(process.env["EPOCH_DATA_DIR"])
		: join(HOME, ".epoch");
const LOG_DIR = join(DATA_DIR, "agent-lifecycle");
const LOG_FILE = join(DATA_DIR, "agent-lifecycle.log");
const MIN_ACTUAL_HOURS = 0.01;
const CLI_TIMEOUT_MS = 60_000;
// Receipts, the ledger and their directory carry cwd and session ids: private.
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
// A Start claims its slot before spending an estimate; a claim younger than
// this without an estimateId belongs to a Start still in flight.
const PENDING_WINDOW_MS = 5 * 60_000;
// A Stop holds the receipt under a closing name while it records (the CLI is
// capped at CLI_TIMEOUT_MS). A closing receipt younger than this whose taking
// process is alive is a Stop in flight, never a leftover to reconcile.
const CLOSING_WINDOW_MS = 5 * 60_000;
const CLOSING_PREFIX = "closing-";
// A Start finalizing its claim raises a fence (inflight-<id>-<claim>.json)
// before taking that claim — fail closed, see the header — and the final
// receipt is published exclusively right after. A refusal is retried this
// often, with this pause, so a duplicate Start that claimed in the empty
// instant can release its claim when it sees the fence. When the publish is
// refused throughout, the claim that holds the slot is named in a marker
// (handed-<id>-<claim>.json) before the fence is lowered: that claim landed
// in the handover's empty instant, and its owner yields when it next looks,
// however long it was paused, while the marker is younger than the pending
// window.
const FENCE_PREFIX = "inflight-";
const HANDED_PREFIX = "handed-";
const FINAL_PUBLISH_ATTEMPTS = 20;
const FINAL_PUBLISH_DELAY_MS = 50;

// Kimi hold — see the header. Change only with a source-level decision backed
// by a native Kimi canary (Security requirement D, card t_39b11886).
const KIMI_NATIVE_CONTRACT_VERIFIED = false;

// The only environment the spawned CLI receives. Deliberately excludes every
// EPOCH_TELEMETRY* variable (consent must come from the persisted CLI config)
// and the hook's own EPOCH_BIN / EPOCH_LIFECYCLE_* knobs.
const CLI_ENV_PASSTHROUGH = [
	"PATH",
	"HOME",
	"USERPROFILE",
	"TMPDIR",
	"TMP",
	"TEMP",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"TZ",
	"EPOCH_DATA_DIR",
];

// ---------------------------------------------------------------------------
// Runtime pin — @kyanitelabs/epoch 0.8.0.
//
// These are the bytes the hook content-pins. What that means, exactly (see
// the header): package.json and every file under dist/ must hash to the
// values below before anything runs; the dependencies the CLI resolves from
// at run time — every node_modules on the path from the package root up to /
// that exists — are custody-checked (owner and mode) and are NOT hashed.
// Provenance, measured independently by
// three seats on card t_39b11886 (comments 25137, 25150, 25152) and reproduced
// for this pin: npm registry tarball (184,159 bytes) sha256 below, npm
// integrity and sha1 as published, annotated tag v0.8.0 → release commit
// below. `files` pins package.json and every one of the 20 files the package
// ships under dist/ (18 .js, index.d.ts, reference-database.json). data/ is
// input the pinned code reads, not code, and is not pinned; the spawn cwd is
// the package root so no project-relative data is read.
//
// A release that changes anything under dist/ or package.json must regenerate
// this block in the same pull request (a source edit, reviewed like code).
// ---------------------------------------------------------------------------
const RUNTIME_PIN = /* runtime-pin:begin */{
	"name": "@kyanitelabs/epoch",
	"version": "0.8.0",
	"tag": "v0.8.0",
	"releaseCommit": "13e37fb94f78e68409aa11d2a445921278b33688",
	"tarballSha256": "65feee0fe6acee974f45c8d3d17b1ca83683554c9ad6e51e3b7edbf62e1a17f7",
	"tarballBytes": 184159,
	"npmIntegrity": "sha512-tJYaUuUMQfTNe4+JOxbqBvWJJspDdc9ca/DtdYG5cyux7UL3Vo/DiqTeSHpxF6rXteT/qb+vAv23DFE34AXQ5w==",
	"npmShasum": "2c26ed755c88c36120cd8f4867ca3520de46cac7",
	"files": {
		"package.json": "37148151f94e9e006ab4c92ea84a3353027908542b5a89db7ec241a4f5f30476",
		"dist/index.js": "e89aea915f02a0a0dc49449a915942e8808dd446359470735d5ba5ab4efd1e28",
		"dist/index.d.ts": "b8a45b1b17dc70b446cbb1eada584a1c987b9363cea25f23a1d2394be9fdfc28",
		"dist/reference-database.json": "930addeda60e7eae639a830f675a0958fdcd0b70027d0f8435dc9d971b5e54ce",
		"dist/auto-actuals-VTTSBQ7I.js": "87b1499d22c4e239b74507b4848de5f2e0b32c4a0489a31594e98304808eef5c",
		"dist/chunk-276BJYAS.js": "aa30f60cc78a15e772c5856628449262305ef0f30498fddfb99f5336c3398366",
		"dist/chunk-7FPK3B4I.js": "9b543b91cdda0ed9729e8dfc46a7a934005e07a8f2a20d7c2d45697083aae3bb",
		"dist/chunk-7H4W7JDS.js": "9bc156f6ff54916275137e820cbc85173c0308ae6e6cabfeebed02e6d9d8f54a",
		"dist/chunk-FLM7PZKC.js": "08f6bcc10e2d60f3635fbbaf79d8d2c7ba8607620b20008bc6be4b1bd9416482",
		"dist/chunk-HBEBGPWQ.js": "7d3141deabe48b36bffe47015956ff65db5665a17b223c422e1fba37d57f5077",
		"dist/chunk-QTTMTVT5.js": "94a36427c5bcd7ac7e7fbf279db7aab1d6ad9dbce7624ead34c85d52a2265dbe",
		"dist/chunk-SPYTBXOQ.js": "f0670eb45f831b37848c707681ae42134c9fee88705f49b50a0b277519afaed1",
		"dist/chunk-VGGWYWIG.js": "c58b2154a704a16ad88dac37ab2945b920d433b47a58dc7f17e2ec5d00a166c1",
		"dist/community-export-UMGJ3N5X.js": "1b501c27350b8bccd461042959d145e260c5c27f9e3bfa4e4e6fe2aa42b0a4b3",
		"dist/config-XLQPFDJ3.js": "b61948006bc1758247595e73de6af5035aa29f715813ab8519f25a5cad1067a3",
		"dist/data-status-DAJFXG3P.js": "7e3c3bd96875792c1acd90fb91c4480328e5dcf68d8f1d7b2f50d5a51ee598e9",
		"dist/dispatcher-4AD7E22C.js": "63d3769b46c2fc29b6d96497dea3f52d39a7d679ee17f09dd29d6cfe136084e6",
		"dist/http-6R4CRGIA.js": "a7258279118982f34cfd8cee53ff7742f057ac81237b41afe33ec1d2eda4b5c2",
		"dist/mine-git-VLOEBQRS.js": "4ce88f35be5f98a4ded5eb93eeefd2e2dddeb8a82ea3a47d5b1dd54d4329731e",
		"dist/self-improve-52OYAIEV.js": "2e9c8136ecd68af214a97a9a8aeeb7c6a97759060d97496d05ec86614c9b8518",
		"dist/telemetry-submit-DEKO2NT4.js": "7a310014e6943e259fb9c55fdadb8ef1d714d74f0357fe3d40739e60a8431637"
	}
}/* runtime-pin:end */;

function envNumber(name, fallback) {
	const raw = process.env[name];
	if (raw === undefined || raw.trim() === "") return fallback;
	const value = Number(raw);
	return Number.isFinite(value) && value > 0 ? value : fallback;
}

function firstLine(text) {
	return String(text ?? "")
		.split("\n")
		.map((line) => line.trim())
		.find(Boolean) ?? "";
}

/** A string value as sent, or "" (no trimming, no case folding). */
function safeString(value) {
	return typeof value === "string" ? value : "";
}

function ensureStateDir() {
	mkdirSync(DATA_DIR, { recursive: true });
	mkdirSync(LOG_DIR, { recursive: true, mode: DIR_MODE });
	try {
		chmodSync(LOG_DIR, DIR_MODE);
	} catch {
		/* already ours and private, or not ours to change */
	}
}

function logEvent(event) {
	// Logging must never break the agent session.
	try {
		ensureStateDir();
		appendFileSync(
			LOG_FILE,
			`${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`,
			{ mode: FILE_MODE },
		);
		try {
			chmodSync(LOG_FILE, FILE_MODE);
		} catch {
			/* ignore */
		}
	} catch {
		/* ignore */
	}
}

function loudError(message, tried = []) {
	const suffix = tried.length > 0 ? ` Tried: ${tried.join(", ")}` : "";
	console.error(`epoch-lifecycle-hook: ERROR: ${message}.${suffix}`);
}

// --- owner binding --------------------------------------------------------

/** "kimi", "codex", or null for an unknown client. */
function lifecycleClient(payload) {
	if (!payload || typeof payload !== "object") return null;
	// Codex's documented schema does not contain client_type.
	if (!Object.prototype.hasOwnProperty.call(payload, "client_type"))
		return "codex";
	const client = safeString(payload.client_type);
	if (
		client === "kimi_code_cli" ||
		client === "kimi_code_desktop" ||
		client === "kimi_code_web"
	)
		return "kimi";
	if (client === "codex" || client === "codex_cli" || client === "codex_desktop")
		return "codex";
	return null;
}

/**
 * Null when the event is a main agent lifecycle event; otherwise the reason
 * it is refused. Current native Kimi UserPromptSubmit is session-level and may
 * omit agent_id; Kimi Stop must name agent_id "main".
 */
function mainLifecycleRefusal(payload, event) {
	const client = lifecycleClient(payload);
	if (!client) return "unknown_client";
	if (client === "kimi" && !KIMI_NATIVE_CONTRACT_VERIFIED) return "kimi_hold";
	const hasAgentId = Object.prototype.hasOwnProperty.call(payload, "agent_id");
	const agent = safeString(payload.agent_id);
	if (hasAgentId && agent !== "main") return "non_main_agent";
	if (client === "kimi" && event === "Stop" && agent !== "main")
		return "kimi_stop_without_main_agent";
	return null;
}

function ownerFromPayload(payload) {
	if (!payload || typeof payload !== "object") return null;
	const client = lifecycleClient(payload);
	const sessionId = safeString(payload.session_id ?? payload.sessionId).trim();
	const cwd = safeString(payload.cwd).trim();
	return client && sessionId && isAbsolute(cwd)
		? { sessionId, cwd: resolve(cwd), client }
		: null;
}

/** All three parts must match; a receipt without a client tag is Codex's. */
function isOwner(session, owner) {
	if (!session || typeof session !== "object") return false;
	return (
		session.sessionId === owner.sessionId &&
		typeof session.cwd === "string" &&
		isAbsolute(session.cwd) &&
		resolve(session.cwd) === owner.cwd &&
		(session.lifecycleClient ?? "codex") === owner.client
	);
}

// --- runtime resolution ---------------------------------------------------

function sha256File(path) {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Null when `path` is the current user's, of the expected kind, and not group/other-writable. */
function trustProblem(path, kind) {
	const st = statSync(path);
	if (kind === "dir" ? !st.isDirectory() : !st.isFile())
		return kind === "dir" ? "not a directory" : "not a regular file";
	if (typeof process.getuid === "function" && st.uid !== process.getuid())
		return "not owned by the current user";
	if ((st.mode & 0o022) !== 0) return "writable by group or others";
	return null;
}

/**
 * The same question for every directory above the package root up to /: each
 * must be owned by root or the current user and not group/other-writable.
 * Root-owned is fine here (/, /home, /usr/local), unlike the root itself,
 * which must be the user's own; but a writable ancestor would let someone
 * else rename the verified tree away between inspection and execution.
 * Returns null when the whole chain passes, else the problem naming the
 * ancestor. `root` must be a real path (symlinks resolved).
 */
function ancestorProblem(root) {
	const self = typeof process.getuid === "function" ? process.getuid() : null;
	for (let dir = dirname(root); ; dir = dirname(dir)) {
		const st = statSync(dir);
		if (!st.isDirectory()) return `not a directory: ${dir}`;
		if (self !== null && st.uid !== 0 && st.uid !== self)
			return `owned by another user (uid ${st.uid}): ${dir}`;
		if ((st.mode & 0o022) !== 0) return `writable by group or others: ${dir}`;
		if (dirname(dir) === dir) return null;
	}
}

/**
 * Every regular file under root, keyed `<base>/<relative posix path>`. Each
 * directory is trust-checked too: a group-writable directory would let a file
 * be swapped in after verification and before execution.
 */
function listTree(root, base) {
	const files = new Map();
	const walk = (dir, rel) => {
		const dirProblem = trustProblem(dir, "dir");
		if (dirProblem) throw new Error(`${dirProblem}: ${rel}/`);
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const abs = join(dir, entry.name);
			const relPath = `${rel}/${entry.name}`;
			if (entry.isSymbolicLink()) throw new Error(`symlink inside dist/: ${relPath}`);
			if (entry.isDirectory()) walk(abs, relPath);
			else if (entry.isFile()) files.set(relPath, abs);
			else throw new Error(`not a regular file in dist/: ${relPath}`);
		}
	};
	walk(root, base);
	return files;
}

/**
 * Custody of one file or directory inside a dependency tree: the question of
 * ancestorProblem() for the tree's own entries — owned by root or the current
 * user (a root-owned /usr/local/lib/node_modules is as trustworthy as a
 * root-owned ancestor) and not group/other-writable. `path` must be a real
 * path (symlinks resolved).
 */
function dependencyProblem(path, kind) {
	const st = statSync(path);
	if (kind === "dir" ? !st.isDirectory() : !st.isFile())
		return kind === "dir" ? "not a directory" : "not a regular file";
	const self = typeof process.getuid === "function" ? process.getuid() : null;
	if (self !== null && st.uid !== 0 && st.uid !== self)
		return `owned by another user (uid ${st.uid})`;
	if ((st.mode & 0o022) !== 0) return "writable by group or others";
	return null;
}

function insideDir(path, dir) {
	return path === dir || path.startsWith(`${dir}/`);
}

/**
 * Walk one dependency tree directory. Every directory is custody-checked
 * together with the chain above it; every regular file is custody-checked. A
 * symlink is followed: a target inside one of the trees on the path is walked
 * as part of that tree, any other target must pass the same checks where it
 * lives (a directory target is walked too); a dangling link is refused.
 * `visited` guards against cycles through linked directories; `trees` are the
 * real paths of every tree on the path. Returns null when the whole directory
 * passes, else the problem naming the offender.
 */
function inspectDependencyDir(dir, trees, visited, report) {
	if (visited.has(dir)) return null;
	visited.add(dir);
	const dirProblem = dependencyProblem(dir, "dir") || ancestorProblem(dir);
	if (dirProblem) return `${dirProblem}: ${dir}`;
	report.directories += 1;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const abs = join(dir, entry.name);
		if (entry.isSymbolicLink()) {
			report.links += 1;
			let target;
			try {
				target = realpathSync(abs);
			} catch {
				return `dangling symlink: ${abs}`;
			}
			if (trees.some((tree) => insideDir(target, tree))) continue;
			if (statSync(target).isDirectory()) {
				const problem = inspectDependencyDir(target, trees, visited, report);
				if (problem) return `${problem} (symlinked from ${abs})`;
				continue;
			}
			const fileProblem =
				dependencyProblem(target, "file") || ancestorProblem(dirname(target));
			if (fileProblem) return `${fileProblem}: ${abs} -> ${target}`;
			report.files += 1;
			continue;
		}
		if (entry.isDirectory()) {
			const problem = inspectDependencyDir(abs, trees, visited, report);
			if (problem) return problem;
			continue;
		}
		if (!entry.isFile()) return `not a regular file: ${abs}`;
		const fileProblem = dependencyProblem(abs, "file");
		if (fileProblem) return `${fileProblem}: ${abs}`;
		report.files += 1;
	}
	return null;
}

/**
 * Every node_modules on the path from the package root up to / that exists,
 * each custody-checked recursively (see the header): these are the trees Node
 * resolves the CLI's bare imports from, and the pin does not cover them.
 * Returns { trees: [{ path, real, files, directories, links }], problem },
 * `problem` null when every tree passes and otherwise the one offender named.
 */
function inspectDependencyTrees(root) {
	const trees = [];
	let problem = null;
	try {
		const found = [];
		for (let dir = root; ; dir = dirname(dir)) {
			const candidate = join(dir, "node_modules");
			try {
				if (statSync(candidate).isDirectory()) found.push(candidate);
			} catch {
				/* absent or dangling: Node resolves nothing from it */
			}
			if (dirname(dir) === dir) break;
		}
		// Every real tree first, so a link from one into another is known to
		// lead inside a tree that is walked; two paths to one tree are one.
		const unique = [];
		const seen = new Set();
		for (const candidate of found) {
			const real = realpathSync(candidate);
			if (seen.has(real)) continue;
			seen.add(real);
			unique.push({ candidate, real });
		}
		const reals = unique.map((tree) => tree.real);
		const visited = new Set();
		for (const { candidate, real } of unique) {
			const report = { path: candidate, real, files: 0, directories: 0, links: 0 };
			trees.push(report);
			const text = inspectDependencyDir(real, reals, visited, report);
			if (text) {
				problem = `${text} (a dependency tree of the runtime, resolved from ${candidate})`;
				break;
			}
		}
	} catch (err) {
		problem = `${firstLine(String(err?.message ?? err))} (a dependency tree of the runtime)`;
	}
	return { trees, problem };
}

/**
 * Full verification of one candidate entry against RUNTIME_PIN, then the
 * custody of its dependency trees. Returns { ok: true, cli, root, version,
 * dependencyTrees } or { ok: false, reason }.
 */
function inspectRuntime(entry) {
	try {
		if (!existsSync(entry)) return { ok: false, reason: "missing" };
		const cli = realpathSync(entry);
		const cliProblem = trustProblem(cli, "file");
		if (cliProblem) return { ok: false, reason: `${cliProblem}: ${cli}` };

		const root = dirname(dirname(cli));
		// Custody of the package root: every directory the verified bytes sit in
		// must be the user's own and not writable by anyone else, from here to
		// execution.
		const rootProblem = trustProblem(root, "dir");
		if (rootProblem) return { ok: false, reason: `${rootProblem}: ${root}` };
		// And the chain above it, so the root cannot be renamed away.
		const aboveProblem = ancestorProblem(root);
		if (aboveProblem) return { ok: false, reason: `${aboveProblem} (an ancestor of the package root)` };
		const manifestPath = join(root, "package.json");
		const manifestProblem = trustProblem(manifestPath, "file");
		if (manifestProblem)
			return { ok: false, reason: `${manifestProblem}: ${manifestPath}` };
		let manifest;
		try {
			manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
		} catch {
			return { ok: false, reason: `package.json is not parsable: ${root}` };
		}
		if (
			manifest?.name !== RUNTIME_PIN.name ||
			manifest.version !== RUNTIME_PIN.version ||
			manifest.bin?.epoch !== "dist/index.js"
		) {
			return {
				ok: false,
				reason: `not ${RUNTIME_PIN.name}@${RUNTIME_PIN.version} (package.json says ${safeString(manifest?.name) || "?"}@${safeString(manifest?.version) || "?"}, bin.epoch ${safeString(manifest?.bin?.epoch) || "?"})`,
			};
		}
		if (sha256File(manifestPath) !== RUNTIME_PIN.files["package.json"]) {
			return {
				ok: false,
				reason: `package.json sha256 differs from the ${RUNTIME_PIN.version} pin`,
			};
		}
		if (realpathSync(join(root, "dist", "index.js")) !== cli) {
			return { ok: false, reason: `entry is not ${join(root, "dist", "index.js")}` };
		}

		const files = listTree(join(root, "dist"), "dist");
		const pinned = Object.keys(RUNTIME_PIN.files).filter((p) =>
			p.startsWith("dist/"),
		);
		const extra = [...files.keys()].filter((p) => !(p in RUNTIME_PIN.files));
		const missing = pinned.filter((p) => !files.has(p));
		if (extra.length > 0 || missing.length > 0) {
			return {
				ok: false,
				reason: `dist/ is not the ${RUNTIME_PIN.version} tree (extra: ${extra.join(", ") || "none"}; missing: ${missing.join(", ") || "none"})`,
			};
		}
		for (const [rel, abs] of files) {
			const problem = trustProblem(abs, "file");
			if (problem) return { ok: false, reason: `${problem}: ${rel}` };
			if (sha256File(abs) !== RUNTIME_PIN.files[rel]) {
				return {
					ok: false,
					reason: `sha256 differs from the ${RUNTIME_PIN.version} pin: ${rel}`,
				};
			}
		}
		// The pinned code imports packages that resolve from node_modules at
		// run time; those trees are custody-checked (owner and mode), never
		// hashed — see the header.
		const dependencies = inspectDependencyTrees(root);
		if (dependencies.problem) return { ok: false, reason: dependencies.problem };
		return {
			ok: true,
			cli,
			root,
			version: manifest.version,
			dependencyTrees: dependencies.trees,
		};
	} catch (err) {
		return { ok: false, reason: firstLine(String(err?.message ?? err)) };
	}
}

/**
 * Default candidate entries: the checkout that ships this hook, the checkouts
 * scripts/configure-mac-mini-telemetry.sh probes, and npm-global layouts.
 */
function defaultCandidateCliPaths() {
	const paths = [];
	// The checkout that ships this hook. Wired from <checkout>/scripts/, the
	// hook and the CLI are the same checkout even when other installs exist.
	paths.push(join(SCRIPT_DIR, "..", "dist", "index.js"));
	for (const checkout of [
		join(HOME, "workspaces", "kyanite-labs", "Epoch"),
		join(HOME, "workspaces", "Epoch"),
		join(HOME, "Epoch"),
	]) {
		paths.push(join(checkout, "dist", "index.js"));
	}
	// npm-global installs (macOS Homebrew, Intel macOS, other prefixes).
	paths.push("/opt/homebrew/lib/node_modules/@kyanitelabs/epoch/dist/index.js");
	paths.push("/usr/local/lib/node_modules/@kyanitelabs/epoch/dist/index.js");
	try {
		const globalRoot = execFileSync("npm", ["root", "-g"], {
			encoding: "utf8",
			timeout: 5_000,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		if (globalRoot) {
			paths.push(
				join(globalRoot, "@kyanitelabs", "epoch", "dist", "index.js"),
			);
		}
	} catch {
		/* npm not installed; the other candidates still apply */
	}
	return paths;
}

/**
 * The one runtime the hook may execute, verified against RUNTIME_PIN.
 *
 * EPOCH_BIN set (even to "") means only that entry is considered; a set-but-
 * invalid value fails without fallback. Otherwise every default candidate is
 * verified and exactly one distinct runtime must remain: two different valid
 * runtimes are ambiguous, two paths to one runtime are one. No first-wins.
 */
function resolveEpochRuntime() {
	const explicit = process.env["EPOCH_BIN"];
	const fromEnv = explicit !== undefined;
	const candidates = fromEnv ? [explicit] : defaultCandidateCliPaths();
	const tried = [];
	const valid = new Map();
	for (const candidate of candidates) {
		const result = inspectRuntime(candidate);
		if (result.ok) {
			valid.set(result.cli, result);
			tried.push(`${candidate} -> ${result.cli}`);
		} else {
			tried.push(`${candidate} (${result.reason})`);
		}
	}
	// root derives from cli, so distinct cli paths under one root cannot
	// happen: more than one entry in `valid` is more than one runtime.
	if (valid.size === 1) {
		return { ok: true, ...valid.values().next().value, fromEnv, tried };
	}
	return {
		ok: false,
		fromEnv,
		tried,
		ambiguous:
			valid.size > 1
				? [...valid.values()].map((runtime) => runtime.root)
				: null,
	};
}

function reportRuntimeFailure(runtime, sessionId) {
	let message;
	let reason;
	if (runtime.fromEnv) {
		message = `EPOCH_BIN=${process.env["EPOCH_BIN"]} is not a trusted ${RUNTIME_PIN.name}@${RUNTIME_PIN.version} runtime; no other install is used`;
		reason = "epoch_bin_invalid";
	} else if (runtime.ambiguous) {
		message = `more than one trusted ${RUNTIME_PIN.name}@${RUNTIME_PIN.version} runtime resolves; set EPOCH_BIN to one of: ${runtime.ambiguous.join(", ")}`;
		reason = "epoch_runtime_ambiguous";
	} else {
		message = `cannot find a trusted ${RUNTIME_PIN.name}@${RUNTIME_PIN.version} runtime; set EPOCH_BIN or install ${RUNTIME_PIN.name}@${RUNTIME_PIN.version}`;
		reason = "epoch_binary_not_found";
	}
	loudError(`${message}; no CLI was invoked and any active session receipt was left in place`, runtime.tried);
	logEvent({ event: "hook_failed", reason, sessionId, tried: runtime.tried });
}

function cliEnv() {
	const env = {};
	for (const name of CLI_ENV_PASSTHROUGH) {
		if (process.env[name] !== undefined) env[name] = process.env[name];
	}
	// The CLI runs with cwd = its package root, so a relative EPOCH_DATA_DIR
	// from the hook's own cwd must be pinned to the absolute dir the hook uses.
	if (process.env["EPOCH_DATA_DIR"] !== undefined) env["EPOCH_DATA_DIR"] = DATA_DIR;
	return env;
}

function runEpoch(runtime, args, timeoutMs = CLI_TIMEOUT_MS) {
	return new Promise((resolve) => {
		execFile(
			process.execPath,
			[runtime.cli, ...args],
			{
				timeout: timeoutMs,
				env: cliEnv(),
				cwd: runtime.root,
				maxBuffer: 10 * 1024 * 1024,
			},
			(error, stdout, stderr) => {
				const exitCode =
					error && typeof error.code === "number" ? error.code : error ? 1 : 0;
				resolve({
					exitCode,
					stdout: String(stdout ?? ""),
					stderr: String(stderr ?? ""),
				});
			},
		);
	});
}

async function readStdin() {
	if (process.stdin.isTTY) return "";
	const chunks = [];
	for await (const chunk of process.stdin) {
		chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
	}
	return Buffer.concat(chunks).toString("utf8");
}

function safeSessionId(sessionId) {
	return String(sessionId)
		.replace(/[^A-Za-z0-9._-]/g, "_")
		.slice(0, 120);
}

function sessionFileFor(sessionId) {
	return join(LOG_DIR, `active-${safeSessionId(sessionId)}.json`);
}

function readReceipt(sessionFile) {
	if (!existsSync(sessionFile)) return { status: "missing" };
	try {
		const session = JSON.parse(readFileSync(sessionFile, "utf8"));
		if (!session || typeof session !== "object")
			throw new Error("receipt is not an object");
		return { status: "ok", session };
	} catch {
		let mtimeMs = 0;
		try {
			mtimeMs = statSync(sessionFile).mtimeMs;
		} catch {
			/* ignore */
		}
		return { status: "unreadable", mtimeMs };
	}
}

function writeTempReceipt(sessionFile, bytes) {
	const temp = `${sessionFile}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
	writeFileSync(temp, bytes, { mode: FILE_MODE, flag: "wx" });
	chmodSync(temp, FILE_MODE);
	return temp;
}

/** The errnos a filesystem without hard links answers to link(2). */
function noHardLinks(err) {
	return err?.code === "EPERM" || err?.code === "ENOTSUP" || err?.code === "EOPNOTSUPP";
}

/**
 * Publish `bytes` at the active name unless the slot is already taken. The
 * content is written to a private temp file and hard-linked into place, so
 * the final path either does not exist or holds whole bytes, and two
 * overlapping writers agree on one winner (EEXIST). On a filesystem without
 * hard links the final name is created exclusively (O_EXCL) from the same
 * bytes instead: still one winner, though a reader may catch a torn file for
 * an instant — that is the unreadable path, which never destroys a young
 * receipt. True when this call created the name. Used for a Start's pending
 * claim and for its final receipt; nothing is ever renamed onto the name.
 */
function publishExclusive(sessionFile, bytes) {
	ensureStateDir();
	const temp = writeTempReceipt(sessionFile, bytes);
	try {
		linkSync(temp, sessionFile);
		return true;
	} catch (err) {
		if (err?.code === "EEXIST") return false;
		if (!noHardLinks(err)) throw err;
		try {
			writeFileSync(sessionFile, bytes, { flag: "wx", mode: FILE_MODE });
			chmodSync(sessionFile, FILE_MODE);
			return true;
		} catch (createErr) {
			if (createErr?.code === "EEXIST") return false;
			throw createErr;
		}
	} finally {
		try {
			unlinkSync(temp);
		} catch {
			/* already renamed away */
		}
	}
}

/** A claim id unique to this process and this claim: pid + random. */
function newClaimId() {
	return `${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * A claim id as the hook writes it — and as a file name may carry it. One read
 * from a receipt may be anything, so only the characters the hook uses are
 * kept and the length is bounded; a foreign id is reduced to the same name
 * on both sides of a marker.
 */
function safeClaimId(claimId) {
	return String(claimId)
		.replace(/[^A-Za-z0-9-]/g, "_")
		.slice(0, 40);
}

/**
 * How this process knows a receipt it created: the claim id written into it
 * and the inode it had at the active name. Both must still match before the
 * receipt is removed or replaced.
 */
function claimIdentity(sessionFile, claimId) {
	const st = statSync(sessionFile);
	return { ino: st.ino, dev: st.dev, claimId };
}

/**
 * The identity of this process's claim while it is still the one at the
 * active name — both the claim id and the inode of the claim this process
 * wrote — or null: the name is gone or holds something else, and then there
 * is nothing of this process's left to act on.
 */
function ownClaimAt(sessionFile, claimId) {
	try {
		const identity = claimIdentity(sessionFile, claimId);
		return carriesClaim(sessionFile, identity) ? identity : null;
	} catch {
		return null;
	}
}

/** Whether the receipt at `path` is the one `identity` describes. */
function carriesClaim(path, identity) {
	try {
		const st = statSync(path);
		if (st.ino !== identity.ino || st.dev !== identity.dev) return false;
		return JSON.parse(readFileSync(path, "utf8"))?.claimId === identity.claimId;
	} catch {
		return false;
	}
}

/** A receipt read back from disk, in a few words for the ledger. */
function describeReceipt(read) {
	if (read.status === "missing") return "missing";
	if (read.status !== "ok") return "unreadable";
	const session = read.session;
	if (typeof session.estimateId === "string" && session.estimateId !== "")
		return `estimate ${session.estimateId}`;
	return `pending claim ${safeString(session.claimId) || "without id"}`;
}

/** Whether two reads describe the same receipt. */
function sameReceipt(a, b) {
	if (a.status !== b.status) return false;
	if (a.status !== "ok") return true;
	return (
		a.session.estimateId === b.session.estimateId &&
		a.session.startedAt === b.session.startedAt &&
		a.session.claimId === b.session.claimId
	);
}

function removeReceipt(sessionFile) {
	try {
		unlinkSync(sessionFile);
	} catch {
		/* ignore */
	}
}

/**
 * Where a process moves a receipt it takes: closing-<id>-<taken-at-ms>-
 * <pid>-<rand>.json — unique to this take, so two takers in flight for one
 * session never share a file, and the name itself says when the take happened
 * and which process holds it.
 */
function closingFileFor(sessionId) {
	const stamp = `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
	return join(LOG_DIR, `${CLOSING_PREFIX}${safeSessionId(sessionId)}-${stamp}.json`);
}

/**
 * { sessionId, takenAt, pid } read back from a closing name, or null when the
 * name is not one. The id may contain "-"; the three trailing fields cannot
 * (digits, digits, base36), so they are read from the end.
 */
function parseClosingName(name) {
	if (!name.startsWith(CLOSING_PREFIX) || !name.endsWith(".json")) return null;
	const parts = name.slice(CLOSING_PREFIX.length, -".json".length).split("-");
	if (parts.length < 4) return null;
	const [stamp, pid, rand] = parts.slice(-3);
	if (!/^\d+$/.test(stamp) || !/^\d+$/.test(pid) || !/^[0-9a-z]+$/.test(rand))
		return null;
	return {
		sessionId: parts.slice(0, -3).join("-"),
		takenAt: Number(stamp),
		pid: Number(pid),
	};
}

/**
 * A taker moves the receipt by renaming it to a name unique to this take
 * (atomic), so a duplicate Stop finds nothing left to record and two takers
 * in flight never share a file. "taken", "gone", or the errno that stopped it.
 */
function takeReceipt(sessionFile, takeName) {
	try {
		renameSync(sessionFile, takeName);
		return "taken";
	} catch (err) {
		return err?.code === "ENOENT" ? "gone" : safeString(err?.code) || "unknown";
	}
}

/**
 * Put a taken receipt back after a failure so a later Stop can retry the same
 * pair — without replacing anything. The closing name is hard-linked to the
 * active name: EEXIST means a newer turn owns the slot, and the receipt then
 * stays under its closing name for reconciliation. On a filesystem without
 * hard links the closing bytes are exclusive-created at the active name
 * instead. Either way this take's own closing name is dropped once the
 * receipt lives at the active name again. Returns where it now lives.
 */
function putBackReceipt(closingFile, sessionFile) {
	let restored = false;
	try {
		linkSync(closingFile, sessionFile);
		restored = true;
	} catch (err) {
		if (err?.code === "EEXIST") return closingFile;
		if (noHardLinks(err)) {
			try {
				writeFileSync(sessionFile, readFileSync(closingFile), { flag: "wx", mode: FILE_MODE });
				restored = true;
			} catch {
				return closingFile;
			}
		}
	}
	if (!restored) return closingFile;
	removeReceipt(closingFile);
	return sessionFile;
}

/** The ledger line for a take that did not hold what this process expected. */
function logTakeMismatch(hookEvent, sessionId, expected, found, reason, action, path) {
	const estimateId = estimateIdOf(found);
	logEvent({
		event: "receipt_take_mismatch",
		hookEvent,
		sessionId,
		expected,
		found: describeReceipt(found),
		// The estimate of the receipt actually held, when it has one: the one
		// that was preserved (or, for a stale one, removed).
		...(estimateId ? { estimateId } : {}),
		reason,
		action,
		path,
	});
}

const putBackAction = (at, sessionFile) =>
	at === sessionFile ? "put_back" : "left_under_closing_name";

function estimateIdOf(read) {
	if (read.status !== "ok") return "";
	const estimateId = read.session.estimateId;
	return typeof estimateId === "string" ? estimateId : "";
}

/**
 * Take whatever holds the active name, then — only when it carries this
 * process's claim identity — remove it. Anything else is put back without
 * replacing: it is not ours to remove, and the ledger says so. Returns
 * "removed", "gone" (nothing held the name) or "not_ours".
 */
function takeOwnClaim(sessionFile, sessionId, identity) {
	const takeName = closingFileFor(sessionId);
	const taken = takeReceipt(sessionFile, takeName);
	if (taken === "gone") return "gone";
	if (taken !== "taken") throw new Error(`could not take the claim: ${taken}`);
	if (carriesClaim(takeName, identity)) {
		removeReceipt(takeName);
		return "removed";
	}
	const at = putBackReceipt(takeName, sessionFile);
	logTakeMismatch(
		"UserPromptSubmit",
		sessionId,
		`claim ${identity.claimId}`,
		readReceipt(at),
		"not_this_claim",
		putBackAction(at, sessionFile),
		at,
	);
	return "not_ours";
}

/**
 * Remove this Start's pending claim after the estimate failed: only the file
 * carrying this process's claim identity goes; a later turn's receipt that
 * holds the name instead is preserved (see takeOwnClaim).
 */
function abandonClaim(sessionFile, sessionId, identity) {
	try {
		takeOwnClaim(sessionFile, sessionId, identity);
	} catch (err) {
		loudError(`could not release the session claim ${sessionFile}: ${firstLine(String(err))}`);
	}
}

/**
 * Replace this Start's own pending claim with the final receipt, behind the
 * fence — fail closed. Unless the fence file was written by this process, the
 * claim is not taken: the slot is never emptied unfenced, since a duplicate
 * Start claiming it would spend a second estimate for the turn. The claim
 * stays for the pending window, the receipt is kept under a closing name and
 * a `handover_refused` line says why. Behind the fence, the claim is taken
 * by rename and removed only when it carries this process's claim id; the
 * final receipt is then published exclusively, never renamed onto the name.
 * When a later turn holds the slot instead, or the claim was displaced and
 * the slot is empty, the final receipt does not take the slot — that would
 * make an old estimate current — and it stays under a closing name, like any
 * orphaned one, with a `receipt_orphaned` line. When the publish is refused
 * throughout because another claim holds the slot, that claim landed in this
 * handover's empty instant: it is named in a marker (see `markHandedOver`)
 * before the fence is lowered, so its owner yields however long it was
 * paused. A publish that fails outright (not a refusal) leaves the slot empty
 * with the estimate spent; this Start's claim — `claimBytes`, the bytes it
 * claimed with — is put back behind the fence before it is lowered, so a
 * duplicate Start finds the slot held (see `incompleteHandover`). Returns the
 * active path or the closing path.
 */
async function publishFinalReceipt(sessionFile, sessionId, identity, receipt, claimBytes) {
	const bytes = JSON.stringify(receipt, null, 2);
	const refused = raiseFence(sessionId, identity);
	if (refused !== null) {
		loudError(
			`could not raise the handover fence in ${LOG_DIR} (${refused}): the session claim is left in place and the receipt for ${receipt.estimateId} is kept under a closing name`,
		);
		logEvent({
			event: "handover_refused",
			sessionId,
			estimateId: receipt.estimateId,
			claimId: identity.claimId,
			reason: refused,
			claim: "left_in_place",
		});
		return orphanFinalReceipt(sessionId, receipt, bytes);
	}
	try {
		const outcome = takeOwnClaim(sessionFile, sessionId, identity);
		if (outcome === "gone") {
			logTakeMismatch(
				"UserPromptSubmit",
				sessionId,
				`claim ${identity.claimId}`,
				readReceipt(sessionFile),
				"claim_gone",
				"none",
				sessionFile,
			);
		}
		if (outcome !== "removed") return orphanFinalReceipt(sessionId, receipt, bytes);
		// A duplicate Start that claimed in the instant the slot was empty
		// releases its claim when it sees the fence; a refusal is retried
		// briefly for that release before the handover is given up.
		for (let attempt = 1; attempt <= FINAL_PUBLISH_ATTEMPTS; attempt++) {
			let published = false;
			try {
				published = publishExclusive(sessionFile, bytes);
			} catch (err) {
				return incompleteHandover(sessionFile, sessionId, identity, receipt, bytes, claimBytes, err);
			}
			if (published) return sessionFile;
			if (attempt < FINAL_PUBLISH_ATTEMPTS)
				await new Promise((resolve) => setTimeout(resolve, FINAL_PUBLISH_DELAY_MS));
		}
		return giveUpHandover(sessionFile, sessionId, identity, receipt, bytes, claimBytes);
	} finally {
		lowerFence(sessionId, identity);
	}
}

/**
 * The publish itself failed — not a refusal but a write that threw — with
 * the slot empty and the estimate spent. Behind the fence (the caller lowers
 * it), this Start's claim goes back to the active name: a duplicate Start
 * then finds the slot held and spends nothing, for the pending window. A
 * claim that cannot go back because the slot is already held is said so; the
 * receipt is kept under a closing name either way.
 */
function incompleteHandover(sessionFile, sessionId, identity, receipt, bytes, claimBytes, err) {
	let claim = "restored";
	try {
		if (!publishExclusive(sessionFile, claimBytes)) claim = "held_by_another";
	} catch (restoreErr) {
		claim = `not_restored (${safeString(restoreErr?.code) || "unknown"})`;
	}
	loudError(
		`could not publish the final receipt for ${sessionFile} (${firstLine(String(err))}); the session claim is ${claim} and the receipt for ${receipt.estimateId} is kept under a closing name`,
	);
	logEvent({
		event: "handover_incomplete",
		sessionId,
		estimateId: receipt.estimateId,
		claimId: identity.claimId,
		reason: safeString(err?.code) || "unknown",
		claim,
	});
	return orphanFinalReceipt(sessionId, receipt, bytes);
}

/**
 * The publish was refused throughout: the slot is held by something that is
 * not this Start's claim. The holder may have released since the last
 * refusal, so one more exclusive attempt; otherwise the receipt is orphaned.
 * A pending claim at the name is one that landed in this handover's empty
 * instant: it is named in a marker before the caller lowers the fence, so its
 * owner yields when it next looks, after any pause.
 */
function giveUpHandover(sessionFile, sessionId, identity, receipt, bytes, claimBytes) {
	let published = false;
	try {
		published = publishExclusive(sessionFile, bytes);
	} catch (err) {
		return incompleteHandover(sessionFile, sessionId, identity, receipt, bytes, claimBytes, err);
	}
	if (published) return sessionFile;
	const held = readReceipt(sessionFile);
	const foreign =
		estimateIdOf(held) === "" && typeof held.session?.claimId === "string" && held.session.claimId !== ""
			? held.session.claimId
			: "";
	if (foreign !== "") markHandedOver(sessionId, foreign, identity, receipt);
	return orphanFinalReceipt(sessionId, receipt, bytes);
}

function orphanFinalReceipt(sessionId, receipt, bytes) {
	// The final receipt stays whole under its own closing name; the next event
	// reconciles it.
	const orphan = closingFileFor(sessionId);
	writeFileSync(orphan, bytes, { mode: FILE_MODE, flag: "wx" });
	logEvent({ event: "receipt_orphaned", sessionId, estimateId: receipt.estimateId, path: orphan });
	return orphan;
}

function fenceFileFor(sessionId, claimId) {
	return join(LOG_DIR, `${FENCE_PREFIX}${safeSessionId(sessionId)}-${claimId}.json`);
}

/**
 * The in-flight fence for this Start's claim, raised before the claim is
 * taken. Returns null only when this process wrote the fence file; any
 * failure returns its code — the name is unique to the claim id, so an
 * EEXIST here is not "ours already standing" but a real failure, and the
 * caller then leaves the claim in place.
 */
function raiseFence(sessionId, identity) {
	const bytes = JSON.stringify(
		{ sessionId, claimId: identity.claimId, pid: process.pid, at: new Date().toISOString() },
		null,
		2,
	);
	try {
		ensureStateDir();
		writeFileSync(
			fenceFileFor(sessionId, identity.claimId),
			bytes,
			{ mode: FILE_MODE, flag: "wx" },
		);
		return null;
	} catch (err) {
		return safeString(err?.code) || "unknown";
	}
}

function lowerFence(sessionId, identity) {
	removeReceipt(fenceFileFor(sessionId, identity.claimId));
}

function handedFileFor(sessionId, claimId) {
	return join(LOG_DIR, `${HANDED_PREFIX}${safeSessionId(sessionId)}-${safeClaimId(claimId)}.json`);
}

/**
 * The durable half of a handover that could not complete. The finalizer found
 * `claimId` — a pending claim that is not its own — holding the slot when it
 * gave up: that claim landed in the handover's empty instant, and the turn's
 * estimate was already spent by the finalizer. The marker names it, so its
 * owner yields when it next looks, after any pause, while the marker is
 * younger than the pending window (`skip_pending_session`, reason
 * `handed_over`); after that it is a leftover and the owner proceeds. Written
 * before the fence is lowered; removed by the owner that honours it, or by
 * whoever finds it older than the window. Returns false only when it could
 * not be written (then said loudly, with a ledger line).
 */
function markHandedOver(sessionId, claimId, identity, receipt) {
	const path = handedFileFor(sessionId, claimId);
	const bytes = JSON.stringify(
		{
			sessionId,
			claimId,
			handedBy: identity.claimId,
			estimateId: receipt.estimateId,
			pid: process.pid,
			at: new Date().toISOString(),
		},
		null,
		2,
	);
	try {
		ensureStateDir();
		writeFileSync(path, bytes, { mode: FILE_MODE, flag: "wx" });
	} catch (err) {
		if (err?.code === "EEXIST") return true;
		loudError(`could not write the handover marker ${path}: ${firstLine(String(err))}`);
		logEvent({
			event: "handover_yield_unmarked",
			sessionId,
			claimId: identity.claimId,
			estimateId: receipt.estimateId,
			foreignClaimId: claimId,
			reason: safeString(err?.code) || "unknown",
		});
		return false;
	}
	logEvent({
		event: "handover_yield_requested",
		sessionId,
		claimId: identity.claimId,
		estimateId: receipt.estimateId,
		foreignClaimId: claimId,
		path,
	});
	return true;
}

/**
 * The marker naming this very claim, while it is younger than the pending
 * window; null when there is none. One older than the window is a leftover
 * and is removed here, so the claim's owner proceeds.
 */
function handedOverMarker(sessionId, claimId) {
	const path = handedFileFor(sessionId, claimId);
	try {
		if (!existsSync(path)) return null;
		if (fileAgeMs(path) < PENDING_WINDOW_MS) return path;
		removeReceipt(path);
	} catch {
		/* ignore */
	}
	return null;
}

/** The age of a state file in ms: its own `at` when it carries one, else its mtime. */
function fileAgeMs(path) {
	try {
		const atMs = Date.parse(JSON.parse(readFileSync(path, "utf8"))?.at ?? "");
		if (Number.isFinite(atMs)) return Date.now() - atMs;
	} catch {
		/* judged by mtime below */
	}
	return Date.now() - statSync(path).mtimeMs;
}

/**
 * Why a Start that holds the slot must yield it: "finalizing" — a fence of
 * this session is up, so the claim landed in a handover's empty instant — or
 * "handed_over" — a marker names this very claim, written by the finalizer
 * that found it in the slot. Null when neither.
 */
function handoverHolding(sessionId, claimId) {
	if (activeFence(sessionId)) return "finalizing";
	if (handedOverMarker(sessionId, claimId)) return "handed_over";
	return null;
}

/**
 * The fence of a Start finalizing this session's claim right now — younger
 * than the pending window and its process alive — or null. Between that
 * Start's take of its own claim and the publish of its final receipt the
 * active name is empty for an instant; a Start that sees the fence yields
 * instead of claiming the slot. A fence whose process is gone, or older than
 * the window (a CLI call is capped far below it), is a leftover and is
 * removed; its name is unique to the claim that raised it. A handover marker
 * (see `markHandedOver`) older than the window is a leftover too and is
 * removed here; a young one is judged by its owner in `handedOverMarker`.
 */
function activeFence(sessionId) {
	const id = safeSessionId(sessionId);
	const fencePrefix = `${FENCE_PREFIX}${id}-`;
	const handedPrefix = `${HANDED_PREFIX}${id}-`;
	try {
		for (const name of readdirSync(LOG_DIR)) {
			if (!name.endsWith(".json")) continue;
			const path = join(LOG_DIR, name);
			if (name.startsWith(handedPrefix)) {
				if (fileAgeMs(path) >= PENDING_WINDOW_MS) removeReceipt(path);
				continue;
			}
			if (!name.startsWith(fencePrefix)) continue;
			let pid = 0;
			let atMs = Number.NaN;
			try {
				const fence = JSON.parse(readFileSync(path, "utf8"));
				pid = Number(fence?.pid);
				atMs = Date.parse(fence?.at ?? "");
			} catch {
				/* unreadable: judged by mtime below */
			}
			if (!Number.isFinite(atMs)) atMs = statSync(path).mtimeMs;
			if (Date.now() - atMs < PENDING_WINDOW_MS && pid > 0 && processAlive(pid))
				return path;
			removeReceipt(path);
		}
	} catch {
		/* ignore */
	}
	return null;
}

/** Whether a process with this pid exists, ours or another user's. */
function processAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return err?.code === "EPERM";
	}
}

/**
 * The CLI's one-actual rule (src/dispatcher/tool-registry.ts): a second actual
 * for an estimate is refused with this sentence naming the estimate, so such
 * a refusal means the actual is already recorded.
 */
function duplicateRefusal(text, estimateId) {
	return (
		estimateId !== "" &&
		text.includes(estimateId) &&
		text.includes("already exists") &&
		text.includes("Each estimate can only have one actual")
	);
}

/**
 * Closing receipts a dead Stop left for this session. One is a leftover once
 * its taking process is gone or the take is older than the closing window; a
 * young one with a live process is a Stop in flight and is not touched. Each
 * leftover owned by this event's triple is reconciled once: record-actual is
 * retried with the hours the taking Stop would have recorded (taken-at minus
 * started-at); a duplicate refusal is "already recorded" (the receipt is
 * removed and the ledger says so); any other failure keeps the receipt under
 * a `closing_orphan` line. Nothing here raises.
 */
async function reconcileClosingReceipts(owner) {
	try {
		if (!existsSync(LOG_DIR)) return;
		const leftovers = [];
		for (const name of readdirSync(LOG_DIR).sort()) {
			const taken = parseClosingName(name);
			if (!taken || taken.sessionId !== safeSessionId(owner.sessionId)) continue;
			const ageMs = Date.now() - taken.takenAt;
			const inFlight =
				Number.isFinite(ageMs) && ageMs < CLOSING_WINDOW_MS && processAlive(taken.pid);
			if (!inFlight) leftovers.push({ path: join(LOG_DIR, name), taken });
		}
		if (leftovers.length === 0) return;
		const runtime = resolveEpochRuntime();
		for (const { path, taken } of leftovers) {
			const orphan = (detail) =>
				logEvent({ event: "closing_orphan", sessionId: owner.sessionId, path, ...detail });
			const receipt = readReceipt(path);
			if (receipt.status === "missing") continue;
			if (receipt.status === "unreadable") {
				orphan({ reason: "unreadable" });
				continue;
			}
			const session = receipt.session;
			const estimateId = typeof session.estimateId === "string" ? session.estimateId : "";
			if (!isOwner(session, owner)) {
				orphan({ reason: "other_owner", estimateId });
				continue;
			}
			if (!estimateId) {
				logEvent({
					event: "session_skipped",
					sessionId: owner.sessionId,
					reason: "missing_estimate_id",
					closing: path,
				});
				removeReceipt(path);
				continue;
			}
			const startedMs = Date.parse(session.startedAt ?? "");
			const elapsedHours = (taken.takenAt - startedMs) / 3_600_000;
			if (!Number.isFinite(elapsedHours)) {
				orphan({ reason: "unreadable_started_at", estimateId });
				continue;
			}
			if (elapsedHours < MIN_ACTUAL_HOURS) {
				logEvent({
					event: "session_skipped",
					sessionId: owner.sessionId,
					reason: "below_minimum_actual",
					estimateId,
					closing: path,
				});
				removeReceipt(path);
				continue;
			}
			if (!runtime.ok) {
				orphan({ reason: "runtime_unavailable", estimateId });
				continue;
			}
			const actualHours = Math.round(elapsedHours * 100) / 100;
			const result = await runEpoch(runtime, [
				"record-actual",
				"--estimate-id",
				estimateId,
				"--actual-hours",
				String(actualHours),
				"--format",
				"json",
			]);
			if (result.exitCode === 0) {
				logEvent({
					event: "closing_reconciled",
					sessionId: owner.sessionId,
					estimateId,
					elapsedHours: actualHours,
					takenAt: new Date(taken.takenAt).toISOString(),
					path,
				});
				removeReceipt(path);
				continue;
			}
			if (duplicateRefusal(`${result.stderr}\n${result.stdout}`, estimateId)) {
				logEvent({ event: "closing_recorded_already", sessionId: owner.sessionId, estimateId, path });
				removeReceipt(path);
				continue;
			}
			orphan({
				reason: "record_actual_failed",
				estimateId,
				exitCode: result.exitCode,
				stderr: firstLine(result.stderr || result.stdout),
			});
		}
	} catch (err) {
		logEvent({
			event: "closing_orphan",
			reason: "unexpected_error",
			detail: firstLine(String(err)),
		});
	}
}

async function runCheck(runtime) {
	const result = await runEpoch(runtime, ["--version"], 30_000);
	const version = result.stdout.trim();
	if (result.exitCode !== 0 || version !== RUNTIME_PIN.version) {
		const detail =
			version === ""
				? "printed nothing"
				: `printed "${firstLine(version)}", not ${RUNTIME_PIN.version}`;
		console.error(
			`epoch-lifecycle-hook: ERROR: resolved ${runtime.cli} but \`--version\` ${detail} (exit ${result.exitCode}); this is the npm-bin symlink entry-check failure — the CLI must answer when invoked by its bin path.`,
		);
		logEvent({
			event: "check_failed",
			reason: "version_unavailable",
			cli: runtime.cli,
			exitCode: result.exitCode,
			stdout: firstLine(version),
			stderr: firstLine(result.stderr),
		});
		process.exit(3);
	}
	console.log(`${runtime.cli} ${version}`);
	// Exactly what was verified, in the header's terms: own files content-
	// pinned, dependency trees custody-checked and not content-pinned.
	const pinnedFiles = Object.keys(RUNTIME_PIN.files);
	console.log(
		`verified: package.json and ${pinnedFiles.length - 1} files under dist/ match the ${RUNTIME_PIN.version} pin (sha256) and are owned by the current user, not writable by group or others; every directory from the package root up to / is owned by root or the current user, not writable by group or others`,
	);
	const trees = runtime.dependencyTrees ?? [];
	if (trees.length === 0) {
		console.log(
			"dependency trees: none — no node_modules exists on the path from the package root to /",
		);
		return;
	}
	console.log(
		"dependency trees, custody-checked (every file and directory owned by root or the current user, not writable by group or others; symlinks followed), NOT content-pinned:",
	);
	for (const tree of trees) {
		const where = tree.real === tree.path ? tree.path : `${tree.path} -> ${tree.real}`;
		console.log(
			`  ${where}: files ${tree.files}, directories ${tree.directories}, symlinks ${tree.links}`,
		);
	}
}

/** Start: spend the estimate, then reconcile any closing receipt a dead Stop left. */
async function handleUserPromptSubmit(owner) {
	try {
		await startTurn(owner);
	} finally {
		await reconcileClosingReceipts(owner);
	}
}

/**
 * What a Start does with a receipt, judged on those bytes alone: "leave" (an
 * event to log, nothing touched) or "replace" (stale, or old and unreadable —
 * the slot may be claimed once the receipt has been taken).
 */
function startVerdict(read, owner, ttlHours) {
	const sessionId = owner.sessionId;
	if (read.status === "unreadable") {
		// Fail-safe: a receipt that cannot be read may be another process's
		// write still in flight; it is never destroyed while it is young.
		if (Date.now() - read.mtimeMs < PENDING_WINDOW_MS)
			return {
				action: "leave",
				event: { event: "session_unreadable", hookEvent: "UserPromptSubmit", sessionId },
			};
		return { action: "replace" };
	}
	const session = read.session;
	if (!isOwner(session, owner)) {
		return {
			action: "leave",
			event: {
				event: "skip_other_owner",
				hookEvent: "UserPromptSubmit",
				sessionId,
				lifecycleClient: owner.client,
			},
		};
	}
	const ageMs = Date.now() - Date.parse(session.startedAt ?? "");
	const fresh =
		Number.isFinite(ageMs) && ageMs >= 0 && ageMs < ttlHours * 3_600_000;
	const hasEstimate =
		typeof session.estimateId === "string" && session.estimateId !== "";
	if (fresh && hasEstimate) {
		return {
			action: "leave",
			event: { event: "skip_existing_session", sessionId, estimateId: session.estimateId },
		};
	}
	if (!hasEstimate && fresh && ageMs < PENDING_WINDOW_MS) {
		// Another Start is mid-estimate for this very session.
		return { action: "leave", event: { event: "skip_pending_session", sessionId } };
	}
	return { action: "replace" };
}

async function startTurn(owner) {
	const sessionId = owner.sessionId;
	const sessionFile = sessionFileFor(sessionId);
	const ttlHours = envNumber("EPOCH_LIFECYCLE_SESSION_TTL_HOURS", 12);
	const claimId = newClaimId();
	const base = { sessionId, cwd: owner.cwd, lifecycleClient: owner.client, claimId };
	const pendingBytes = () =>
		JSON.stringify({ ...base, startedAt: new Date().toISOString() }, null, 2);

	// A Start finalizing this very session's claim empties the slot for an
	// instant and will publish this turn's receipt: nothing to claim.
	if (activeFence(sessionId)) {
		logEvent({ event: "skip_pending_session", sessionId, reason: "finalizing" });
		return;
	}

	// Claim the slot before spending an estimate: a pending receipt with no
	// estimateId, created exclusively, is what overlapping Starts agree on.
	// The bytes are fixed once: the handover puts this very claim back if the
	// final receipt cannot be written (see `incompleteHandover`).
	const claimBytes = pendingBytes();
	let claimed = publishExclusive(sessionFile, claimBytes);
	if (!claimed) {
		const judged = readReceipt(sessionFile);
		if (judged.status === "missing") {
			// Freed between the attempt and the read: ours to take.
			claimed = publishExclusive(sessionFile, claimBytes);
			if (!claimed) return;
		} else {
			const verdict = startVerdict(judged, owner, ttlHours);
			if (verdict.action === "leave") {
				logEvent(verdict.event);
				return;
			}
			// Stale, or old and unreadable: take it before acting on that
			// judgment — what the name holds may have changed since the read,
			// and only the taken bytes decide.
			const takeName = closingFileFor(sessionId);
			const taken = takeReceipt(sessionFile, takeName);
			if (taken === "gone") {
				/* freed meanwhile; claimed below */
			} else if (taken !== "taken") {
				loudError(`could not take the session receipt ${sessionFile}: ${taken}`);
				logEvent({
					event: "hook_failed",
					reason: "receipt_take_failed",
					sessionId,
					detail: taken,
				});
				return;
			} else {
				const held = readReceipt(takeName);
				const heldVerdict = startVerdict(held, owner, ttlHours);
				if (heldVerdict.action === "leave") {
					// Not what was judged: a fresh, valid or in-flight receipt
					// landed at the name. Preserve it and spend nothing.
					const at = putBackReceipt(takeName, sessionFile);
					logTakeMismatch(
						"UserPromptSubmit",
						sessionId,
						describeReceipt(judged),
						held,
						heldVerdict.event.event,
						putBackAction(at, sessionFile),
						at,
					);
					logEvent(heldVerdict.event);
					return;
				}
				if (!sameReceipt(held, judged)) {
					logTakeMismatch(
						"UserPromptSubmit",
						sessionId,
						describeReceipt(judged),
						held,
						"stale_replaced",
						"removed",
						takeName,
					);
				}
				removeReceipt(takeName);
			}
			logEvent({ event: "stale_session_replaced", sessionId });
			claimed = publishExclusive(sessionFile, claimBytes);
			if (!claimed) return;
		}
	}
	// Claimed. If another Start is finalizing this very session's claim, the
	// slot was empty only for the instant of its handover — or was, when this
	// claim was named by a marker at the finalizer's give-up: release this
	// claim rather than spend a second estimate for the same turn. The claim
	// is released only by identity, and the marker only once honoured.
	const holding = handoverHolding(sessionId, claimId);
	if (holding) {
		const held = ownClaimAt(sessionFile, claimId);
		if (held) abandonClaim(sessionFile, sessionId, held);
		if (holding === "handed_over") removeReceipt(handedFileFor(sessionId, claimId));
		logEvent({ event: "skip_pending_session", sessionId, reason: holding });
		return;
	}
	// Only the claim this process wrote, still at the name, is spent for.
	const identity = ownClaimAt(sessionFile, claimId);
	if (!identity) {
		logEvent({ event: "skip_pending_session", sessionId, reason: "claim_displaced" });
		return;
	}

	const runtime = resolveEpochRuntime();
	if (!runtime.ok) {
		// Our own claim goes back with us, so the next prompt retries at once.
		abandonClaim(sessionFile, sessionId, identity);
		reportRuntimeFailure(runtime, sessionId);
		return;
	}

	const optimistic = envNumber("EPOCH_LIFECYCLE_OPTIMISTIC_HOURS", 0.25);
	const mostLikely = envNumber("EPOCH_LIFECYCLE_MOST_LIKELY_HOURS", 1);
	const pessimistic = envNumber("EPOCH_LIFECYCLE_PESSIMISTIC_HOURS", 3);

	const result = await runEpoch(runtime, [
		"pert-estimate",
		"--optimistic",
		String(optimistic),
		"--most-likely",
		String(mostLikely),
		"--pessimistic",
		String(pessimistic),
		"--format",
		"json",
	]);

	if (result.exitCode !== 0) {
		const detail = firstLine(result.stderr || result.stdout);
		loudError(
			`pert-estimate failed (exit ${result.exitCode}) using ${runtime.cli}: ${detail || "no output"}`,
		);
		logEvent({
			event: "estimate_failed",
			sessionId,
			cli: runtime.cli,
			exitCode: result.exitCode,
			stderr: detail,
		});
		abandonClaim(sessionFile, sessionId, identity);
		return;
	}

	let parsed;
	try {
		parsed = JSON.parse(result.stdout);
	} catch {
		loudError(
			`pert-estimate returned unparsable output using ${runtime.cli}`,
		);
		logEvent({
			event: "estimate_failed",
			sessionId,
			cli: runtime.cli,
			reason: "unparsable_output",
			stdout: firstLine(result.stdout),
		});
		abandonClaim(sessionFile, sessionId, identity);
		return;
	}

	const estimateId =
		parsed?.data?.feedbackRef ?? parsed?.feedbackRef ?? parsed?.data?.estimateId;
	if (typeof estimateId !== "string" || estimateId === "") {
		loudError(
			`pert-estimate returned no feedbackRef using ${runtime.cli}; the estimate was not recorded`,
		);
		logEvent({
			event: "estimate_failed",
			sessionId,
			cli: runtime.cli,
			reason: "missing_feedback_ref",
		});
		abandonClaim(sessionFile, sessionId, identity);
		return;
	}

	const receipt = {
		startedAt: new Date().toISOString(),
		estimateId,
		...base,
		cli: runtime.cli,
	};
	let at;
	try {
		at = await publishFinalReceipt(sessionFile, sessionId, identity, receipt, claimBytes);
	} catch (err) {
		// The estimate is spent. The claim is never released without a fence
		// here — a freed slot would let a duplicate Start spend a second
		// estimate for the turn — so it stays and ages out with the pending
		// window; the receipt is kept whole under a closing name when that is
		// still possible.
		loudError(
			`could not write the session file ${sessionFile}: ${firstLine(String(err))}; the session claim is left in place`,
		);
		logEvent({
			event: "estimate_failed",
			sessionId,
			cli: runtime.cli,
			estimateId,
			reason: "receipt_write_failed",
			stderr: firstLine(String(err)),
			claim: "left_in_place",
		});
		try {
			at = orphanFinalReceipt(sessionId, receipt, JSON.stringify(receipt, null, 2));
		} catch (orphanErr) {
			loudError(`could not keep the receipt for ${estimateId} under a closing name: ${firstLine(String(orphanErr))}`);
			logEvent({
				event: "receipt_lost",
				sessionId,
				estimateId,
				reason: "orphan_unwritable",
				stderr: firstLine(String(orphanErr)),
			});
			return;
		}
	}

	logEvent({
		event: "session_started",
		sessionId,
		estimateId,
		expectedHours: parsed?.data?.expected ?? null,
		cwd: owner.cwd,
		lifecycleClient: owner.client,
		cli: runtime.cli,
		...(at === sessionFile ? {} : { receipt: "closing" }),
	});
}

/** Stop: record the turn, then reconcile any closing receipt a dead Stop left. */
async function handleStop(owner) {
	try {
		await stopTurn(owner);
	} finally {
		await reconcileClosingReceipts(owner);
	}
}

/**
 * What a Stop does with a receipt, judged on those bytes alone: "preserve"
 * (nothing to record — the reason names why; the receipt is never touched),
 * "remove" (a pending receipt whose estimate never came, older than the
 * pending window) or "record".
 */
function stopVerdict(read, owner) {
	if (read.status !== "ok") return { action: "preserve", reason: read.status };
	const session = read.session;
	if (!isOwner(session, owner)) return { action: "preserve", reason: "other_owner" };
	const estimateId = typeof session.estimateId === "string" ? session.estimateId : "";
	const startedMs = Date.parse(session.startedAt ?? "");
	const ageMs = Date.now() - startedMs;
	// The estimate for this session is still being made.
	if (!estimateId && Number.isFinite(ageMs) && ageMs >= 0 && ageMs < PENDING_WINDOW_MS)
		return { action: "preserve", reason: "pending" };
	if (!estimateId) return { action: "remove", reason: "missing_estimate_id" };
	return { action: "record", estimateId, startedMs };
}

async function stopTurn(owner) {
	const sessionId = owner.sessionId;
	const sessionFile = sessionFileFor(sessionId);
	const read = readReceipt(sessionFile);
	const readVerdict = stopVerdict(read, owner);
	const leave = (event) => logEvent({ ...event, sessionId });
	if (readVerdict.action === "preserve") {
		if (readVerdict.reason === "unreadable") {
			// Fail-safe: never destroy what could not be read; a Start replaces
			// it once it is older than the pending window.
			leave({ event: "session_unreadable" });
		} else if (readVerdict.reason === "other_owner") {
			leave({ event: "skip_other_owner", hookEvent: "Stop", lifecycleClient: owner.client });
		} else if (readVerdict.reason === "pending") {
			leave({ event: "stop_before_estimate" });
		} else {
			leave({ event: "stop_no_session" });
		}
		return;
	}

	// Take the receipt before anything else: a duplicate Stop finds nothing,
	// and what happens next is decided on the taken bytes alone — never on
	// the read above, which may describe a receipt another process has
	// since replaced.
	const closingFile = closingFileFor(sessionId);
	const taken = takeReceipt(sessionFile, closingFile);
	if (taken === "gone") {
		leave({ event: "stop_no_session" });
		return;
	}
	if (taken !== "taken") {
		loudError(`could not take the session receipt ${sessionFile}: ${taken}`);
		logEvent({ event: "hook_failed", reason: "receipt_take_failed", sessionId, detail: taken });
		return;
	}

	const held = readReceipt(closingFile);
	const heldVerdict = stopVerdict(held, owner);
	const samePair =
		heldVerdict.action === readVerdict.action &&
		heldVerdict.estimateId === readVerdict.estimateId &&
		heldVerdict.startedMs === readVerdict.startedMs;
	if (heldVerdict.action === "preserve" || !samePair) {
		// What was taken is not what was read: nothing is recorded from it.
		// It goes back without replacing; when a newer turn already holds the
		// slot it stays under this take's closing name, and the ledger names it.
		const at = putBackReceipt(closingFile, sessionFile);
		logTakeMismatch(
			"Stop",
			sessionId,
			describeReceipt(read),
			held,
			heldVerdict.reason ?? "different_receipt",
			putBackAction(at, sessionFile),
			at,
		);
		return;
	}
	if (heldVerdict.action === "remove") {
		leave({ event: "session_skipped", reason: "missing_estimate_id" });
		removeReceipt(closingFile);
		return;
	}

	// The taken bytes, which match the validated read.
	const { estimateId, startedMs } = heldVerdict;
	const elapsedHours = Number.isFinite(startedMs)
		? (Date.now() - startedMs) / 3_600_000
		: Number.NaN;

	if (!Number.isFinite(elapsedHours) || elapsedHours < MIN_ACTUAL_HOURS) {
		logEvent({
			event: "session_skipped",
			sessionId,
			reason: "below_minimum_actual",
			elapsedHours: Number.isFinite(elapsedHours)
				? Math.round(elapsedHours * 100) / 100
				: null,
			lifecycleClient: owner.client,
		});
		removeReceipt(closingFile);
		return;
	}

	const actualHours = Math.round(elapsedHours * 100) / 100;
	const runtime = resolveEpochRuntime();
	if (!runtime.ok) {
		const at = putBackReceipt(closingFile, sessionFile);
		reportRuntimeFailure(runtime, sessionId);
		if (at !== sessionFile)
			logEvent({ event: "receipt_orphaned", sessionId, estimateId, path: at });
		return;
	}

	const result = await runEpoch(runtime, [
		"record-actual",
		"--estimate-id",
		estimateId,
		"--actual-hours",
		String(actualHours),
		"--format",
		"json",
	]);

	if (result.exitCode !== 0) {
		const detail = firstLine(result.stderr || result.stdout);
		const at = putBackReceipt(closingFile, sessionFile);
		loudError(
			`record-actual failed (exit ${result.exitCode}) for ${estimateId} using ${runtime.cli}: ${detail || "no output"}`,
		);
		logEvent({
			event: "record_actual_failed",
			sessionId,
			estimateId,
			cli: runtime.cli,
			exitCode: result.exitCode,
			stderr: detail,
			receipt: at === sessionFile ? "restored" : "closing",
		});
		if (at !== sessionFile)
			logEvent({ event: "receipt_orphaned", sessionId, estimateId, path: at });
		// The receipt stays: restored, the next Stop retries the same pair;
		// orphaned under its closing name, the next event reconciles it.
		return;
	}

	logEvent({
		event: "session_recorded",
		sessionId,
		estimateId,
		elapsedHours: actualHours,
	});
	removeReceipt(closingFile);
}

async function main() {
	const check = process.argv.includes("--check");

	if (check) {
		const runtime = resolveEpochRuntime();
		if (!runtime.ok) {
			reportRuntimeFailure(runtime);
			process.exit(2);
		}
		await runCheck(runtime);
		return;
	}

	const raw = await readStdin();
	if (raw.trim() === "") {
		logEvent({ event: "hook_skipped", reason: "empty_payload" });
		return;
	}

	let payload;
	try {
		payload = JSON.parse(raw);
	} catch {
		loudError("stdin is not valid JSON");
		logEvent({ event: "hook_failed", reason: "invalid_payload" });
		return;
	}
	if (!payload || typeof payload !== "object") {
		loudError("stdin is not a JSON object");
		logEvent({ event: "hook_failed", reason: "invalid_payload" });
		return;
	}

	const eventName = safeString(payload.hook_event_name ?? payload.hookEventName);
	const sessionId = safeString(payload.session_id ?? payload.sessionId).trim();
	if (eventName !== "UserPromptSubmit" && eventName !== "Stop") {
		logEvent({ event: "hook_ignored", hookEventName: eventName, sessionId });
		return;
	}
	const refusal = mainLifecycleRefusal(payload, eventName);
	if (refusal) {
		logEvent({
			event: "skip_non_main_lifecycle",
			reason: refusal,
			hookEvent: eventName,
			sessionId,
			lifecycleClient: lifecycleClient(payload),
		});
		return;
	}
	const owner = ownerFromPayload(payload);
	if (!owner) {
		logEvent({ event: "skip_missing_owner", hookEvent: eventName });
		return;
	}

	if (eventName === "UserPromptSubmit") {
		await handleUserPromptSubmit(owner);
		return;
	}
	await handleStop(owner);
}

main().catch((err) => {
	console.error(
		`epoch-lifecycle-hook: ERROR: unexpected failure: ${firstLine(String(err))}`,
	);
	logEvent({ event: "hook_failed", reason: "unexpected_error" });
});
