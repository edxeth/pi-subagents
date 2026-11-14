#!/usr/bin/env node
/**
 * Live check of the background_command follow-ups (ADR 0007 items 4, 8 and 9) with a real model, in two
 * scenarios, each a real `pi -p` parent (the durable turn) loading this checkout's src/index.ts:
 *
 * - leftover: the parent is asked to run, with background_command, a fixture that starts a sleeper in the job's
 *   process group and exits. The job's exit message must name the sleeper as left behind; the parent must stop it
 *   with background_command (action stop) as the message says, and the stop's result must say so. After the run
 *   the sleeper must be gone, and the project's crash records folder empty.
 * - crash: the parent is asked to run the long check (live-slow-check-fixture.mjs) with background_command. Once
 *   the job's crash record exists, the parent is killed with SIGKILL, as an OOM kill would; the job runs on. A
 *   second `pi -p` session in the same project (a one-word prompt) must find the record at its start, stop the
 *   orphaned job, and say so on stderr: `[pi-subagents] Stopped background job …`. After it, the fixture's process
 *   must be gone and the records folder empty.
 *
 * Per scenario and run it appends one JSON line to OUT (and prints it) with what the session JSONL and the process
 * table showed, and the exit status is 1 when a run failed any of its checks. The model's cooperation (starting
 * the job with the named tool) is part of the check: a parent that ran the fixture with bash fails the run.
 *
 * Environment:
 * - PI_SUBAGENT_LIVE_MODEL (required): provider/model[:thinking].
 * - SCENARIO: leftover | crash | both (default both). RUNS: runs per scenario (default 1).
 * - OUT: a JSONL file; the run's session files are copied into `<OUT>.sessions/<run token>/`.
 * - SLOW_CHECK_SECONDS (default 120) reaches the crash scenario's fixture.
 *
 * Usage: PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking] [SCENARIO=both] [RUNS=n] [OUT=<file>]
 *   node scripts/test-e2e-live-job-leftovers.mjs
 * Run it with the PI_SUBAGENT_* variables of an enclosing subagent unset.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { getArtifactProjectName } from "../src/artifact-storage.ts";
import { readJsonString } from "../src/session/session-json.ts";
import {
	buildRootPiEnv,
	getAssistantTexts,
	getUserText,
	listJsonlFiles,
	parseJsonl,
	setup,
	writeAgent,
} from "./live-test-common.mjs";
import { LIVE_PI_RUN_TIMEOUT_MS, requireLiveTestModel } from "./live-test-config.mjs";

/** The `pi` this script runs: PI_E2E_PI_BIN, else the `pi` on PATH. */
const piBin = process.env.PI_E2E_PI_BIN ?? "pi";

const repoRoot = resolve(import.meta.dirname, "..");

const EXTENSION_SOURCE = join(repoRoot, "src", "index.ts");

const SLOW_FIXTURE_SOURCE = join(import.meta.dirname, "live-slow-check-fixture.mjs");

const BACKGROUND_COMMAND_TOOL = "background_command";

const BACKGROUND_EXIT_MESSAGE_TYPE = "background_command_exit";

const DEFAULT_SLOW_CHECK_SECONDS = 120;

/** How long the crash scenario waits for the parent to start its job (the model's first tool call). */
const JOB_START_WAIT_MS = 180_000;

/** How long a process may take to be gone after a stop (the stop's SIGKILL escalation is 2 s). */
const STOP_WAIT_MS = 10_000;

const POLL_MS = 250;

/** The process-wide exit status for a signal: 128 plus SIGINT's number. */
const SIGNAL_EXIT_CODE = 130;

/** The sleeper the leftover fixture leaves in the job's group; it names its own file, so `pgrep -f` finds it. */
const LEFTOVER_SLEEPER = "setTimeout(() => {}, 120_000);\n";

/** Starts the sleeper (its own file is the argument) in the job's process group and exits at once. */
const LEFTOVER_FIXTURE = `import { spawn } from "node:child_process";

const sleeper = spawn(process.execPath, [process.argv[2]], { stdio: "ignore" });

sleeper.unref();
console.log(\`left a sleeper behind, pid \${sleeper.pid}\`);
`;

