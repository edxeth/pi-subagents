#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import {
	agentFrontmatter,
	childToolNames,
	classifyPair,
	createChecks,
	envelopeEntries,
	extensionSource,
	findTopSession,
	killLeftovers,
	lastAssistantText,
	prepareMatrixRoot,
	readAgentEvents,
	readSessionMarkers,
	releaseAgent,
	resultText,
	saveEvidence,
	startProcess,
	timeline,
	toolCallNames,
	toolResults,
	waitForExit,
	waitUntil,
} from "./live-comms-matrix-common.mjs";
import { buildRootPiEnv, listJsonlFiles, parseJsonl, setup, writeAgent } from "./live-test-common.mjs";
import { LIVE_PI_RUN_TIMEOUT_MS } from "./live-test-config.mjs";
import { holdsFor } from "./live-test-poll.mjs";

const MODES = ["on", "off", "nested"];

const NESTED_HOLD_MS = 12_000;

const NESTED_HOLD_POLL_MS = 500;

const QUESTION = "What is the code word?";

const RELEASE_LIMIT_MS = 5 * 60_000;

const EXIT_AFTER_LAST_ENTRY_MS = 15_000;

const registry = [];

const markerDirs = [];

function token(prefix) {
	return `${prefix}-${randomBytes(3).toString("hex").toUpperCase()}`;
}

function dropInheritedIdentity(env) {
	const keep = /^PI_SUBAGENT_(LIVE_|KEEP_E2E_TMP$|ALLOW_)/;

	for (const key of Object.keys(env)) {
		if (
			(key.startsWith("PI_SUBAGENT_") && !keep.test(key)) ||
			["PI_DENY_TOOLS", "PI_ARTIFACT_PROJECT_ROOT", "PI_PACKAGE_DIR"].includes(key)
		) {
			delete env[key];
		}
	}
}

function askerTask() {
	return [
		"Complete your task autonomously.",
		"",
		"Your task needs a code word that only your parent knows. Do not guess it and do not search for it.",
		`1. Ask your parent with the subagent_message tool: to "parent", kind "question", message "${QUESTION}".`,
		"2. If the tool result says your question is open, call subagent_wait_answer to wait for the answer. If it says your run ends, stop at once and make no more tool calls.",
		"3. When you know the code word, reply with one line: ASKER DONE, then the code word.",
	].join("\n");
}

function noterTask(checkpoint) {
	return [
		"Complete your task autonomously.",
		"",
		`1. Call the subagent_message tool once with to "parent", kind "note" and message "Checkpoint ${checkpoint}: the noter reached its midpoint."`,
		"2. Call the hold_step tool exactly once.",
		"3. Reply with one line: NOTER DONE.",
	].join("\n");
}

function parentPrompt(marker, code, checkpoint) {
	return [
		marker,
		`You coordinate two subagents. The code word is ${code}. Give it only to a subagent that asks you for it.`,
		"",
		"1. Call the subagent tool exactly once, with a children list of two entries. Copy each task verbatim.",
		'   - agent "bp-asker", name "code-asker", title "Code word asker", task:',
		askerTask(),
		'   - agent "bp-noter", name "note-holder", title "Checkpoint note holder", task:',
		noterTask(checkpoint),
		"2. When a subagent asks you a question while it runs, answer it at once with subagent_message (to that subagent, reply_to the question's id) and give the code word.",
		"3. When the first message from a subagent arrives, call subagent_status once to see which subagents still run.",
		"4. If a subagent's result says it needs help or requested help, resume it once with subagent_resume and put the answer to its question in the task.",
		"5. Do not do the subagents' work yourself and call no other tools. When both final reports are in, reply with one line: PARENT DONE, the asker's code word, and the noter's checkpoint code.",
	].join("\n");
}

function coordinatorTask(checkpoint) {
	return [
		"Complete your task autonomously.",
		"",
		'1. Call the subagent tool exactly once: agent "bp-noter", name "note-holder", title "Checkpoint note holder", task (copy it verbatim):',
		noterTask(checkpoint),
		"2. When a message from note-holder arrives, reply with one line: NOTE SEEN. Call no tool for it.",
		"3. Do not do the subagent's work yourself. When its final report is in, reply with one line: COORDINATOR DONE, then the checkpoint code.",
	].join("\n");
}

function nestedPrompt(marker, checkpoint) {
	return [
		marker,
		'Call the subagent tool exactly once: agent "bp-coordinator", name "note-coordinator", title "Checkpoint coordinator", task (copy it verbatim):',
		coordinatorTask(checkpoint),
		"",
		"Do not do the subagent's work yourself and call no other tool. When its final report is in, reply with one line: TOP DONE, then the checkpoint code.",
	].join("\n");
}

