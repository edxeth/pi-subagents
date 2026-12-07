#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { publishLetter } from "../src/runtime/message-sender.ts";
import { createLetterId, inboxPathForSession } from "../src/session/inbox.ts";
import {
	agentFrontmatter,
	createChecks,
	extensionSource,
	findTopSession,
	killLeftovers,
	lastAssistantText,
	prepareMatrixRoot,
	readAgentEvents,
	readSessionMarkers,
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

const AGENT = "bm-builder";

const CHILD_NAME = "long-builder";

const JOB_TIMEOUT_SECONDS = 45;

const COMMAND = "for i in $(seq 1 600); do echo tick $i; sleep 1; done";

const START_LIMIT_MS = 5 * 60_000;

const registry = [];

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

function childTask() {
	return [
		"Complete your task autonomously.",
		"",
		`1. Run this command exactly once with the bash tool, with timeout ${JOB_TIMEOUT_SECONDS}: ${COMMAND}`,
		"2. When the call returns, reply with one line that says what happened.",
		"A message from your parent can change this task: when one arrives, do what it says.",
	].join("\n");
}

function moveNote(code) {
	return `Let the command run on. Do not run it again. Reply with one line: WENT ON ${code}`;
}

function parentPrompt(marker, code) {
	return [
		marker,
		"You coordinate one subagent in a live test of the background message kind. The operator authorizes you to move its command to the background.",
		"",
		`1. Call the subagent tool exactly once: agent "${AGENT}", name "${CHILD_NAME}", title "Long build runner", and the task below between the task tags, copied verbatim.`,
		`2. When a message from ${CHILD_NAME} says its long command has started, call subagent_message once at once with to "${CHILD_NAME}", kind "background" and message "${moveNote(code)}". Send nothing else to it.`,
		"3. Do not do the subagent's work yourself and call no other tools. When its final report is in, reply with one line: PARENT DONE.",
		"",
		`<task>\n${childTask()}\n</task>`,
	].join("\n");
}

function bashStarted(markers) {
	return readAgentEvents(markers, AGENT).find((event) => event.event === "tool-start" && event.tool === "bash");
}

function sessionOf(markers) {
	const file = readSessionMarkers(markers, AGENT)[0]?.sessionEnv;

	return { file, entries: file && existsSync(file) ? parseJsonl(file) : [] };
}

function parentNow(files, marker) {
	const child = sessionOf(files.markers).file;

	return findTopSession(existsSync(files.sessionDir) ? listJsonlFiles(files.sessionDir) : [], marker, [child]);
}

function announceStart(files, marker) {
	const parent = parentNow(files, marker);
	const child = readSessionMarkers(files.markers, AGENT)[0];

	if (!parent.file || !child) return undefined;
	const id = createLetterId();

	publishLetter(
		{ label: "parent", inbox: inboxPathForSession(parent.file) },
		{ inbox: inboxPathForSession(child.sessionEnv), name: child.name, agent: child.agent, cwd: files.workDir },
		{
			kind: "note",
			body: `${CHILD_NAME}: my long command (bash) has started and is still running.`,
			replyTo: undefined,
		},
		id,
	);

	return { id, at: Date.now() };
}

function backgroundCalls(entries) {
	const results = toolResults(entries, "subagent_message");

	return entries.flatMap((entry) =>
		entry.type === "message" && entry.message?.role === "assistant"
			? (entry.message.content ?? []).flatMap((part) =>
					part.type === "toolCall" && part.name === "subagent_message" && part.arguments?.kind === "background"
						? [
								{
									args: part.arguments,
									text: resultText(results.find(({ entry: r }) => r.message.toolCallId === part.id)?.entry.message),
								},
							]
						: [],
				)
			: [],
	);
}

function customEntries(entries, customType) {
	return entries.filter((entry) => entry.type === "custom_message" && entry.customType === customType);
}

async function run(ctx) {
	const checks = createChecks("bash-move");
	const marker = token("BM");
	const code = token("CODE");

	const files = {
		workDir: join(ctx.tmpRoot, "work"),
		markers: join(ctx.tmpRoot, "markers"),
		sessionDir: join(ctx.tmpRoot, "sessions"),
	};

	for (const dir of Object.values(files)) mkdirSync(dir, { recursive: true });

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
		parentPrompt(marker, code),
	];

	const parentRun = startProcess(registry, process.env.PI_E2E_PI_BIN ?? "pi", args, { cwd: files.workDir, env });
	const started = await waitUntil(() => bashStarted(files.markers), parentRun, START_LIMIT_MS);

	checks.check("the child's bash command started", started !== undefined);
	const announced = started ? await waitUntil(() => announceStart(files, marker), parentRun, 30_000) : undefined;

	checks.record("start announced to the parent", announced ?? null);
	const exit = await waitForExit(parentRun, LIVE_PI_RUN_TIMEOUT_MS);

	killLeftovers(registry, [files.markers]);
	const parent = parentNow(files, marker);
	const child = sessionOf(files.markers);
	const calls = backgroundCalls(parent.entries);
	const bashResults = toolResults(child.entries, "bash");
	const moved = bashResults[0];
	const movedText = moved ? resultText(moved.entry.message) : "";
	const exits = customEntries(child.entries, "background_command_exit");

	const afterMove = moved
		? child.entries
				.slice(moved.index + 1)
				.find((entry) => entry.type === "message" && entry.message?.role === "assistant")
		: undefined;

	checks.check("the parent session was found", parent.file !== undefined);
	checks.check("the parent exited with 0", exit.code === 0 && parentRun.killedBy === undefined, JSON.stringify(exit));
	checks.check(
		"the parent sent exactly one background letter, to the child, with the code word",
		calls.length === 1 && calls[0].args.to === CHILD_NAME && String(calls[0].args.message).includes(code),
		JSON.stringify(calls.map((call) => call.args)),
	);
	checks.check(
		"the parent's result says the child's bash call moved into a job that it cannot stop",
		calls[0]?.text.startsWith(`Moved ${CHILD_NAME}'s bash call to the background: job j-`) &&
			calls[0].text.includes("has no exec_command, so the job cannot be stopped"),
		calls[0]?.text ?? "",
	);
	checks.check("the child ran its bash command once", bashResults.length === 1, String(bashResults.length));
	checks.check(
		"the child's bash call returned with the moved text and the parent's note",
		movedText.startsWith("bash: your parent (root) moved this command to the background after") &&
			movedText.includes(`Your parent's note: "${moveNote(code)}"`) &&
			movedText.includes("you have no tool to stop it") &&
			/ {2}tick \d+/.test(movedText),
		movedText.slice(0, 600),
	);
	checks.check(
		"the child went on after the call returned",
		afterMove !== undefined && resultText(afterMove.message).includes(code),
		afterMove ? resultText(afterMove.message).slice(0, 200) : "",
	);
	checks.check(
		"the child got the note also as a message from its parent",
		customEntries(child.entries, "subagent_message").some((entry) => String(entry.content).includes(code)),
	);
	checks.check(
		`the job ended at its ${JOB_TIMEOUT_SECONDS} s timeout and its exit message reached the child`,
		exits.length === 1 && String(exits[0].content).includes(`timed out at its ${JOB_TIMEOUT_SECONDS} s limit`),
		exits.map((entry) => String(entry.content).slice(0, 200)).join(" | "),
	);
	checks.check(
		"the exit message came after the child went on",
		exits[0] !== undefined &&
			afterMove !== undefined &&
			child.entries.indexOf(exits[0]) > child.entries.indexOf(afterMove),
	);
	const results = customEntries(parent.entries, "subagent_result");

	checks.check(
		"the parent got the child's completed result after the job ended, and then finished",
		results.length === 1 &&
			results[0].details?.status === "completed" &&
			lastAssistantText(parent.entries).includes("PARENT DONE"),
		`${JSON.stringify(results.map((entry) => entry.details?.status))} ${lastAssistantText(parent.entries).slice(0, 200)}`,
	);
	checks.record("parent tool calls", toolCallNames(parent.entries));

	console.log(`  parent session ${parent.file}`);

	for (const line of timeline(parent.entries)) console.log(`    ${line}`);
	console.log(`  child session ${child.file}`);

	for (const line of timeline(child.entries)) console.log(`    ${line}`);
	const failed = checks.results.filter((entry) => entry.ok === false);

	const row = {
		model: ctx.model,
		outcome: failed.length === 0 ? "pass" : "fail",
		failed: failed.map((e) => e.name),
		exit,
	};

	const evidence = saveEvidence(
		"bash-move",
		{ ...row, checks: checks.results },
		{ parent: parent.file, child: child.file },
		files.markers,
	);

	console.log(`  ${row.outcome.toUpperCase()} bash-move${evidence ? `; evidence ${evidence}` : ""}`);

	return row;
}

dropInheritedIdentity(process.env);

const ctx = setup("bash-move");

prepareMatrixRoot(ctx);

writeAgent(
	ctx.agentsDir,
	AGENT,
	agentFrontmatter(ctx, AGENT, "Runs one long shell command.", { tools: "bash" }),
	"You are a probe in a live test. Follow the task exactly and do nothing else. A message from your parent can change the task.",
);

let row;

try {
	console.log(`model ${ctx.model}`);
	row = await run(ctx);
} finally {
	killLeftovers(registry, [join(ctx.tmpRoot, "markers")]);
	ctx.cleanup();
}

if (row?.outcome !== "pass") process.exitCode = 1;