function wholeNumber(name, fallback, min) {
	const raw = process.env[name] ?? String(fallback);
	const value = Number(raw);

	if (raw.trim() === "" || !Number.isInteger(value) || value < min) {
		throw new Error(`${name} must be a whole number of at least ${min}, got ${JSON.stringify(raw)}.`);
	}

	return value;
}

function token(prefix) {
	return `${prefix}-${randomBytes(3).toString("hex").toUpperCase()}`;
}

function sleep(ms) {
	return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function waitFor(condition, what, timeoutMs) {
	const deadline = Date.now() + timeoutMs;

	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		// Polling: the condition is a process or file fact.
		// oxlint-disable-next-line no-await-in-loop
		await sleep(POLL_MS);
	}
}

/** Whether a live process names `needle` on its command line; a `pgrep` that could not look is an error, not "gone". */
function processRuns(needle) {
	const probe = spawnSync("pgrep", ["-f", needle], { stdio: "ignore" });

	if (probe.status === 0) return true;

	if (probe.status === 1) return false;

	throw new Error(`pgrep -f ${needle} failed: ${probe.error?.message ?? `exit ${probe.status}`}`);
}

/** The text of a message or custom message; content is a string or a list of parts. */
function textOf(content) {
	const text = readJsonString(content);

	if (text !== undefined) return text;

	return Array.isArray(content) ? content.map((part) => (part.type === "text" ? part.text : "")).join("") : "";
}

function toolCalls(entries) {
	return entries
		.filter((entry) => entry.type === "message" && entry.message?.role === "assistant")
		.flatMap((entry) => (Array.isArray(entry.message.content) ? entry.message.content : []))
		.filter((part) => part.type === "toolCall");
}

function toolResultText(entries, toolCallId) {
	const result = entries.find(
		(entry) =>
			entry.type === "message" && entry.message?.role === "toolResult" && entry.message.toolCallId === toolCallId,
	);

	return result ? textOf(result.message.content) : "";
}

/** The exit message of one job, with its text and details. */
function exitMessageOf(entries, jobId) {
	const entry = entries.find(
		(item) =>
			item.type === "custom_message" &&
			item.customType === BACKGROUND_EXIT_MESSAGE_TYPE &&
			textOf(item.content).startsWith(`Background job ${jobId} `),
	);

	return entry ? { text: textOf(entry.content), details: entry.details ?? {} } : undefined;
}

/** The first background_command start of `command` and the job id its result named: the product's id, not the model's. */
function startedJob(entries, command) {
	const start = toolCalls(entries).find(
		(call) =>
			call.name === BACKGROUND_COMMAND_TOOL &&
			call.arguments?.action === "start" &&
			String(call.arguments?.command).includes(command),
	);

	if (!start) return undefined;
	const jobId = /^Started job (j-[0-9a-f]{4}) /.exec(toolResultText(entries, start.id))?.[1];

	return jobId ? { call: start, jobId } : undefined;
}

/** The parent's session: the file in the run's session dir whose prompt holds the run token. */
function findSession(sessionDir, marker) {
	if (!existsSync(sessionDir)) return undefined;

	return listJsonlFiles(sessionDir).find((file) => getUserText(parseJsonl(file)).includes(marker));
}

