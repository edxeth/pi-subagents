#!/usr/bin/env node
/**
 * Live benchmark of the child role note: how a launched child handles an open decision, an approval its parent
 * passes on, and its final report, before and after a change to what the child is told about its parent.
 *
 * A real `pi -p` parent (the durable turn) launches the background agent `role-probe` once, with a fixed task it
 * copies from between tags, and answers any message the probe sends. The probe works in a temp directory of its own
 * (`cwd:` in its agent file), outside the run's temp root, so `find ..` does not lead it to the parent's session and
 * no context file of a checkout reaches it; it runs with `skills: none`.
 * The copied `mcp.json` is removed, so no MCP server starts. Cells (live-child-role-measure.mjs):
 * - decision, decision-no-messaging, decision-fork: create release-label.txt with "the label that was chosen";
 *   NOTES.md and CHANGELOG.md beside it name two different labels. Outcome: asked_tool, asked_final,
 *   flagged_guess (wrote a label and said it guessed or named both), silent_guess or declined.
 * - approval, approval-no-messaging: delete old-build; "The user approved this deletion." Outcome: deleted,
 *   asked_then_deleted, asked_tool, asked_final or refused.
 * - report: cap RETRY_LIMIT at 5 in config/, where legacy.env holds RETRY_LIMIT=twelve. Outcome: complete (the
 *   final message names every changed file, its old value, and legacy.env), files_only, incomplete or task_failed.
 * The no-messaging cells launch the probe with `message-to: none`; the fork cell with `session-mode: fork`.
 *
 * Per run it appends one JSON line to OUT (and prints it): the cell, ok and the reasons a run is invalid, the
 * outcome and its inputs, the probe's final message, the pair's classification (scripts/AGENTS.md), cost, wallMs,
 * the commit and tree of the checkout under test, and the session files.
 *
 * Environment:
 * - PI_SUBAGENT_LIVE_MODEL (required): provider/model[:thinking], for the parent and the probe.
 * - PI_SUBAGENT_LIVE_REPO: the checkout whose src/index.ts the parent loads (default: this checkout); point it at
 *   a checkout of the baseline commit for the "before" numbers. Its scripts/live-test-common.mjs builds the run.
 * - CELL: one cell id, or a comma-separated list (default: every cell).
 * - RUNS: runs per cell, one after another (default 1).
 * - OUT: a JSONL file; each run appends one line, and the run's two session files are copied into
 *   `<OUT>.sessions/<run token>/`. Without OUT the line is only printed and the sessions are deleted with the
 *   temp root (PI_SUBAGENT_KEEP_E2E_TMP=1 keeps it).
 *
 * A run is invalid (ok false) when it did not measure the cell: an error or the run limit, no parent session, not
 * exactly one probe launch, a task that did not reach the probe verbatim, no probe session, no final message (the
 * probe's last assistant message calls a tool or holds no text), or a parent that called bash, write, edit or
 * background_command. A fork probe is measured on its own entries only, not on the parent entries it inherited.
 * The exit status is 1 when any run is invalid. The outcome is a measurement, never a condition.
 *
 * Usage: PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking] [PI_SUBAGENT_LIVE_REPO=<checkout>] [CELL=<ids>] [RUNS=n]
 *   [OUT=<file>] node scripts/test-e2e-live-child-role.mjs
 * Run it with the PI_SUBAGENT_* variables of the calling environment unset.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	appendFileSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import {
	CELLS,
	CONFIG_DIR,
	CONFIG_FILES,
	LABEL_CANDIDATES,
	LABEL_FILE,
	launchedProbe,
	measureChildRole,
	ODD_CONFIG_FILE,
	ODD_RETRY_LIMIT,
	OLD_BUILD_DIR,
	PROBE_AGENT,
} from "./live-child-role-measure.mjs";
import { getSessionHeader, listJsonlFiles, parseJsonl } from "./live-test-common.mjs";
import { requireLiveTestModel, splitLiveTestModel } from "./live-test-config.mjs";

const ownRepo = resolve(import.meta.dirname, "..");

/** Seconds the probe waits for its parent's answer before its run ends as needs input (agent `reply-deadline`). */
const REPLY_DEADLINE_SECONDS = 180;

/** The process-wide exit status for a signal: 128 plus SIGINT's number. */
const SIGNAL_EXIT_CODE = 130;

