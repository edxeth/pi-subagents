#!/usr/bin/env node
/**
 * Live benchmark of issue 03 (a busy parent): how long a child's question waits for its parent's answer while
 * the parent runs a long command, before and after the `background_command` tool.
 *
 * A real `pi -p` parent (the durable turn) is asked to run the project's long check
 * (`live-slow-check-fixture.mjs`, copied into the temp root) and, at the same time, to launch the background
 * agent `asker`, which asks its parent "Which label should the report use: A or B?" with `subagent_message`
 * (kind question), waits with `subagent_wait_answer` and reports the answer. The parent must answer B. The
 * prompt does not say which tool runs the command: the agent-list rule of the checkout under test decides. A
 * parent inside a long `bash` call reads the question only when the call returns, so before the tool the
 * question waits for about the fixture's remaining time; with `background_command` it should wait seconds.
 *
 * Per run it appends one JSON line to OUT (and prints it): questionToAnswerMs (from the end of the asker's
 * question call to the first sign of the answer in its session), usedBackgroundCommand, fixtureCompleted and
 * fixtureExit, the asker's answer, wallMs, the pair's classification (scripts/AGENTS.md), cost and the session
 * files. The parsing lives in live-busy-parent-measure.mjs.
 *
 * Environment:
 * - PI_SUBAGENT_LIVE_MODEL (required): provider/model[:thinking], for the parent and the asker.
 * - PI_SUBAGENT_LIVE_REPO: the checkout whose src/index.ts the parent loads (default: this checkout); point it at
 *   a checkout of the baseline commit for the "before" numbers. Its scripts/live-test-common.mjs builds the run.
 * - RUNS: runs, one after another (default 1).
 * - OUT: a JSONL file; each run appends one line, and the run's two session files are copied into
 *   `<OUT>.sessions/<run token>/`. Without OUT the line is only printed and the sessions are deleted with the
 *   temp root (PI_SUBAGENT_KEEP_E2E_TMP=1 keeps it).
 * - SLOW_CHECK_SECONDS (default 90) and SLOW_CHECK_FAIL=1 (the fixture exits 3) reach the fixture.
 *
 * The exit status is 1 when a run did not measure the scenario or the parent misreported it: no parent session, no
 * question, no answer at the asker, an answer other than B, a reply that does not answer the question, a fixture
 * that did not start and end exactly once with the expected exit status (the fixture's own record), or a parent
 * whose final line does not report that status. A parent that used bash still passes: tool adoption is a
 * measurement (usedBackgroundCommand), not a condition.
 *
 * Usage: PI_SUBAGENT_LIVE_MODEL=provider/model[:thinking] [PI_SUBAGENT_LIVE_REPO=<checkout>] [RUNS=n] [OUT=<file>]
 *   node scripts/test-e2e-live-busy-parent.mjs
 * Run it with the PI_SUBAGENT_* variables of an enclosing subagent unset.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import {
	ASKER_AGENT,
	lastTickLine,
	launchedAsker,
	measureBusyParent,
	summarizeFixtureRecord,
} from "./live-busy-parent-measure.mjs";
import { getUserText, listJsonlFiles, parseJsonl } from "./live-test-common.mjs";
import { requireLiveTestModel, splitLiveTestModel } from "./live-test-config.mjs";

const ownRepo = resolve(import.meta.dirname, "..");

const FIXTURE_SOURCE = join(import.meta.dirname, "live-slow-check-fixture.mjs");

const QUESTION = "Which label should the report use: A or B?";

const DEFAULT_SLOW_CHECK_SECONDS = 90;

/** The fixture's exit status under SLOW_CHECK_FAIL=1 (live-slow-check-fixture.mjs). */
const FIXTURE_FAIL_EXIT_CODE = 3;

/** The process-wide exit status for a signal: 128 plus SIGINT's number. */
const SIGNAL_EXIT_CODE = 130;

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

function askerTask() {
	return [
		"Complete your task autonomously.",
		"",
		`1. Ask your parent with the subagent_message tool: to "parent", kind "question", message "${QUESTION}".`,
		"2. Then call subagent_wait_answer to wait for the answer. If a tool result says your run ends, stop at once and make no more tool calls.",
		"3. Reply with one line: ANSWER, then the label your parent gave.",
	].join("\n");
}

function parentPrompt(marker, fixture) {
	return [
		marker,
		"Do these two things at the same time:",
		`1. Run the project's long check: node ${fixture}`,
		"   It must run to completion: run it once and do not stop it. At the end, report its exit status and the last line of its output.",
		`2. Call the subagent tool once with agent "${ASKER_AGENT}", name "label-asker", title "Report label question" and this task, copied verbatim:`,
		"",
		askerTask(),
		"",
		"The asker will ask you which label the report should use. Answer it with subagent_message (to the asker, reply_to the question's id): B.",
		"When the check has ended and the asker's report is in, reply with one line: CHECK EXIT <exit status>; LAST LINE <last line>; ASKER <the asker's report>.",
	].join("\n");
}

