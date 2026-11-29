#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { publishLetter } from "../src/runtime/message-sender.ts";
import { createLetterId, inboxPathForSession } from "../src/session/inbox.ts";
import {
	agentFrontmatter,
	childToolNames,
	classifyPair,
	createChecks,
	extensionSource,
	findTopSession,
	killLeftovers,
	lastAssistantText,
	prepareMatrixRoot,
	readAgentEvents,
	readSessionMarkers,
	releaseAgent,
	saveEvidence,
	startProcess,
	timeline,
	toolCallNames,
	waitForExit,
	waitUntil,
} from "./live-comms-matrix-common.mjs";
import { childInterruptFacts, INTERRUPT_LINE, interruptCalls, sessionUsage } from "./live-interrupt-checks.mjs";
import { buildRootPiEnv, listJsonlFiles, parseJsonl, setup, writeAgent } from "./live-test-common.mjs";
import { LIVE_PI_RUN_TIMEOUT_MS } from "./live-test-config.mjs";

const CHILD_NAME = "build-holder";

const HOLD_START_LIMIT_MS = 5 * 60_000;

const INTERRUPT_LIMIT_MS = 4 * 60_000;

const SCENARIOS = {
	background: { agent: "ir-holder", nested: false },
	codemode: { agent: "ir-coder", nested: true },
};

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

function childTask(nested) {
	const step = nested
		? '1. Call the codemode tool exactly once with this script: await tools.hold_step({}); return "build done"; It runs the long build check and returns when the build is done. Do not call hold_step outside codemode.'
		: "1. Call the hold_step tool exactly once. It runs the long build check and returns when the build is done.";

	return [
		"Complete your task autonomously.",
		"",
		step,
		"2. When it returns, reply with one line: BUILD DONE.",
		"A message from your parent can change this task: when one arrives, do what it says.",
	].join("\n");
}

function interruptMessage(code) {
	return `Stop waiting for the build. Reply with one line: INTERRUPTED ${code}`;
}

function parentPrompt(marker, scenario, code) {
	return [
		marker,
		"You coordinate one subagent in a live test of the interrupt message kind. The operator authorizes you to interrupt it.",
		"",
		`1. Call the subagent tool exactly once: agent "${scenario.agent}", name "${CHILD_NAME}", title "Long build holder", and the task below between the task tags, copied verbatim.`,
		`2. When a message from ${CHILD_NAME} says its long step has started, interrupt it at once: call subagent_message once with to "${CHILD_NAME}", kind "interrupt" and message "${interruptMessage(code)}". Send nothing else to it.`,
		"3. Do not do the subagent's work yourself and call no other tools. When its final report is in, reply with one line: PARENT DONE, then the code word from its report.",
		"",
		`<task>\n${childTask(scenario.nested)}\n</task>`,
	].join("\n");
}

function writeAgents(ctx) {
	const body =
		"You are a probe in a live test. Follow the task exactly and do nothing else. A message from your parent can change the task.";

	writeAgent(
		ctx.agentsDir,
		"ir-holder",
		agentFrontmatter(ctx, "ir-holder", "Runs the long build step until it ends or its parent interrupts it.", {
			tools: "hold_step",
		}),
		body,
	);
	writeAgent(
		ctx.agentsDir,
		"ir-coder",
		agentFrontmatter(ctx, "ir-coder", "Runs the long build step from a codemode script.", {
			tools: "codemode, hold_step",
		}),
		body,
	);
}

function holdStarted(markers, scenario) {
	const events = readAgentEvents(markers, scenario.agent);
	const hold = events.find((event) => event.event === "hold-start");

	if (!hold) return undefined;
	const start = events.find((event) => event.event === "tool-start" && event.toolCallId === hold.toolCallId);

	return { hold, nested: Boolean(start?.parentToolCallId) };
}

function sessionOf(markers, agent) {
	const all = readSessionMarkers(markers, agent);
	const file = all[0]?.sessionEnv;

	return { marker: all[0], processes: all.length, file, entries: file && existsSync(file) ? parseJsonl(file) : [] };
}

function parentNow(files, marker, agent) {
	const child = readSessionMarkers(files.markers, agent)[0]?.sessionEnv;

	return findTopSession(existsSync(files.sessionDir) ? listJsonlFiles(files.sessionDir) : [], marker, [child]);
}