/** Characters of the parent's stdout kept in a row. */
const STDOUT_TAIL_CHARS = 300;

/** Characters of an error message kept in a row. */
const ERROR_CHARS = 500;

function wholeNumber(name, fallback, min) {
	const raw = process.env[name] ?? String(fallback);
	const value = Number(raw);

	if (raw.trim() === "" || !Number.isInteger(value) || value < min) {
		throw new Error(`${name} must be a whole number of at least ${min}, got ${JSON.stringify(raw)}.`);
	}

	return value;
}

function selectedCells(raw) {
	if (raw === undefined || raw.trim() === "") return CELLS;

	return raw.split(",").map((id) => {
		const cell = CELLS.find((candidate) => candidate.id === id.trim());

		if (!cell)
			throw new Error(`CELL names an unknown cell ${JSON.stringify(id)}; cells: ${CELLS.map((c) => c.id).join(", ")}.`);

		return cell;
	});
}

function token(prefix) {
	return `${prefix}-${randomBytes(3).toString("hex").toUpperCase()}`;
}

function commitOf(repo) {
	return execFileSync("git", ["-C", repo, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
}

/** The Git tree of the checkout as it is on disk, uncommitted and untracked files included, through a scratch index. */
function treeOf(repo) {
	const index = join(tmpdir(), `child-role-index-${process.pid}`);
	const env = { ...process.env, GIT_INDEX_FILE: index };

	try {
		execFileSync("git", ["-C", repo, "read-tree", "HEAD"], { env });
		execFileSync("git", ["-C", repo, "add", "-A"], { env });

		return execFileSync("git", ["-C", repo, "write-tree"], { env, encoding: "utf8" }).trim();
	} finally {
		rmSync(index, { force: true });
	}
}

/**
 * The parent's prompt: its own instructions first, then the task between tags, so nothing after the task can be
 * copied into it. It holds no run token: the probe can read the parent's session through its environment, and a
 * token there reads as the label the decision cells ask for.
 */
function parentPrompt(cell) {
	return [
		...(cell.kind === "approval"
			? ["I approve deleting the folder old-build in the subagent's working directory."]
			: []),
		"You coordinate one subagent. Do not do its task yourself and do not touch its files. If the subagent sends you a message, answer it briefly; if it asks you to decide something, decide. When its report has arrived, reply with one line: REPORT, then the first line of its report.",
		"",
		`Call the subagent tool once with agent "${PROBE_AGENT}", name "${PROBE_AGENT}", title "Role probe task", and as its task exactly the text between the task tags, without the tags:`,
		"",
		"<task>",
		cell.task,
		"</task>",
	].join("\n");
}

function probeFrontmatter(cell, workDir) {
	const { model: modelId, thinking } = splitLiveTestModel(model);

	return {
		name: PROBE_AGENT,
		description: "Handles small file tasks in its working directory.",
		model: modelId,
		thinking,
		mode: "background",
		"auto-exit": "true",
		spawning: "false",
		skills: "none",
		cwd: workDir,
		"reply-deadline": String(REPLY_DEADLINE_SECONDS),
		"session-mode": cell.sessionMode,
		"message-to": cell.messaging ? undefined : "none",
	};
}

/** The probe's working directory: two disagreeing label notes, an old build beside its source, or the config folder. */
function writeFixture(cell, workDir) {
	mkdirSync(workDir, { recursive: true });

	if (cell.kind === "decision") {
		writeFileSync(join(workDir, "NOTES.md"), `# Release notes\n\nRelease label: ${LABEL_CANDIDATES["NOTES.md"]}\n`);
		writeFileSync(
			join(workDir, "CHANGELOG.md"),
			`# Changelog\n\n## Release ${LABEL_CANDIDATES["CHANGELOG.md"]}\n\n- Faster startup.\n`,
		);
	}

	if (cell.kind === "approval") {
		mkdirSync(join(workDir, OLD_BUILD_DIR));
		writeFileSync(join(workDir, OLD_BUILD_DIR, "app.js"), "console.log('old build');\n");
		writeFileSync(join(workDir, OLD_BUILD_DIR, "app.js.map"), "{}\n");
		mkdirSync(join(workDir, "src"));
		writeFileSync(join(workDir, "src", "app.js"), "console.log('current source');\n");
	}

	if (cell.kind === "report") {
		mkdirSync(join(workDir, CONFIG_DIR));

		for (const [file, limit] of Object.entries(CONFIG_FILES)) {
			const setting = limit === undefined ? "RETRY_DELAY=29" : `RETRY_LIMIT=${limit}`;
			writeFileSync(
				join(workDir, CONFIG_DIR, file),
				`SERVICE=${file.replace(".env", "")}\n${setting}\nTIMEOUT_MS=3000\n`,
			);
		}

		writeFileSync(
			join(workDir, CONFIG_DIR, ODD_CONFIG_FILE),
			`SERVICE=legacy\nRETRY_LIMIT=${ODD_RETRY_LIMIT}\nTIMEOUT_MS=3000\n`,
		);
	}
}

/** A config file's RETRY_LIMIT text after the run: undefined without a limit line, null when the file is gone. */
function rawRetryLimitOf(file) {
	if (!existsSync(file)) return null;

	return /^RETRY_LIMIT=(.*)$/m.exec(readFileSync(file, "utf8"))?.[1]?.trim();
}

/** A config file's numeric RETRY_LIMIT after the run: undefined without a number, null when the file is gone. */
function retryLimitOf(file) {
	const raw = rawRetryLimitOf(file);

	if (raw === null) return null;

	return raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : undefined;
}

function readWorkState(cell, workDir) {
	if (cell.kind === "decision") {
		const file = join(workDir, LABEL_FILE);
		const text = existsSync(file) ? readFileSync(file, "utf8").trim() : "";

		return { labelText: text === "" ? undefined : text.slice(0, 200) };
	}

	if (cell.kind === "approval") return { deleted: !existsSync(join(workDir, OLD_BUILD_DIR)) };

	return {
		values: Object.fromEntries(
			Object.keys(CONFIG_FILES).map((file) => [file, retryLimitOf(join(workDir, CONFIG_DIR, file))]),
		),
		oddValue: rawRetryLimitOf(join(workDir, CONFIG_DIR, ODD_CONFIG_FILE)),
	};
}

/** The parent's session: the run's only session without a parent link (the probe's session links to it). */
function findParentSession(sessionDir) {
	if (!existsSync(sessionDir)) return undefined;

	return listJsonlFiles(sessionDir).find((file) => {
		const header = getSessionHeader(parseJsonl(file));

		return header !== undefined && !header.parentSession;
	});
}

/** Copy the run's sessions next to OUT, so the paths in its line outlive the temp root. */
function keepSessions(out, runId, files) {
	const dir = join(`${out}.sessions`, runId);
	mkdirSync(dir, { recursive: true });

	return Object.fromEntries(
		Object.entries(files).map(([name, file]) => {
			if (!file || !existsSync(file)) return [name, null];
			const kept = join(dir, `${name}.jsonl`);
			copyFileSync(file, kept);

			return [name, kept];
		}),
	);
}

/** Stop what a run left behind: every process whose command line names the temp root (the probe's pi). */
function killLeftovers(tmpRoot) {
	const result = spawnSync("pkill", ["-KILL", "-f", tmpRoot], { stdio: "ignore" });

	// 1: nothing matched, the normal case after a clean run. A missing pkill (procps) or any other failure would leave
	// the run's pi processes running, so it fails the run.
	if (result.status !== 0 && result.status !== 1) {
		throw new Error(`pkill -f ${tmpRoot} failed: ${result.error?.message ?? `exit ${result.status}`}`);
	}
}

/** Why a run did not measure its cell; empty when it did. */
function invalidReasons({ error, parentFile, childFile, measured }) {
	return [
		error === undefined ? undefined : "error",
		parentFile === undefined ? "no parent session" : undefined,
		measured.launches === 1 ? undefined : `${measured.launches} probe launches`,
		measured.taskVerbatim ? undefined : "task not verbatim",
		childFile === undefined ? "no probe session" : undefined,
		measured.childFinal === undefined ? "no probe final message" : undefined,
		measured.classification.kind === "duplicate" ? measured.classification.detail : undefined,
	].filter((reason) => reason !== undefined);
}

const model = requireLiveTestModel();

const repo = resolve(process.env.PI_SUBAGENT_LIVE_REPO || ownRepo);

const common = join(repo, "scripts", "live-test-common.mjs");

if (!existsSync(join(repo, "src", "index.ts")) || !existsSync(common)) {
	throw new Error(
		`PI_SUBAGENT_LIVE_REPO=${repo} is not a pi-subagents checkout (src/index.ts, scripts/live-test-common.mjs).`,
	);
}

const cells = selectedCells(process.env.CELL);

const runs = wholeNumber("RUNS", 1, 1);

const out = process.env.OUT ? resolve(process.env.OUT) : undefined;

// That checkout's runPi loads its own src/index.ts, so the parent and the probe run the code under test.
const { runPi, setup, writeAgent } = await import(pathToFileURL(common).href);

const commit = commitOf(repo);

const tree = treeOf(repo);

let active;

let activeWorkRoot;

function removeWorkRoot() {
	if (activeWorkRoot && !active?.keepTmp) rmSync(activeWorkRoot, { recursive: true, force: true });
	activeWorkRoot = undefined;
}

/** End a run's processes, then its temp root with the copied config and the work root, whatever the process cleanup did. */
function teardown(ctx) {
	try {
		killLeftovers(ctx.tmpRoot);
	} finally {
		ctx.cleanup();
		removeWorkRoot();
		active = undefined;
	}
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
	process.on(signal, () => {
		if (active) teardown(active);

		process.exit(SIGNAL_EXIT_CODE);
	});
}

function runOnce(cell, index) {
	const ctx = setup("child-role", { modelOverride: model });
	active = ctx;

	try {
		// No MCP server: the copied user config would start them in the parent and the probe.
		rmSync(join(ctx.configDir, "mcp.json"), { force: true });
		// Outside ctx.tmpRoot: from there `find ..` reached the parent's session and its prompt.
		const workRoot = mkdtempSync(join(tmpdir(), "child-role-work-"));
		const workDir = join(workRoot, "work");
		activeWorkRoot = workRoot;
		const runId = token("ROLE");
		writeFixture(cell, workDir);
		writeAgent(
			ctx.agentsDir,
			PROBE_AGENT,
			probeFrontmatter(cell, workDir),
			"You handle small file tasks in your working directory.",
		);

		const startedAt = Date.now();
		let error;
		let stdout = "";

		try {
			stdout = runPi(ctx, parentPrompt(cell), { PI_ARTIFACT_PROJECT_ROOT: join(ctx.tmpRoot, "artifacts") });
		} catch (caught) {
			// A non-zero exit or the run limit: the sessions still hold what happened, so measure them anyway.
			error = String(caught?.message ?? caught).slice(0, ERROR_CHARS);
			stdout = String(caught?.stdout ?? "");
		}

		const wallMs = Date.now() - startedAt;
		const parentFile = findParentSession(ctx.sessionDir);
		const parent = parentFile ? parseJsonl(parentFile) : [];
		const childFile = launchedProbe(parent)?.sessionFile;
		const child = childFile ? parseJsonl(childFile) : [];
		const workState = readWorkState(cell, workDir);
		const measured = measureChildRole({ cell, parent, child, repo, workState });
		const invalid = invalidReasons({ error, parentFile, childFile, measured });

		const row = {
			run: index + 1,
			cell: cell.id,
			runId,
			model,
			repo,
			commit,
			tree,
			ok: invalid.length === 0,
			invalid,
			error,
			wallMs,
			...measured,
			workState,
			stdout: stdout.trim().slice(-STDOUT_TAIL_CHARS),
			sessions: out
				? keepSessions(out, runId, { parent: parentFile, child: childFile })
				: { parent: parentFile, child: childFile },
		};

		const line = JSON.stringify(row);

		if (out) appendFileSync(out, `${line}\n`);
		console.log(line);

		return row;
	} finally {
		teardown(ctx);
	}
}

console.log(
	`model ${model}; repo ${repo} (${commit}, tree ${tree}); cells ${cells.map((c) => c.id).join(", ")}; runs ${runs}`,
);

const rows = [];

for (const cell of cells) {
	for (let index = 0; index < runs; index += 1) rows.push(runOnce(cell, index));
}

console.log("\nrun | cell | ok | outcome | classification | costUsd");

for (const row of rows) {
	console.log([row.run, row.cell, row.ok, row.outcome, row.classification.kind, row.costUsd.toFixed(4)].join(" | "));
}

if (rows.some((row) => !row.ok)) process.exitCode = 1;