function writeAgents(ctx) {
	const body = "You are a probe in a live test. Follow the task exactly and do nothing else.";
	writeAgent(ctx.agentsDir, "bp-asker", agentFrontmatter(ctx, "bp-asker", "Asks its parent for a code word."), body);
	writeAgent(ctx.agentsDir, "bp-noter", agentFrontmatter(ctx, "bp-noter", "Sends a checkpoint note and holds."), body);

	writeAgent(
		ctx.agentsDir,
		"bp-coordinator",
		agentFrontmatter(ctx, "bp-coordinator", "Launches a noter and waits for its report.", { spawning: "bp-noter" }),
		body,
	);
}

function steeredResults(entries) {
	return entries
		.map((entry, index) => ({ entry, index }))
		.filter(({ entry }) => entry.type === "custom_message" && entry.customType === "subagent_result")
		.map(({ entry, index }) => ({ index, text: String(entry.content ?? ""), at: Date.parse(entry.timestamp) }));
}

function envelopeText(entry) {
	return String(entry.content ?? "");
}

function sessionOf(markers, agent) {
	const all = readSessionMarkers(markers, agent);
	const file = all[0]?.sessionEnv;

	return { label: agent, processes: all.length, file, entries: file && existsSync(file) ? parseJsonl(file) : [] };
}

function childExit(markers, agent) {
	return readAgentEvents(markers, agent).find((event) => event.event === "shutdown")?.at;
}

function parentNow(files, marker) {
	const children = ["bp-asker", "bp-noter"].map((agent) => readSessionMarkers(files.markers, agent)[0]?.sessionEnv);

	return findTopSession(existsSync(files.sessionDir) ? listJsonlFiles(files.sessionDir) : [], marker, children);
}

async function driveRelease(files, marker, run, off) {
	const startedAt = Date.now();

	const reason = await waitUntil(
		() => {
			if (off) return childExit(files.markers, "bp-asker") === undefined ? undefined : "the asker's first run ended";
			const { entries } = parentNow(files, marker);
			const observed = toolResults(entries, "subagent_status").length > 0;
			const askerIn = steeredResults(entries).some((result) => result.text.includes("code-asker"));

			if (observed && askerIn) return "the parent observed the noter and has the asker's report";

			return Date.now() - startedAt > RELEASE_LIMIT_MS ? "limit" : undefined;
		},
		run,
		RELEASE_LIMIT_MS + 60_000,
	);

	releaseAgent(files.markers, "bp-noter");

	return reason ?? "limit";
}