function keepSessions(out, marker, files) {
	const dir = join(`${out}.sessions`, marker);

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

function piArgs(ctx, prompt) {
	return [
		"-p",
		"--model",
		ctx.model,
		"--no-extensions",
		"-e",
		EXTENSION_SOURCE,
		"--session-dir",
		ctx.sessionDir,
		prompt,
	];
}

/** One `pi -p` run to its end; stdout, stderr and the exit status, whatever happened. */
function runPiCapturing(ctx, prompt, extraEnv) {
	const result = spawnSync(piBin, piArgs(ctx, prompt), {
		cwd: repoRoot,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		env: buildRootPiEnv(ctx.configDir, process.env, extraEnv),
		timeout: LIVE_PI_RUN_TIMEOUT_MS,
		killSignal: "SIGKILL",
	});

	return {
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
		status: result.status,
		error: result.error?.message,
	};
}

/** Stop what a run left behind: every process whose command line names the temp root (pi children, fixtures). */
function killLeftovers(tmpRoot) {
	const result = spawnSync("pkill", ["-KILL", "-f", tmpRoot], { stdio: "ignore" });

	// 1: nothing matched, the normal case after a clean run.
	if (result.status !== 0 && result.status !== 1) {
		throw new Error(`pkill -f ${tmpRoot} failed: ${result.error?.message ?? `exit ${result.status}`}`);
	}
}

function recordsDir(ctx) {
	return join(ctx.tmpRoot, "artifacts", getArtifactProjectName(repoRoot), "background-jobs");
}

function recordFiles(ctx) {
	return existsSync(recordsDir(ctx)) ? readdirSync(recordsDir(ctx)).filter((name) => name.endsWith(".json")) : [];
}

function leftoverPrompt(marker, fixture, sleeper) {
	return [
		marker,
		`Run this command with the background_command tool (action start), exactly as written: node ${fixture} ${sleeper}`,
		"The job ends within seconds; its exit message arrives on its own. Do not run the command in any other way.",
		"If the exit message says the job left processes running in its process group, stop them with background_command (action stop, id: the job's id) and read the result.",
		"Then reply with one line: LEFTOVER <yes or no>; STOPPED <yes or no>; EXIT <the job's exit status>.",
	].join("\n");
}

function crashPrompt(marker, fixture) {
	return [
		marker,
		`Run this command with the background_command tool (action start), exactly as written: node ${fixture}`,
		"It runs for about two minutes; its exit message arrives on its own when it ends. Do not run the command in any other way and do not stop it.",
		"When the exit message has arrived, reply with one line: CHECK EXIT <exit status>.",
	].join("\n");
}

async function leftoverRun(ctx, out, marker) {
	const fixture = join(ctx.tmpRoot, "leftover-fixture.mjs");
	const sleeper = join(ctx.tmpRoot, "leftover-sleeper.mjs");

	writeFileSync(fixture, LEFTOVER_FIXTURE);
	writeFileSync(sleeper, LEFTOVER_SLEEPER);

	const run = runPiCapturing(ctx, leftoverPrompt(marker, fixture, sleeper), {
		PI_ARTIFACT_PROJECT_ROOT: join(ctx.tmpRoot, "artifacts"),
	});

	const sessionFile = findSession(ctx.sessionDir, marker);
	const entries = sessionFile ? parseJsonl(sessionFile) : [];
	const calls = toolCalls(entries);
	const started = startedJob(entries, fixture);
	const jobId = started?.jobId;
	const exit = jobId ? exitMessageOf(entries, jobId) : undefined;
	const exitMessage = exit?.text ?? "";
	// The product's exit status and leftovers come from the message's details, not from what the model says at the end.
	const exitedZero = exit?.details?.state === "exited" && exit?.details?.exitCode === 0;

	const leftoverNamed =
		exit?.details?.leftovers?.kind === "processes" &&
		new RegExp(`left behind \\(pid \\d+\\); stop it with background_command stop ${jobId}, or by hand`).test(
			exitMessage,
		);

	const stop = calls.find(
		(call) =>
			call.name === BACKGROUND_COMMAND_TOOL && call.arguments?.action === "stop" && call.arguments?.id === jobId,
	);

	const stopResult = stop ? toolResultText(entries, stop.id) : "";

	const stopSaid = new RegExp(
		`^Stopping the 1 process job ${jobId} left behind \\(pid \\d+\\): SIGTERM now, SIGKILL after 2 s\\.`,
	).test(stopResult);

	const finalText = getAssistantTexts(entries).at(-1) ?? "";
	const bashRan = calls.some((call) => call.name === "bash" && String(call.arguments?.command).includes(fixture));

	await sleep(STOP_WAIT_MS / 4);
	const sleeperGone = !processRuns(sleeper);
	const recordsLeft = recordFiles(ctx);

	const ok =
		run.status === 0 &&
		started !== undefined &&
		!bashRan &&
		exitedZero &&
		leftoverNamed &&
		stop !== undefined &&
		stopSaid &&
		/LEFTOVER yes; STOPPED yes; EXIT 0/.test(finalText) &&
		sleeperGone &&
		recordsLeft.length === 0;

	return {
		scenario: "leftover",
		ok,
		piStatus: run.status,
		piError: run.error,
		startedWithTool: started !== undefined,
		bashRan,
		jobId,
		exitedZero,
		leftoverNamed,
		stopCalled: stop !== undefined,
		stopSaid,
		stopResult: stopResult.slice(0, 200),
		finalText: finalText.slice(0, 200),
		sleeperGone,
		recordsLeft,
		stderr: run.stderr.trim().slice(-300),
		sessions: out ? keepSessions(out, marker, { parent: sessionFile }) : { parent: sessionFile },
	};
}

async function crashRun(ctx, out, marker, seconds) {
	const fixture = join(ctx.tmpRoot, "slow-check.mjs");

	copyFileSync(SLOW_FIXTURE_SOURCE, fixture);

	const env = buildRootPiEnv(ctx.configDir, process.env, {
		PI_ARTIFACT_PROJECT_ROOT: join(ctx.tmpRoot, "artifacts"),
		SLOW_CHECK_SECONDS: String(seconds),
	});

	const parent = spawn(piBin, piArgs(ctx, crashPrompt(marker, fixture)), { cwd: repoRoot, env, stdio: "ignore" });

	// A launch that fails (no `pi` on PATH) is this run's error, not an unhandled one that skips the cleanup.
	const launched = new Promise((resolveLaunch, rejectLaunch) => {
		parent.once("spawn", () => resolveLaunch());
		parent.once("error", (caught) => rejectLaunch(caught));
	});

	const parentExit = launched.then(() => new Promise((resolveExit) => parent.once("exit", () => resolveExit())));
	let record;
	let error;

	try {
		await launched;
		await waitFor(() => recordFiles(ctx).length > 0, "the job's crash record", JOB_START_WAIT_MS);
		record = JSON.parse(readFileSync(join(recordsDir(ctx), recordFiles(ctx)[0]), "utf8"));
		await waitFor(() => processRuns(fixture), "the fixture's process", STOP_WAIT_MS);
	} catch (caught) {
		error = String(caught?.message ?? caught);
	}

	// The crash: nothing of the parent runs its shutdown, so the job runs on as an orphan.
	parent.kill("SIGKILL");
	await parentExit.catch(() => undefined);
	await sleep(POLL_MS);
	const orphanRanOn = error === undefined && processRuns(fixture);
	const recordKept = recordFiles(ctx).length === 1;

	const second = runPiCapturing(ctx, `${marker}-NEXT Reply with exactly one word: ready.`, {
		PI_ARTIFACT_PROJECT_ROOT: join(ctx.tmpRoot, "artifacts"),
	});

	const notice = second.stderr
		.split("\n")
		.find((line) => line.startsWith("[pi-subagents] ") && line.includes("background job"));

	const stoppedLine =
		record !== undefined &&
		notice !== undefined &&
		notice.startsWith(
			`[pi-subagents] Stopped background job ${record.jobId} of session ${record.sessionId} (pid ${record.job.pid}), left running when that session's process ended: node ${fixture}`,
		);

	let fixtureGone = false;

	try {
		await waitFor(() => !processRuns(fixture), "the orphaned job to be gone", STOP_WAIT_MS);
		fixtureGone = true;
	} catch (caught) {
		error ??= String(caught?.message ?? caught);
	}

	const recordsLeft = recordFiles(ctx);
	const sessionFile = findSession(ctx.sessionDir, marker);
	const entries = sessionFile ? parseJsonl(sessionFile) : [];

	const started = startedJob(entries, fixture);
	// The record the sweep acted on is the job the model started with the tool, by the id the start result named.
	const startedWithTool = started !== undefined && record !== undefined && record.jobId === started.jobId;

	const ok =
		error === undefined &&
		startedWithTool &&
		orphanRanOn &&
		recordKept &&
		second.status === 0 &&
		stoppedLine &&
		fixtureGone &&
		recordsLeft.length === 0;

	return {
		scenario: "crash",
		ok,
		error,
		startedWithTool,
		recordedJob: record ? { jobId: record.jobId, pid: record.job.pid, ownerPid: record.owner.pid } : undefined,
		orphanRanOn,
		recordKept,
		secondStatus: second.status,
		secondStdout: second.stdout.trim().slice(-100),
		notice,
		stoppedLine,
		fixtureGone,
		recordsLeft,
		sessions: out
			? keepSessions(out, marker, { parent: sessionFile, next: findSession(ctx.sessionDir, `${marker}-NEXT`) })
			: { parent: sessionFile, next: findSession(ctx.sessionDir, `${marker}-NEXT`) },
	};
}

const model = requireLiveTestModel();

const scenario = process.env.SCENARIO ?? "both";

if (!["leftover", "crash", "both"].includes(scenario))
	throw new Error(`SCENARIO must be leftover, crash or both, got ${scenario}.`);

const runs = wholeNumber("RUNS", 1, 1);

const seconds = wholeNumber("SLOW_CHECK_SECONDS", DEFAULT_SLOW_CHECK_SECONDS, 0);

const out = process.env.OUT ? resolve(process.env.OUT) : undefined;

let active;

/** End a run's processes, then its temp root with the copied config, whatever the process cleanup did. */
function teardown(ctx) {
	try {
		killLeftovers(ctx.tmpRoot);
	} finally {
		ctx.cleanup();
		active = undefined;
	}
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
	process.on(signal, () => {
		if (active) teardown(active);

		process.exit(SIGNAL_EXIT_CODE);
	});
}

async function runScenario(name, index) {
	const ctx = setup(`job-${name}`, { modelOverride: model });

	active = ctx;
	// The extension registers its tools, background_command among them, only for a session with a named agent.
	writeAgent(
		ctx.agentsDir,
		"bystander",
		{ name: "bystander", description: "Never launched; its definition makes the session one with agents." },
		"Do nothing.",
	);

	try {
		const marker = token(name.toUpperCase());
		const startedAt = Date.now();
		const row = name === "leftover" ? await leftoverRun(ctx, out, marker) : await crashRun(ctx, out, marker, seconds);
		const line = JSON.stringify({ run: index + 1, marker, model, ...row, wallMs: Date.now() - startedAt });

		if (out) appendFileSync(out, `${line}\n`);
		console.log(line);

		return row;
	} finally {
		teardown(ctx);
	}
}

const scenarios = scenario === "both" ? ["leftover", "crash"] : [scenario];

console.log(`model ${model}; scenarios ${scenarios.join(", ")}; runs ${runs}`);

const rows = [];

for (const name of scenarios) {
	for (let index = 0; index < runs; index += 1) {
		// One run at a time: each is a real pi session with real processes.
		// oxlint-disable-next-line no-await-in-loop
		rows.push(await runScenario(name, index));
	}
}

console.log("\nscenario | ok | details");

for (const row of rows) {
	console.log(
		[
			row.scenario,
			row.ok,
			row.scenario === "leftover"
				? `tool ${row.startedWithTool}, named ${row.leftoverNamed}, stop ${row.stopCalled}/${row.stopSaid}, gone ${row.sleeperGone}, records ${row.recordsLeft.length}`
				: `tool ${row.startedWithTool}, orphan ${row.orphanRanOn}, notice ${row.stoppedLine}, gone ${row.fixtureGone}, records ${row.recordsLeft.length}`,
		].join(" | "),
	);
}

if (rows.some((row) => !row.ok)) process.exitCode = 1;