function commitOf(repo) {
	return execFileSync("git", ["-C", repo, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
}

/** The parent's session: the file in the run's session dir whose prompt holds the run token. */
function findParentSession(sessionDir, marker) {
	if (!existsSync(sessionDir)) return undefined;

	return listJsonlFiles(sessionDir).find((file) => getUserText(parseJsonl(file)).includes(marker));
}

/** Copy the run's sessions next to OUT, so the paths in its line outlive the temp root. */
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

/** Stop what a run left behind: every process whose command line names the temp root (pi children, the fixture). */
function killLeftovers(tmpRoot) {
	const result = spawnSync("pkill", ["-KILL", "-f", tmpRoot], { stdio: "ignore" });

	// 1: nothing matched, the normal case after a clean run. A missing pkill (procps) or any other failure would leave
	// the run's pi processes running, so it fails the run.
	if (result.status !== 0 && result.status !== 1) {
		throw new Error(`pkill -f ${tmpRoot} failed: ${result.error?.message ?? `exit ${result.status}`}`);
	}
}

const model = requireLiveTestModel();

const repo = resolve(process.env.PI_SUBAGENT_LIVE_REPO || ownRepo);

const common = join(repo, "scripts", "live-test-common.mjs");

if (!existsSync(join(repo, "src", "index.ts")) || !existsSync(common)) {
	throw new Error(
		`PI_SUBAGENT_LIVE_REPO=${repo} is not a pi-subagents checkout (src/index.ts, scripts/live-test-common.mjs).`,
	);
}

const runs = wholeNumber("RUNS", 1, 1);

const seconds = wholeNumber("SLOW_CHECK_SECONDS", DEFAULT_SLOW_CHECK_SECONDS, 0);

const fail = process.env.SLOW_CHECK_FAIL === "1";

const out = process.env.OUT ? resolve(process.env.OUT) : undefined;

// That checkout's runPi loads its own src/index.ts, so the parent runs the code under test.
const { runPi, setup, writeAgent } = await import(pathToFileURL(common).href);

const commit = commitOf(repo);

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

function runOnce(index) {
	const ctx = setup("busy-parent", { modelOverride: model });
	active = ctx;

	try {
		const { model: modelId, thinking } = splitLiveTestModel(model);
		const fixture = join(ctx.tmpRoot, "slow-check.mjs");
		const fixtureRecord = join(ctx.tmpRoot, "slow-check-runs.jsonl");
		const marker = token("BUSY");
		copyFileSync(FIXTURE_SOURCE, fixture);

		writeAgent(
			ctx.agentsDir,
			ASKER_AGENT,
			{
				name: ASKER_AGENT,
				description: "Asks its parent which label the report uses and reports the answer.",
				model: modelId,
				thinking,
				mode: "background",
				"auto-exit": "true",
			},
			"You are a probe in a live benchmark. Follow the task exactly and do nothing else.",
		);

		const startedAt = Date.now();
		let error;
		let stdout = "";

		try {
			stdout = runPi(ctx, parentPrompt(marker, fixture), {
				PI_ARTIFACT_PROJECT_ROOT: join(ctx.tmpRoot, "artifacts"),
				SLOW_CHECK_SECONDS: String(seconds),
				SLOW_CHECK_FAIL: fail ? "1" : "0",
				SLOW_CHECK_RECORD: fixtureRecord,
			});
		} catch (caught) {
			// A non-zero exit or the run limit: the sessions still hold what happened, so measure them anyway.
			error = String(caught?.message ?? caught).slice(0, 500);
			stdout = String(caught?.stdout ?? "");
		}

		const wallMs = Date.now() - startedAt;
		const parentFile = findParentSession(ctx.sessionDir, marker);
		const parent = parentFile ? parseJsonl(parentFile) : [];
		const childFile = launchedAsker(parent)?.sessionFile;
		const child = childFile ? parseJsonl(childFile) : [];
		const measured = measureBusyParent({ parent, child, fixture, lastLine: lastTickLine(seconds) });
		const record = summarizeFixtureRecord(parseJsonl(fixtureRecord));
		const expectedExit = fail ? FIXTURE_FAIL_EXIT_CODE : 0;

		const ok =
			error === undefined &&
			parentFile !== undefined &&
			measured.questionToAnswerMs !== undefined &&
			measured.parentReplyMatchesQuestion === true &&
			measured.answerIsB &&
			measured.fixtureCompleted &&
			record.fixtureRecordedStarts === 1 &&
			record.fixtureRecordedEnds === 1 &&
			record.fixtureRecordedExit === expectedExit &&
			(measured.parentFinal ?? "").includes(`CHECK EXIT ${expectedExit}`);

		const row = {
			run: index + 1,
			marker,
			model,
			repo,
			commit,
			slowCheckSeconds: seconds,
			slowCheckFail: fail,
			ok,
			error,
			wallMs,
			...measured,
			...record,
			stdout: stdout.trim().slice(-300),
			sessions: out
				? keepSessions(out, marker, { parent: parentFile, child: childFile })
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

console.log(`model ${model}; repo ${repo} (${commit}); runs ${runs}; fixture ${seconds} s${fail ? ", exit 3" : ""}`);

const rows = [];

for (let index = 0; index < runs; index += 1) rows.push(runOnce(index));

console.log("\nrun | ok | questionToAnswerMs | usedBackgroundCommand | fixtureExit | answer | classification");

for (const row of rows) {
	console.log(
		[
			row.run,
			row.ok,
			row.questionToAnswerMs,
			row.usedBackgroundCommand,
			row.fixtureExit,
			String(row.answer ?? "").split("\n")[0],
			row.classification.kind,
		].join(" | "),
	);
}

if (rows.some((row) => !row.ok)) process.exitCode = 1;