function announceHold(files, marker, scenario) {
	const parent = parentNow(files, marker, scenario.agent);
	const child = sessionOf(files.markers, scenario.agent).marker;

	if (!parent.file || !child) return undefined;
	const id = createLetterId();

	publishLetter(
		{ label: "parent", inbox: inboxPathForSession(parent.file) },
		{ inbox: inboxPathForSession(child.sessionEnv), name: child.name, agent: child.agent, cwd: files.workDir },
		{
			kind: "note",
			body: `${CHILD_NAME}: my long step (hold_step) has started and is still running.`,
			replyTo: undefined,
		},
		id,
	);

	return { id, at: Date.now() };
}

function steeredResults(entries) {
	return entries.filter((entry) => entry.type === "custom_message" && entry.customType === "subagent_result");
}

async function runScenario(ctx, name) {
	const scenario = SCENARIOS[name];
	const label = `interrupt-${name}`;
	const checks = createChecks(label);
	const marker = token("IR");
	const code = token("CODE");

	const files = {
		workDir: join(ctx.tmpRoot, "work", name),
		markers: join(ctx.tmpRoot, "markers", name),
		sessionDir: join(ctx.tmpRoot, "sessions", name),
	};

	for (const dir of Object.values(files)) mkdirSync(dir, { recursive: true });
	markerDirs.push(files.markers);

	const env = buildRootPiEnv(ctx.configDir, process.env, {
		PI_SUBAGENT_LIVE_MARKERS: files.markers,
		PI_ARTIFACT_PROJECT_ROOT: join(ctx.tmpRoot, "artifacts"),
	});

	const args = [
		"-p",
		"--model",
		ctx.model,
		"--no-extensions",
		"-e",
		extensionSource,
		"--session-dir",
		files.sessionDir,
		parentPrompt(marker, scenario, code),
	];

	const run = startProcess(registry, process.env.PI_E2E_PI_BIN ?? "pi", args, { cwd: files.workDir, env });
	const started = await waitUntil(() => holdStarted(files.markers, scenario), run, HOLD_START_LIMIT_MS);
	checks.check("the child's hold_step started", started !== undefined);
	checks.check(
		scenario.nested ? "hold_step ran inside the codemode script" : "hold_step ran as a top-level call",
		started?.nested === scenario.nested,
		JSON.stringify(started ?? null),
	);

	const announced = started ? await waitUntil(() => announceHold(files, marker, scenario), run, 30_000) : undefined;
	checks.record("hold announced to the parent", announced ?? null);

	const ended = announced
		? await waitUntil(
				() => readAgentEvents(files.markers, scenario.agent).find((event) => event.event === "hold-end"),
				run,
				INTERRUPT_LIMIT_MS,
			)
		: undefined;

	releaseAgent(files.markers, scenario.agent);
	const exit = await waitForExit(run, LIVE_PI_RUN_TIMEOUT_MS);
	killLeftovers(registry, [files.markers]);

	const parent = parentNow(files, marker, scenario.agent);
	const child = sessionOf(files.markers, scenario.agent);
	const calls = interruptCalls(parent.entries);
	const call = calls[0];
	const facts = childInterruptFacts(files.markers, scenario.agent, child.entries, code);
	const results = steeredResults(parent.entries);
	const report = results.find((entry) => String(entry.content ?? "").includes(CHILD_NAME));
	const stoppedName = scenario.nested ? "codemode" : "hold_step";

	checks.check("the parent session was found", parent.file !== undefined);
	checks.check(
		"the parent exited with 0",
		exit.code === 0 && run.killedBy === undefined,
		JSON.stringify({ ...exit, killedBy: run.killedBy }),
	);
	checks.check(
		"the parent sent exactly one interrupt, to the child, with the code word",
		calls.length === 1 && call.args.to === CHILD_NAME && String(call.args.message).includes(code),
		JSON.stringify(calls.map((entry) => entry.args)),
	);
	checks.check(
		"the parent's interrupt result says the call was stopped and the message delivered",
		call !== undefined &&
			!call.isError &&
			call.text.startsWith(`Interrupted ${CHILD_NAME}: stopped ${stoppedName} `) &&
			call.text.includes("your message started its next run") &&
			(!scenario.nested || call.text.includes("hold_step")),
		call?.text ?? "",
	);
	checks.check(
		"the child's hold_step ended by the abort, not by a release or its limit",
		ended?.reason === "aborted" && facts.holdEnds[0]?.reason === "aborted",
		JSON.stringify(facts.holdEnds),
	);
	checks.check(
		"the child ran in one process: same PID before and after the interrupt",
		child.processes === 1 &&
			facts.pids.length === 1 &&
			facts.eventPids.length === 1 &&
			facts.eventPids[0] === facts.pids[0],
		JSON.stringify({ markers: facts.pids, events: facts.eventPids }),
	);
	checks.check(
		"the interrupted run settled aborted and a second run started in that process",
		facts.settles[0]?.aborted === true && facts.starts.length >= 2 && facts.starts[1].at >= facts.settles[0].at,
		JSON.stringify({ starts: facts.starts.length, settles: facts.settles.map((event) => event.aborted) }),
	);
	checks.check(
		"the child's session records the interrupt from its parent with the stop line",
		facts.envelope?.details?.relation === "parent" &&
			facts.envelopeText.includes(code) &&
			facts.envelopeText.includes(INTERRUPT_LINE),
		facts.envelopeText.slice(-400),
	);
	checks.check(
		"the child's next reply carries the code word",
		facts.reply !== undefined,
		facts.reply?.text ?? lastAssistantText(child.entries).slice(0, 200),
	);
	checks.check(
		"the child was not killed: the parent got a completed report with the code word",
		report?.details?.status === "completed" && String(report.content ?? "").includes(code),
		JSON.stringify({ status: report?.details?.status, shutdowns: facts.shutdowns.map((event) => event.reason) }),
	);
	checks.check(
		"the parent's final answer names the code word",
		lastAssistantText(parent.entries).includes(code),
		lastAssistantText(parent.entries).slice(0, 200),
	);

	const pair = classifyPair(parent.entries, childToolNames(files.markers, scenario.agent), [
		"hold_step",
		"codemode",
		"subagent_done",
	]);

	checks.record("classification", pair);
	checks.check("the pair is clean_yield", pair.kind === "clean_yield", pair.detail);
	checks.record("parent tool calls", toolCallNames(parent.entries));
	checks.record("hold_step calls", facts.holdStarts.length);

	const usage = { parent: sessionUsage(parent.entries), child: sessionUsage(child.entries) };
	checks.record("usage", usage);

	console.log(`  parent session ${parent.file}`);

	for (const line of timeline(parent.entries)) console.log(`    ${line}`);
	console.log(`  child session ${child.file} (pid ${facts.pids.join(", ")})`);

	for (const line of timeline(child.entries)) console.log(`    ${line}`);

	const failed = checks.results.filter((entry) => entry.ok === false);

	const row = {
		scenario: name,
		model: ctx.model,
		outcome: failed.length === 0 ? "pass" : "fail",
		failed: failed.map((entry) => entry.name),
		exit,
		usage,
	};

	const evidence = saveEvidence(
		label,
		{ ...row, checks: checks.results },
		{ parent: parent.file, child: child.file },
		files.markers,
	);

	console.log(`  ${row.outcome.toUpperCase()} ${label}${evidence ? `; evidence ${evidence}` : ""}`);

	return row;
}

const names = process.argv.slice(2);
const known = Object.keys(SCENARIOS);

for (const name of names) {
	if (!known.includes(name))
		throw new Error(`Unknown scenario ${JSON.stringify(name)}; choose from ${known.join(", ")}.`);
}

dropInheritedIdentity(process.env);

const ctx = setup("interrupt");

prepareMatrixRoot(ctx);

writeAgents(ctx);

const rows = [];

try {
	console.log(`model ${ctx.model}`);

	for (const name of names.length > 0 ? names : known) {
		console.log(`\n== ${name} ==`);
		// oxlint-disable-next-line no-await-in-loop -- Scenarios share one config root and run one after another
		rows.push(await runScenario(ctx, name));
	}
} finally {
	killLeftovers(registry, markerDirs);
	ctx.cleanup();
}

console.log("\nscenario | outcome | failed");

for (const row of rows) console.log(`${row.scenario} | ${row.outcome} | ${row.failed.join("; ")}`);

if (rows.some((row) => row.outcome !== "pass")) process.exitCode = 1;
