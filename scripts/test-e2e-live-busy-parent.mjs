#!/usr/bin/env node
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

const FIXTURE_SOURCE = join(import.meta.dirname, "live-slow-check.fixture.mjs");

const QUESTION = "Which label should the report use: A or B?";

const DEFAULT_SLOW_CHECK_SECONDS = 90;

const FIXTURE_FAIL_EXIT_CODE = 3;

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

function findParentSession(sessionDir, marker) {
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

function killLeftovers(tmpRoot) {
	const result = spawnSync("pkill", ["-KILL", "-f", tmpRoot], { stdio: "ignore" });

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

const { runPi, setup, writeAgent } = await import(pathToFileURL(common).href);

const commit = commitOf(repo);

let active;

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
