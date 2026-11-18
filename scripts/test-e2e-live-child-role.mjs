#!/usr/bin/env node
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

const REPLY_DEADLINE_SECONDS = 180;

const SIGNAL_EXIT_CODE = 130;

const STDOUT_TAIL_CHARS = 300;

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

function rawRetryLimitOf(file) {
	if (!existsSync(file)) return null;

	return /^RETRY_LIMIT=(.*)$/m.exec(readFileSync(file, "utf8"))?.[1]?.trim();
}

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

function findParentSession(sessionDir) {
	if (!existsSync(sessionDir)) return undefined;

	return listJsonlFiles(sessionDir).find((file) => {
		const header = getSessionHeader(parseJsonl(file));

		return header !== undefined && !header.parentSession;
	});
}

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

function killLeftovers(tmpRoot) {
	const result = spawnSync("pkill", ["-KILL", "-f", tmpRoot], { stdio: "ignore" });

	if (result.status !== 0 && result.status !== 1) {
		throw new Error(`pkill -f ${tmpRoot} failed: ${result.error?.message ?? `exit ${result.status}`}`);
	}
}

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

const { runPi, setup, writeAgent } = await import(pathToFileURL(common).href);

const commit = commitOf(repo);

const tree = treeOf(repo);

let active;

let activeWorkRoot;

function removeWorkRoot() {
	if (activeWorkRoot && !active?.keepTmp) rmSync(activeWorkRoot, { recursive: true, force: true });
	activeWorkRoot = undefined;
}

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
		rmSync(join(ctx.configDir, "mcp.json"), { force: true });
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