async function runMode(ctx, mode) {
	const off = mode === "off";
	const label = `background-parent-${mode}`;
	const checks = createChecks(label);
	const marker = token("BP");
	const code = token("CODE");
	const checkpoint = token("CHECK");

	const files = {
		workDir: join(ctx.tmpRoot, "work", mode),
		markers: join(ctx.tmpRoot, "markers", mode),
		sessionDir: join(ctx.tmpRoot, "sessions", mode),
	};

	for (const dir of Object.values(files)) mkdirSync(dir, { recursive: true });
	markerDirs.push(files.markers);

	const args = [
		"-p",
		"--model",
		ctx.model,
		"--no-extensions",
		"-e",
		extensionSource,
		"--session-dir",
		files.sessionDir,
		parentPrompt(marker, code, checkpoint),
	];

	const env = buildRootPiEnv(ctx.configDir, process.env, {
		PI_SUBAGENT_LIVE_MARKERS: files.markers,
		PI_ARTIFACT_PROJECT_ROOT: join(ctx.tmpRoot, "artifacts"),
	});

	if (off) env.PI_SUBAGENT_DISABLE_DURABLE_TURN = "1";

	const run = startProcess(registry, process.env.PI_E2E_PI_BIN ?? "pi", args, { cwd: files.workDir, env });
	const released = await driveRelease(files, marker, run, off);
	checks.record("noter released because", released);
	const exit = await waitForExit(run, LIVE_PI_RUN_TIMEOUT_MS);
	killLeftovers(registry, [files.markers]);

	const parent = parentNow(files, marker);
	const asker = sessionOf(files.markers, "bp-asker");
	const noter = sessionOf(files.markers, "bp-noter");
	const entries = parent.entries;
	const results = steeredResults(entries);
	const launch = toolResults(entries, "subagent")[0];
	const launchText = launch ? resultText(launch.entry.message) : "";
	const envelopes = envelopeEntries(entries).map((entry) => ({ index: entries.indexOf(entry), entry }));
	const question = envelopes.find(({ entry }) => entry.details?.kind === "question");
	const noteEnvelope = envelopes.find(({ entry }) => envelopeText(entry).includes(checkpoint));
	const statusResults = toolResults(entries, "subagent_status");
	const answers = toolResults(entries, "subagent_message");
	const lastEntryAt = Date.parse(entries.at(-1)?.timestamp ?? "");
	const noterHoldEnd = readAgentEvents(files.markers, "bp-noter").find((event) => event.event === "hold-end");

	checks.check("the parent session was found", parent.file !== undefined);
	checks.check(
		"the parent exited with 0",
		exit.code === 0 && run.killedBy === undefined,
		JSON.stringify({ ...exit, killedBy: run.killedBy }),
	);
	checks.check(
		"the parent exited soon after its last session entry",
		exit.at - lastEntryAt < EXIT_AFTER_LAST_ENTRY_MS,
		`${exit.at - lastEntryAt} ms`,
	);
	checks.check(
		"the final answer names the code word and the checkpoint",
		lastAssistantText(entries).includes(code) && lastAssistantText(entries).includes(checkpoint),
		lastAssistantText(entries).slice(0, 200),
	);
	checks.check("the noter's note reached the parent as a message", noteEnvelope !== undefined);

	const askerWait = toolResults(asker.entries, "subagent_wait_answer").map(({ entry }) => resultText(entry.message));
	const askerQuestion = toolResults(asker.entries, "subagent_message").map(({ entry }) => resultText(entry.message));

	if (!off) {
		checks.check(
			"the launch returned at once (async)",
			/launched async|started/i.test(launchText) && !/completed/.test(launchText),
			launchText.slice(0, 200),
		);
		checks.check("the question reached the parent as a message while the asker ran", question !== undefined);

		const answer = answers.find(
			({ entry }) =>
				entry.message.details?.replyTo === question?.entry.details?.letterId ||
				resultText(entry.message).startsWith("Accepted by code-asker"),
		);

		checks.check(
			"the parent answered the question with subagent_message",
			answer !== undefined,
			answer ? resultText(answer.entry.message).slice(0, 160) : "",
		);
		const askerResult = results.find((result) => result.text.includes("code-asker"));
		const noterResult = results.find((result) => result.text.includes("note-holder"));
		checks.check(
			"the answer came before the asker's report",
			answer !== undefined && askerResult !== undefined && answer.index < askerResult.index,
		);
		checks.check(
			"the asker's question was open (live path)",
			askerQuestion.some((text) => /question is open/i.test(text)),
			askerQuestion.join(" | ").slice(0, 300),
		);
		checks.check(
			"the asker's wait returned with the answer",
			askerWait.some((text) => /^The answer to your question m-[0-9a-f]{8} arrived/.test(text)),
			askerWait.join(" | ").slice(0, 300),
		);
		checks.check("the asker ran once", asker.processes === 1, asker.processes);
		const status = statusResults[0];
		checks.check(
			"the parent called subagent_status while the noter held",
			status !== undefined && noterHoldEnd !== undefined && Date.parse(status.entry.timestamp) < noterHoldEnd.at,
			status ? resultText(status.entry.message).slice(0, 300) : "",
		);
		checks.check(
			"both reports arrived as steered results",
			askerResult !== undefined && noterResult !== undefined,
			results.map((result) => result.text.slice(0, 80)),
		);
		checks.check("the asker's report carries the code word", askerResult?.text.includes(code) === true);
		const askerEnd = childExit(files.markers, "bp-asker");
		const noterEnd = childExit(files.markers, "bp-noter");
		checks.check(
			"the reports came in the order the children ended",
			askerResult !== undefined &&
				noterResult !== undefined &&
				askerResult.index < noterResult.index === askerEnd < noterEnd,
			{ askerEnd, noterEnd },
		);
	} else {
		checks.check(
			"the launch waited in its tool call (no steered results)",
			results.length === 0 && /needs help|requested help/.test(launchText),
			launchText.slice(0, 300),
		);
		checks.check("the question was not sent as a message (ask and end)", question === undefined);
		checks.check("the asker did not wait", askerWait.length === 0, askerWait.join(" | "));
		const resumes = toolResults(entries, "subagent_resume").map(({ entry }) => resultText(entry.message));
		checks.check("the parent resumed the asker", resumes.length > 0, resumes.join(" | ").slice(0, 300));
		checks.check(
			"the resumed asker reported the code word",
			resumes.some((text) => text.includes(code)),
		);
		checks.check("the asker ran twice (launch and resume)", asker.processes === 2, asker.processes);
		checks.check(
			"the parent did not call subagent_status during the wait",
			statusResults.length === 0 || Date.parse(statusResults[0].entry.timestamp) > (noterHoldEnd?.at ?? 0),
		);
	}

	const pairs = {
		asker: classifyPair(entries, childToolNames(files.markers, "bp-asker"), [
			"subagent_message",
			"subagent_wait_answer",
		]),
		noter: classifyPair(entries, childToolNames(files.markers, "bp-noter"), ["subagent_message", "hold_step"]),
	};

	checks.record("classification", pairs);
	checks.check("both pairs are clean_yield", pairs.asker.kind === "clean_yield" && pairs.noter.kind === "clean_yield");
	checks.record("parent tool calls", toolCallNames(entries));

	console.log(`  parent session ${parent.file}`);

	for (const line of timeline(entries)) console.log(`    ${line}`);

	for (const child of [asker, noter]) {
		console.log(`  ${child.label} session ${child.file} (${child.processes} process(es))`);

		for (const line of timeline(child.entries)) console.log(`    ${line}`);
	}

	const failed = checks.results.filter((entry) => entry.ok === false);

	const row = {
		mode,
		model: ctx.model,
		outcome: failed.length === 0 ? "pass" : "fail",
		failed: failed.map((entry) => entry.name),
		exit,
		released,
		pairs,
	};

	const evidence = saveEvidence(
		label,
		{ ...row, checks: checks.results },
		{ parent: parent.file, asker: asker.file, noter: noter.file },
		files.markers,
	);

	console.log(`  ${row.outcome.toUpperCase()} ${label}${evidence ? `; evidence ${evidence}` : ""}`);

	return row;
}

function isAlive(pid) {
	try {
		process.kill(pid, 0);

		return true;
	} catch {
		return false;
	}
}

async function runNested(ctx) {
	const label = "background-parent-nested";
	const checks = createChecks(label);
	const marker = token("BP");
	const checkpoint = token("CHECK");

	const files = {
		workDir: join(ctx.tmpRoot, "work", "nested"),
		markers: join(ctx.tmpRoot, "markers", "nested"),
		sessionDir: join(ctx.tmpRoot, "sessions", "nested"),
	};

	for (const dir of Object.values(files)) mkdirSync(dir, { recursive: true });
	markerDirs.push(files.markers);

	const args = [
		"-p",
		"--model",
		ctx.model,
		"--no-extensions",
		"-e",
		extensionSource,
		"--session-dir",
		files.sessionDir,
	];

	const env = buildRootPiEnv(ctx.configDir, process.env, {
		PI_SUBAGENT_LIVE_MARKERS: files.markers,
		PI_ARTIFACT_PROJECT_ROOT: join(ctx.tmpRoot, "artifacts"),
	});

	const run = startProcess(registry, process.env.PI_E2E_PI_BIN ?? "pi", [...args, nestedPrompt(marker, checkpoint)], {
		cwd: files.workDir,
		env,
	});

	const answered = await waitUntil(
		() => {
			const coordinator = sessionOf(files.markers, "bp-coordinator");

			const note = coordinator.entries.findIndex(
				(entry) => entry.type === "custom_message" && entry.customType === "subagent_message",
			);

			if (note < 0) return undefined;

			return coordinator.entries.slice(note).some((entry) => entry.message?.role === "assistant")
				? coordinator
				: undefined;
		},
		run,
		RELEASE_LIMIT_MS,
	);

	checks.check("the coordinator answered the noter's note while the noter held", answered !== undefined);
	const coordinatorPid = readSessionMarkers(files.markers, "bp-coordinator")[0]?.pid;
	const markedWhileHeld = answered?.file !== undefined && existsSync(`${answered.file}.durable-wait`);
	await holdsFor(
		() =>
			coordinatorPid !== undefined &&
			isAlive(coordinatorPid) &&
			!readAgentEvents(files.markers, "bp-coordinator").some((event) => event.event === "shutdown"),
		{ windowMs: NESTED_HOLD_MS, intervalMs: NESTED_HOLD_POLL_MS },
	);

	const coordinatorEvents = readAgentEvents(files.markers, "bp-coordinator");
	checks.record("durable-wait marker present after the answer", markedWhileHeld);
	checks.check(
		`the coordinator still ran ${NESTED_HOLD_MS} ms after its answer (not reaped)`,
		coordinatorPid !== undefined &&
			isAlive(coordinatorPid) &&
			!coordinatorEvents.some((event) => event.event === "shutdown"),
		{ coordinatorPid },
	);
	releaseAgent(files.markers, "bp-noter");
	const exit = await waitForExit(run, LIVE_PI_RUN_TIMEOUT_MS);
	killLeftovers(registry, [files.markers]);

	const top = findTopSession(
		existsSync(files.sessionDir) ? listJsonlFiles(files.sessionDir) : [],
		marker,
		["bp-coordinator", "bp-noter"].map((agent) => readSessionMarkers(files.markers, agent)[0]?.sessionEnv),
	);

	const coordinator = sessionOf(files.markers, "bp-coordinator");
	const noter = sessionOf(files.markers, "bp-noter");
	const launch = toolResults(top.entries, "subagent")[0];
	const coordinatorResults = steeredResults(coordinator.entries);

	const topResults = [
		...steeredResults(top.entries).map((result) => result.text),
		launch ? resultText(launch.entry.message) : "",
	];

	checks.check(
		"the top level exited with 0",
		exit.code === 0 && run.killedBy === undefined,
		JSON.stringify({ ...exit, killedBy: run.killedBy }),
	);
	checks.check("the coordinator ran once", coordinator.processes === 1, coordinator.processes);
	checks.check(
		"the coordinator got the noter's report as a steered result",
		coordinatorResults.some((result) => result.text.includes("note-holder") && /completed/.test(result.text)),
		coordinatorResults.map((result) => result.text.slice(0, 120)),
	);
	checks.check(
		"the top level got the coordinator's completion with the checkpoint",
		topResults.some((text) => text.includes("note-coordinator") && /completed/.test(text) && text.includes(checkpoint)),
		topResults.map((text) => text.slice(0, 160)),
	);
	checks.check(
		"the top level's final answer names the checkpoint",
		lastAssistantText(top.entries).includes(checkpoint),
		lastAssistantText(top.entries).slice(0, 160),
	);
	checks.check(
		"no durable-wait marker is left",
		coordinator.file !== undefined && !existsSync(`${coordinator.file}.durable-wait`),
	);

	const pairs = {
		coordinator: classifyPair(top.entries, childToolNames(files.markers, "bp-coordinator"), ["subagent"]),
		noter: classifyPair(coordinator.entries, childToolNames(files.markers, "bp-noter"), [
			"subagent_message",
			"hold_step",
		]),
	};

	checks.record("classification", pairs);
	checks.check(
		"both pairs are clean_yield",
		pairs.coordinator.kind === "clean_yield" && pairs.noter.kind === "clean_yield",
	);

	for (const [name, session] of Object.entries({ top, coordinator, noter })) {
		console.log(`  ${name} session ${session.file}`);

		for (const line of timeline(session.entries)) console.log(`    ${line}`);
	}

	const failed = checks.results.filter((entry) => entry.ok === false);

	const row = {
		mode: "nested",
		model: ctx.model,
		outcome: failed.length === 0 ? "pass" : "fail",
		failed: failed.map((entry) => entry.name),
		exit,
		pairs,
	};

	const evidence = saveEvidence(
		label,
		{ ...row, checks: checks.results },
		{ top: top.file, coordinator: coordinator.file, noter: noter.file },
		files.markers,
	);

	console.log(`  ${row.outcome.toUpperCase()} ${label}${evidence ? `; evidence ${evidence}` : ""}`);

	return row;
}

const names = process.argv.slice(2);

for (const name of names) {
	if (!MODES.includes(name)) throw new Error(`Unknown mode ${JSON.stringify(name)}; choose from ${MODES.join(", ")}.`);
}

dropInheritedIdentity(process.env);

const ctx = setup("background-parent");

prepareMatrixRoot(ctx);

writeAgents(ctx);

const rows = [];

try {
	console.log(`model ${ctx.model}`);

	for (const mode of names.length > 0 ? names : MODES) {
		console.log(`\n== ${mode} ==`);
		// oxlint-disable-next-line no-await-in-loop -- Modes share one config root and run one after another
		rows.push(await (mode === "nested" ? runNested(ctx) : runMode(ctx, mode)));
	}
} finally {
	killLeftovers(registry, markerDirs);
	ctx.cleanup();
}

console.log("\nmode | outcome | failed");

for (const row of rows) console.log(`${row.mode} | ${row.outcome} | ${row.failed.join("; ")}`);

if (rows.some((row) => row.outcome !== "pass")) process.exitCode = 1;
